"""Capture failed volume-mesh evidence while Gmsh still owns the partition."""

import hashlib
import math
from pathlib import Path
import re
import uuid


LOG_LIMIT = 2 * 1024 * 1024
SURFACE_LIMIT = 16
SURFACE_WARNING = re.compile(r"^Warning: (?:Mesh generation of surface (\d+) skipped|Surface (\d+) consists of no elements)")
OVERLAPPING_SURFACES = re.compile(r"overlapping facets\) on surface (\d+) surface (\d+)", re.IGNORECASE)


def _two_arcs(model, surface, size):
    curves = sorted({tag for _, tag in model.getBoundary([(2, surface)], oriented=False)})
    if len(curves) != 2 or model.getType(2, surface) != "Plane":
        return None
    ends = [
        sorted(tag for _, tag in model.getBoundary([(1, curve)], combined=False, oriented=False))
        for curve in curves
    ]
    lengths = [float(model.occ.getMass(1, curve)) for curve in curves]
    if len(ends[0]) != 2 or ends[0][0] == ends[0][1] or ends[0] != ends[1] or not all(0 < n <= size for n in lengths):
        return None
    if not all(model.getType(1, curve) in ("Circle", "Ellipse") for curve in curves):
        return None
    return [{"tag": curve, "lengthMm": length} for curve, length in zip(curves, lengths)]


def _surface(model, tag, regions, ports, size, volume_regions):
    nodes = model.mesh.getNodes(2, tag, includeBoundary=True)[0]
    count = sum(len(group) for group in model.mesh.getElements(2, tag)[1])
    row = {
        "tag": tag,
        "boundsMm": list(model.getBoundingBox(2, tag)),
        "centroidMm": list(model.occ.getCenterOfMass(2, tag)),
        "areaMm2": float(model.occ.getMass(2, tag)),
        "elementCount": count,
        "nodeCount": len(set(int(node) for node in nodes)),
    }
    if tag in regions:
        row["region"] = regions[tag]
    if volume_regions:
        volumes, _ = model.getAdjacencies(2, tag)
        row["adjacentRegions"] = sorted({volume_regions[int(v)] for v in volumes if int(v) in volume_regions})
    if tag in ports:
        row["projectedPort"] = ports[tag]
    if tag in regions and size and count == 0 and row["nodeCount"] == 2 and row["areaMm2"] > 0:
        arcs = _two_arcs(model, tag, size)
        if arcs:
            row["twoShortArcs"] = arcs
    return row


def _write_log(output, messages):
    data = ("\n".join(messages) + "\n").encode("utf-8", "replace")
    truncated = len(data) > LOG_LIMIT
    if truncated:
        data = data[-LOG_LIMIT:].partition(b"\n")[2]
    log = Path(output).with_suffix(".gmsh.log")
    temporary = log.with_name(f"{log.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("xb") as f:
            f.write(data)
        temporary.replace(log)
    finally:
        temporary.unlink(missing_ok=True)
    return {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "truncated": truncated}


def generate_volume_mesh(gmsh, job, source_sha256, regions=None, ports=None, size=None, *, volume_regions=None):
    gmsh.logger.start()
    try:
        gmsh.model.mesh.generate(3)
    except Exception as error:
        details = {"sourceSha256": source_sha256}
        try:
            messages = gmsh.logger.get()
            details["log"] = _write_log(job["out"], messages)
            details["messages"] = [
                line[:500] for line in messages
                if line.startswith(("Warning:", "Error:")) or "missing facet" in line or "volumes of the BRep" in line
            ][-16:]
            model = gmsh.model
            entities = model.mesh.getLastEntityError()[:SURFACE_LIMIT]
            details["entities"] = [
                {"dim": int(dim), "tag": int(tag), "boundsMm": list(model.getBoundingBox(dim, tag))}
                for dim, tag in entities
            ]
            details["nodes"] = [
                {"tag": int(tag), "xyzMm": list(model.mesh.getNode(int(tag))[0])}
                for tag in model.mesh.getLastNodeError()[:SURFACE_LIMIT]
            ]
            # Gmsh can report both overlapping faces only in the exception. Give
            # them precedence over unrelated warnings when the capture is capped.
            pair = OVERLAPPING_SURFACES.search(str(error))
            surface_tags = dict.fromkeys(map(int, pair.groups())) if pair else {}
            surface_tags.update((int(tag), None) for dim, tag in entities if dim == 2)
            for line in messages:
                match = SURFACE_WARNING.match(line)
                if match:
                    surface_tags[int(match[1] or match[2])] = None
            available = {int(tag) for _, tag in model.getEntities(2)}
            details["surfaces"] = [
                _surface(model, tag, regions or {}, ports or {}, size, volume_regions)
                for tag in list(surface_tags)[:SURFACE_LIMIT] if tag in available
            ]
            details["surfacesTruncated"] = len(surface_tags) > SURFACE_LIMIT
        except Exception as capture_error:
            details["captureError"] = str(capture_error)[:500]
        error.geometry_details = {**getattr(error, "geometry_details", {}), "gmshFailure": details}
        raise
    finally:
        gmsh.logger.stop()


def apply_two_arc_refinement(model, plan, source_sha256, regions, ports, size):
    """Accept only an approved, re-identified two-arc face on the same STEP."""
    if plan["sourceSha256"] != source_sha256:
        raise ValueError("The STEP changed after the local Gmsh retry was approved.")
    faces = plan["surfaces"]
    if not 1 <= len(faces) <= SURFACE_LIMIT:
        raise ValueError("The approved local Gmsh retry has no bounded face selection.")
    refined = set()
    for face in faces:
        tag = face["tag"]
        arcs = _two_arcs(model, tag, size) if tag in regions and regions[tag] == face.get("region") and ports.get(tag) == face.get("projectedPort") else None
        bounds = model.getBoundingBox(2, tag) if arcs else ()
        if (arcs is None or [row["tag"] for row in arcs] != [row["tag"] for row in face["twoShortArcs"]] or
                not all(math.isclose(a, b, rel_tol=0, abs_tol=1e-7) for a, b in zip(bounds, face["boundsMm"], strict=True)) or
                not all(math.isclose(a["lengthMm"], b["lengthMm"], rel_tol=0, abs_tol=1e-7)
                        for a, b in zip(arcs, face["twoShortArcs"], strict=True))):
            raise ValueError(f"Face {tag} no longer matches the approved Gmsh partition.")
        refined.update(row["tag"] for row in arcs)
    for tag in sorted(refined):
        model.mesh.setTransfiniteCurve(tag, 3)
