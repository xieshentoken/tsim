"""Geometry worker: reads STEP files with gmsh/OpenCASCADE for the engine.

    python3 -I worker.py <command> <job.json>

The job names an output file; the result is written there as JSON, because
OpenCASCADE prints its own banners on stdout. Mesher inputs and outputs use metres;
the tetrahedral path constructs and meshes the model in millimetres. General
probe and split contracts explicitly expose millimetres.

Commands
  inspect  bodies, sizes, units, shape type, overlaps
  grid     planes through all faces of box-shaped bodies, and which body owns
           each grid cell (for the hexahedral mesh built by the engine)
  mesh     tetrahedral mesh with one physical volume per region and one
           physical surface per patch, written as Gmsh 2.2 for gmshToFoam
  layer    the coolant layer of a plate whose pins or fins stand between the
           base and a flat cover: floor and cover heights, pin cross-sections,
           whether the pins are prisms, and 2D cell counts for given sizes
  extrude  mesh for that layer: the 2D mesh of the layer's cross-section is
           stacked into prism layers (coolant and pins), and the base below is
           meshed with tetrahedra that match it face for face
  preview  coarse surface triangles of each body, to show the model before a run
  previewMesh  surface triangles of an existing mesh, per patch, for a mesh preview
  probe    bounded axis-plane sections, body sizes and boundary-shell evidence
  split    preview/apply an axis-plane split; export only to a new STEP with provenance
  repairOverlap   trim a source-bound, explicitly owned STEP overlap in an isolated candidate
  repairReconstruction   rebuild selected native STEP boundaries in an isolated candidate
"""

import hashlib
import json
import math
import re
import os
import sys
import traceback
import uuid

sys.path.insert(0, os.environ.get("GMSH_PYTHON_DIR", ""))
import gmsh  # noqa: E402

# Trusted sibling modules are available even under Python's isolated (-I) mode.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from msh_ascii import node_line as msh_node_line  # noqa: E402
from geometry_diagnostics import probe as geometry_probe  # noqa: E402
from geometry_diagnostics import step_length_unit  # noqa: E402
from geometry_revisions import split as geometry_split  # noqa: E402
from preview_tessellation import tessellate as preview_tessellate  # noqa: E402
from worker_progress import progress, last_progress  # noqa: E402
from model_cache import load_model  # noqa: E402
from mesh_partition_diagnostics import MeshPartitionError  # noqa: E402
from overlap_repair import repair as repair_overlap  # noqa: E402
from overlap_inspection import inspect_overlaps  # noqa: E402
from mesh_interfaces import assign_volume_fragments, count_interface_triangles, require_regions, volume_source, volume_sources  # noqa: E402
from cover_planform import (CoverPlanformError, build_planform, cover_job_in_mm, faces_upward,  # noqa: E402
                            layer_result_in_si, refine_base_tetrahedra)
from surface_patches import bind_rectangles, patches_in_mm, rectangle_tools, require_patch_source  # noqa: E402
from gmsh_failure import apply_two_arc_refinement, generate_volume_mesh  # noqa: E402

AXES = {"xMin": (0, -1), "xMax": (0, 1), "yMin": (1, -1), "yMax": (1, 1), "zMin": (2, -1), "zMax": (2, 1)}


def fail(message):
    raise SystemExit(message)


# Surfaces gmsh meshes with a seam (periodic parameterisation): a full cylinder, cone, torus or
# sphere. They mesh only while the seam stays a single pair of edges.
CLOSED_SURFACE_TYPES = ("Cylinder", "Cone", "Torus", "Sphere")


def cut_closed_surfaces(region_of, limit=4):
    """Closed surfaces that the body contacts cut into pieces.

    gmsh reports these as "Impossible to mesh periodic surface <tag>", which names neither the
    body nor the cause: where bodies touch along a face, share an axis and diameter, or overlap
    slightly, the region split cuts the seam of the cylinder they meet, and the periodic mesh can
    no longer be built. Collect the owners and the edge counts so the app can say which bodies to
    fix instead.
    """
    cut = []
    for _, s in gmsh.model.getEntities(2):
        kind = gmsh.model.getType(2, s)
        if kind not in CLOSED_SURFACE_TYPES:
            continue
        edges = len(gmsh.model.getBoundary([(2, s)], oriented=False))
        if edges <= limit:
            continue
        up, _ = gmsh.model.getAdjacencies(2, s)
        owners = sorted({region_of[v] for v in up if v in region_of})
        bb = gmsh.model.getBoundingBox(2, s)
        cut.append({
            "surface": s,
            "kind": kind,
            "edges": edges,
            "regions": owners,
            "sizeMm": [round(bb[k + 3] - bb[k], 1) for k in range(3)],
        })
    cut.sort(key=lambda c: -c["edges"])
    return cut


def cut_surface_message(cut, surfaces):
    lines = []
    for c in cut[:5]:
        who = " and ".join(f"'{r}'" for r in c["regions"]) or "a body"
        size = " x ".join(f"{x:g}" for x in c["sizeMm"])
        lines.append(f"  {c['kind'].lower()} {c['surface']} of {who} ({size} mm): {c['edges']} edges, not the 2 a closed surface needs")
    return (
        f"The bodies cut {len(cut)} of the {surfaces} surfaces into pieces, so the regions cannot be meshed. "
        "gmsh keeps one seam per closed surface; where bodies touch along a face, share an axis and the same "
        "diameter, or overlap, that seam is split and it stops with 'Impossible to mesh periodic surface'.\n"
        + "\n".join(lines)
        + "\nMesh settings cannot fix this: resolution, boundary layers and the mesher choice all leave it. "
        "It is the CAD: parts that touch along a face, share an axis and the same diameter, or overlap by a few "
        "cubic millimetres each cut the surface where they meet. In CAD, give the parts 0.05-0.1 mm clearance "
        "where they do not need contact, make coaxial diameters differ, then import the STEP again."
    )


# Reading a large STEP assembly takes minutes (OpenCASCADE's STEP translator); the same shapes in
# OpenCASCADE's own BREP format load in about a second. The first read of a file saves a BREP copy
# (in metres) and the body names next to it; later reads use them while the file is unchanged.
CACHE = {"dir": None, "input_identity": None}


def load(path, target_unit="M", display_names=None):
    """Load an unchanged model through the project-owned, atomically published cache."""
    source_identity = CACHE["input_identity"]
    if source_identity is not None:
        source_identity.clear()
    return load_model(gmsh, path, CACHE["dir"], target_unit=target_unit,
                      display_names=display_names, body_names_fn=body_names,
                      display_name_fn=display_body_name, progress_fn=progress, source_identity=source_identity)


def prepare(job):
    volumes, _ = load(job["file"])
    return {"bodies": len(volumes), "cacheHit": bool(last_progress()["details"].get("cacheHit", False))}


def display_body_name(tag, index):
    label = gmsh.model.getEntityName(3, tag).split("/")[-1].strip()
    return label if label and "STEP translator" not in label else f"Body {index + 1}"


def body_names(volumes):
    names, seen = [], {}
    for i, tag in enumerate(volumes):
        label = gmsh.model.getEntityName(3, tag).split("/")[-1].strip()
        if not label or "STEP translator" in label:
            label = f"body{i + 1}"
        seen[label] = seen.get(label, 0) + 1
        names.append(label if seen[label] == 1 else f"{label}_{seen[label]}")
    return names


def vertex_bounds(dim, tag):
    """Exact bounds of the body's vertices. OCC bounding boxes are padded by a
    tolerance, which would stop flat faces from matching the body's extremes."""
    pts = [gmsh.model.getValue(0, p, []) for _, p in gmsh.model.getBoundary([(dim, tag)], recursive=True)]
    return [min(p[i] for p in pts) for i in range(3)], [max(p[i] for p in pts) for i in range(3)]


def extent_bounds(tag):
    """Full extent for reporting: curved faces can bulge past the vertices."""
    lo, hi = vertex_bounds(3, tag)
    if is_rectilinear(tag):
        return lo, hi
    b = gmsh.model.getBoundingBox(3, tag)
    # OCC enlarges solids' boxes by its confusion tolerance (1e-7 in the current model unit) on every side; take it off.
    pad = 1e-7
    return [min(lo[i], b[i] + pad) for i in range(3)], [max(hi[i], b[i + 3] - pad) for i in range(3)]


def surface_point_normal(s):
    lo, hi = gmsh.model.getParametrizationBounds(2, s)
    uv = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2]
    return gmsh.model.getValue(2, s, uv), gmsh.model.getNormal(s, uv)


def is_rectilinear(tag):
    for _, s in gmsh.model.getBoundary([(3, tag)], oriented=False):
        if gmsh.model.getType(2, s) != "Plane":
            return False
        _, n = surface_point_normal(s)
        if max(abs(c) for c in n) < 1 - 1e-9:
            return False
    return True


def inspect(job):
    path = job["file"]
    volumes, names = load(path, target_unit="MM")
    bodies = []
    for i, tag in enumerate(volumes):
        progress("measure-body", bodyIndex=i, tag=tag, cadName=names[i], bodyCount=len(volumes))
        lo, hi = extent_bounds(tag)
        size = [hi[k] - lo[k] for k in range(3)]
        bodies.append({
            "index": i,
            "cadName": names[i],
            "volumeMm3": gmsh.model.occ.getMass(3, tag),
            "minMm": lo,
            "maxMm": hi,
            "thinnestMm": min(size),
            "boxShaped": is_rectilinear(tag),
            # Wetted area of the body, mm². Curvature refines the mesh along these faces, so the
            # cell estimate needs them: a finned plate has several times its box area.
            "surfaceMm2": sum(gmsh.model.occ.getMass(2, s) for _, s in gmsh.model.getBoundary([(3, tag)], oriented=False)),
        })
    issues = [{"code": "non-positive-signed-volume", "severity": "error", "bodyIndex": body["index"],
               "tag": volumes[body["index"]], "cadName": body["cadName"], "volumeMm3": body["volumeMm3"]}
              for body in bodies if body["volumeMm3"] <= 0]
    if issues:
        reason = (f"{len(issues)} body/bodies have non-positive signed OCC volume; inspect these measurements "
                  "and topology before overlap checking or simulation. No body was removed or repaired.")
        progress("inspection-incomplete", bodyCount=len(bodies), issueCount=len(issues), reason=reason)
        return {"lengthUnit": step_length_unit(path), "bodies": bodies, "overlaps": [], "geometryIssues": issues,
                "overlapCheck": {"complete": False, "testedPairs": 0, "reason": reason}}
    overlaps, check = inspect_overlaps(gmsh, volumes, bodies, os.path.dirname(job["out"]), progress)
    return {"lengthUnit": step_length_unit(path), "bodies": bodies, "overlaps": overlaps,
            "geometryIssues": [], "overlapCheck": check}


def merge(values, tol):
    out = []
    for v in sorted(values):
        if not out or v - out[-1] > tol:
            out.append(v)
    return out


def grid(job):
    progress("geometry-input")
    volumes, _ = load(job["file"])
    progress("mesh-grid")
    used = {b["index"]: b for b in job["bodies"]}
    planes = [set(), set(), set()]
    bounds = {}
    for i, tag in enumerate(volumes):
        if i not in used:
            continue
        if not is_rectilinear(tag):
            fail(f"Body {i} is not box-shaped; use the gmsh mesher.")
        for _, p in gmsh.model.getBoundary([(3, tag)], recursive=True):
            xyz = gmsh.model.getValue(0, p, [])
            for k in range(3):
                planes[k].add(xyz[k])
        bounds[i] = vertex_bounds(3, tag)
    if job.get("enclosure"):
        for k in range(3):
            planes[k].add(job["enclosure"]["min"][k])
            planes[k].add(job["enclosure"]["max"][k])
    extent = max(max(p) - min(p) for p in planes)
    coords = [merge(p, 1e-9 * extent) for p in planes]
    nx, ny, nz = (len(c) - 1 for c in coords)
    owner = []
    for k in range(nz):
        for j in range(ny):
            for i in range(nx):
                c = [(coords[0][i] + coords[0][i + 1]) / 2, (coords[1][j] + coords[1][j + 1]) / 2, (coords[2][k] + coords[2][k + 1]) / 2]
                hit = -1
                for idx, (lo, hi) in bounds.items():
                    if all(lo[d] < c[d] < hi[d] for d in range(3)) and gmsh.model.isInside(3, volumes[idx], c):
                        hit = idx
                        break
                owner.append(hit)
    return {"x": coords[0], "y": coords[1], "z": coords[2], "owner": owner}


_VOLUME_BOXES = {}


def outward_normal(s, volume):
    point, n = surface_point_normal(s)
    # Probe just off the face: well clear of OCC's tolerance (~1e-7 m), well inside thin bodies.
    # The full bounding box is used because a cylinder's vertices all lie on one seam line.
    key = (gmsh.model.getCurrent(), volume)
    if key not in _VOLUME_BOXES:
        _VOLUME_BOXES[key] = gmsh.model.getBoundingBox(3, volume)
    b = _VOLUME_BOXES[key]
    eps = 1e-2 * min(b[k + 3] - b[k] for k in range(3))
    probe = [point[i] + eps * n[i] for i in range(3)]
    return point, ([-c for c in n] if gmsh.model.isInside(3, volume, probe) else n)


def tet_job_in_mm(job):
    """All tetrahedral job lengths arrive in metres; OCC and Gmsh use mm."""
    def mm(value):
        return value * 1000

    def point(values):
        return [mm(v) for v in values]

    native = {
        **job,
        "sizes": {region: mm(value) for region, value in job["sizes"].items()},
        "ports": [{**port, "center": point(port["center"]), "diameter": mm(port["diameter"])}
                  for port in job.get("ports") or []],
        "patches": [{**rule, "center": point(rule["center"]), "radius": mm(rule["radius"])}
                    if rule["kind"] in ("port", "channelPort") else rule for rule in job["patches"]],
        "surfacePatches": patches_in_mm(job.get("surfacePatches", [])),
    }
    if job.get("minSize") is not None:
        native["minSize"] = mm(job["minSize"])
    if job.get("enclosure"):
        native["enclosure"] = {side: point(job["enclosure"][side]) for side in ("min", "max")}
    if job.get("wallRefinement"):
        native["wallRefinement"] = {k: mm(v) for k, v in job["wallRefinement"].items()}
    if job.get("zones"):
        native["zones"] = [{**z, "min": point(z["min"]), "max": point(z["max"]), "size": mm(z["size"])} for z in job["zones"]]
    if job.get("cadBoundaryRefinement"):
        local = job["cadBoundaryRefinement"]
        native["cadBoundaryRefinement"] = {**local, "scopes": [
            {**scope, "min": point(scope["min"]), "max": point(scope["max"]),
             "size": mm(scope["size"]), "thickness": mm(scope["thickness"])} for scope in local["scopes"]]}
        if local.get("partitionWitnesses"):
            native["cadBoundaryRefinement"]["partitionWitnesses"] = [
                {**witness, "point": point(witness["point"])} for witness in local["partitionWitnesses"]]
    if job.get("exteriorAir"):
        air = job["exteriorAir"]
        native["exteriorAir"] = {**air, "enclosure": {side: point(air["enclosure"][side]) for side in ("min", "max")}}
    if job.get("channels"):
        native["channels"] = {**job["channels"], "ports": [{**p, "center": point(p["center"]), "diameter": mm(p["diameter"]), "inset": mm(p["inset"])}
                                                            for p in job["channels"]["ports"]]}
    return native


def mesh(job):
    limits = job.get("strictMesh")
    if limits is None:
        return mesh_tetrahedra(job)
    max_cells = limits["maxCells"]
    if type(max_cells) is not int or max_cells <= 0:
        raise ValueError("Strict tetrahedral mesh requires a positive integer maxCells.")
    from geometry_memory import watch_memory
    with watch_memory(6 * 1024 ** 3, operation="strict-mesh"):
        return mesh_tetrahedra(job, max_cells)


def mesh_tetrahedra(job, max_cells=None):
    job = tet_job_in_mm(job)
    from thermal_domains import partition
    domain = partition(gmsh, job, globals(), track_boundaries=max_cells is not None)
    region_of, regions, patches, interfaces, covered, boundary_by_volume, channel_notes, enclosure, original_bounds = (
        domain[key] for key in ("region_of", "regions", "patches", "interfaces", "covered", "boundary_by_volume", "channel_notes", "enclosure", "original_bounds"))
    face_rules = [r for r in job["patches"] if r["kind"] == "faces"]
    sizes = job["sizes"]
    all_volumes = list(region_of)

    def per_region_fields():
        """One Constant field per region: the app's normal sizing, fine where the parts are thin.
        Optional: graded cells next to the coolant's walls (a distance threshold restricted to the
        coolant) and boxes at their own size (refinement zones)."""
        fields = []
        for r in regions:
            f = gmsh.model.mesh.field.add("Constant")
            gmsh.model.mesh.field.setNumbers(f, "VolumesList", [t for t, rr in region_of.items() if rr == r])
            gmsh.model.mesh.field.setNumber(f, "VIn", sizes[r])
            gmsh.model.mesh.field.setNumber(f, "VOut", 1e22)
            gmsh.model.mesh.field.setNumber(f, "IncludeBoundary", 1)
            fields.append(f)
        wall = job.get("wallRefinement")
        fluid = job.get("fluidRegion")
        walls = [s for pair, ss in interfaces.items() if fluid in pair for s in ss]
        if wall and fluid and walls:
            d = gmsh.model.mesh.field.add("Distance")
            gmsh.model.mesh.field.setNumbers(d, "SurfacesList", walls)
            gmsh.model.mesh.field.setNumber(d, "Sampling", 20)
            th = gmsh.model.mesh.field.add("Threshold")
            gmsh.model.mesh.field.setNumber(th, "InField", d)
            gmsh.model.mesh.field.setNumber(th, "SizeMin", wall["size"])
            gmsh.model.mesh.field.setNumber(th, "SizeMax", sizes[fluid])
            gmsh.model.mesh.field.setNumber(th, "DistMin", 0)
            gmsh.model.mesh.field.setNumber(th, "DistMax", wall["thickness"])
            rf = gmsh.model.mesh.field.add("Restrict")
            gmsh.model.mesh.field.setNumber(rf, "InField", th)
            gmsh.model.mesh.field.setNumbers(rf, "VolumesList", [t for t, rr in region_of.items() if rr == fluid])
            gmsh.model.mesh.field.setNumber(rf, "IncludeBoundary", 1)
            fields.append(rf)
        for z in job.get("zones") or []:
            b = gmsh.model.mesh.field.add("Box")
            gmsh.model.mesh.field.setNumber(b, "VIn", z["size"])
            gmsh.model.mesh.field.setNumber(b, "VOut", 1e22)
            for k, axis in enumerate("XYZ"):
                gmsh.model.mesh.field.setNumber(b, f"{axis}Min", z["min"][k])
                gmsh.model.mesh.field.setNumber(b, f"{axis}Max", z["max"][k])
            fields.append(b)
        fmin = gmsh.model.mesh.field.add("Min")
        gmsh.model.mesh.field.setNumbers(fmin, "FieldsList", fields)
        gmsh.model.mesh.field.setAsBackgroundMesh(fmin)
        return fmin

    def one_field(value):
        """A single size everywhere: coarser where the model is thin, but accepted by every surface.

        Per-region sizes give gmsh a size discontinuity along the faces where two regions meet, and
        on a closed surface whose seam the body contacts split (the cone of a bolt boss) it can no
        longer match the two seam meshes: "Impossible to mesh periodic surface". One size removes
        that discontinuity, and the model meshes.
        """
        f = gmsh.model.mesh.field.add("Constant")
        gmsh.model.mesh.field.setNumbers(f, "VolumesList", all_volumes)
        gmsh.model.mesh.field.setNumber(f, "VIn", value)
        gmsh.model.mesh.field.setNumber(f, "VOut", 1e22)
        gmsh.model.mesh.field.setNumber(f, "IncludeBoundary", 1)
        gmsh.model.mesh.field.setAsBackgroundMesh(f)
        return f

    background_field = per_region_fields()
    local_refinement = job.get("cadBoundaryRefinement")
    local_evidence = None
    if local_refinement and local_refinement.get("sourceSha256") != CACHE["input_identity"].get("inputSha256"):
        raise ValueError("The STEP changed after CAD boundary refinement was selected.")
    gmsh.option.setNumber("Mesh.MeshSizeExtendFromBoundary", 0)
    gmsh.option.setNumber("Mesh.MeshSizeFromPoints", 0)
    # Floor for the element size. Mesh.MeshSizeFromCurvature refines to 2πr/N on a curve of radius
    # r with no lower bound, so a small fillet or pin edge on a finned part asks for micron
    # elements: one such case ran four hours, reached 6.7 GB and never finished. A quarter of the
    # coarsest region size keeps the surface a little finer than the volume and finite.
    if job.get("minSize"):
        gmsh.option.setNumber("Mesh.MeshSizeMin", job["minSize"])
    gmsh.option.setNumber("Mesh.Optimize", 1)
    # Curvature sizing has no lower bound at a cone apex, so the seam of a cone that the body
    # contacts split asks for zero-size elements and gmsh stops with "Impossible to mesh periodic
    # surface". The surface then meshes as soon as curvature sizing is off: retry that way before
    # blaming the CAD, and say which setting was used.
    curvature = job.get("curvatureElements", 36)
    floor = job.get("minSize") or 0
    coarse = max(sizes[r] for r in regions)
    # Each step keeps the geometry and gives ground only where gmsh's sizing stops it. The uniform
    # sizes are tried finest-last: on a part whose split surface is slightly warped (0.5 µm out of
    # plane over a 50 x 100 mm face) only a small enough element triangulates it without overlap.
    uniforms = [coarse] + [u for u in (4.0, 2.0) if u < coarse]
    attempts = [
        ("per-region sizes", curvature, floor, None),
        ("per-region sizes, curvature off", 0, floor, None),
    ] + [(f"one size everywhere ({u:.0f} mm)", 0, 0, u) for u in uniforms]
    notes = []
    retry_note = None
    for attempt, (label, curve, size_floor, uniform) in enumerate(attempts):
        progress("mesh-generate", attempt=attempt + 1, attempts=len(attempts),
                 note=f"{retry_note}; trying {label}" if retry_note else label)
        gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", curve)
        gmsh.option.setNumber("Mesh.MeshSizeMin", size_floor)
        if uniform is not None:
            background_field = one_field(uniform)
        if local_refinement:
            from cad_boundary_remesh import apply_local_fields
            local_evidence = apply_local_fields(gmsh, region_of, local_refinement["scopes"], background_field, uniform or coarse)
            # A global floor must not silently disable the requested local size.
            gmsh.option.setNumber("Mesh.MeshSizeMin", min(size_floor, min(s["size"] for s in local_refinement["scopes"])))
        if attempt:
            gmsh.model.mesh.clear()
        try:
            generate_volume_mesh(gmsh, job, CACHE["input_identity"].get("inputSha256"), volume_regions=region_of)
            if attempt:
                notes.append(
                    f"Meshed with {label} (curvature sizing {curve} instead of {curvature}"
                    + (f", one size of {uniform:.1f} mm instead of per-region sizes" if uniform is not None else "")
                    + "): the per-region sizes could not be met around a closed surface that the body contacts split."
                )
            break
        except Exception as error:
            # Both gmsh messages come from the same place: a surface it cannot triangulate at the
            # requested size. Anything else (a missing volume, a bad physical group) is a real bug
            # and must surface unchanged.
            sizing = "periodic surface" in str(error) or "overlapping facets" in str(error)
            if not sizing:
                raise
            if attempt + 1 < len(attempts):
                retry_note = "Previous attempt could not mesh a periodic surface" if "periodic surface" in str(error) else "Previous attempt found overlapping facets"
                continue
            # Last attempt failed: name the bodies rather than gmsh's bare surface tag.
            cut = cut_closed_surfaces(region_of)
            if cut:
                failure = SystemExit(cut_surface_message(cut, len(gmsh.model.getEntities(2))) + f"\n(gmsh stopped at: {error})")
                failure.geometry_details = getattr(error, "geometry_details", {})
                raise failure from error
            raise

    if boundary_by_volume is not None:
        # Interior optimization preserves native boundary and interface triangles.
        # Slivers at channel bends otherwise fail the extended determinant/weight checks.
        progress("mesh-optimize")
        gmsh.model.mesh.optimize("Netgen")
        from tet_boundary_refinement import refine_boundary_tets
        cells, subdivided = refine_boundary_tets(gmsh.model, region_of, boundary_by_volume, max_cells)
        if subdivided:
            notes.append(f"Subdivided {subdivided} tetrahedra while preserving exterior and interface triangles.")
    else:
        cells = {r: 0 for r in regions}
        for tag, region in region_of.items():
            _, tags, _ = gmsh.model.mesh.getElements(3, tag)
            count = sum(len(batch) for batch in tags)
            if not count:
                raise ValueError(f"Mesh generation left fragment {tag} in region {region!r} without volume cells.")
            cells[region] += count
    progress("mesh-conformity")
    interface_faces = count_interface_triangles(gmsh.model, interfaces)
    material_mesh = None
    if local_refinement:
        from cad_boundary_remesh import measure_material_mesh
        material_mesh = measure_material_mesh(gmsh.model, domain, CACHE["input_identity"].get("inputSha256"))
        material_mesh["refinement"] = local_evidence
    gmsh.option.setNumber("Mesh.MshFileVersion", 2.2)
    gmsh.option.setNumber("Mesh.SaveAll", 0)
    # Keep OCC/mesh coordinates in mm until writing SI node coordinates for OpenFOAM.
    gmsh.option.setNumber("Mesh.ScalingFactor", 0.001)
    progress("mesh-write")
    gmsh.write(job["msh"])
    if material_mesh is not None:
        with open(job["msh"], "rb") as generated:
            material_mesh["mshSha256"] = hashlib.file_digest(generated, "sha256").hexdigest()
    return {
        "cells": cells,
        "patches": {n: sorted(p["regions"]) for n, p in patches.items()},
        "interfaces": sorted(list(i) for i in interfaces),
        "interfaceFaces": interface_faces,
        "faceGroupAreasMm2": {r["name"]: sum(gmsh.model.occ.getMass(2, s) for s in patches[r["name"]]["surfaces"]) if r["name"] in patches else 0.0
                              for r in face_rules},
        "faceGroupCoveredMm2": covered,
        "notes": channel_notes + notes,
        **({"cadMaterialMesh": material_mesh} if material_mesh is not None else {}),
    }


def _closest_on_triangle(p, a, b, c):
    """Closest point to p on triangle abc (Ericson, Real-Time Collision Detection 5.1.5)."""
    sub = lambda u, v: (u[0] - v[0], u[1] - v[1], u[2] - v[2])
    dot = lambda u, v: u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
    ab, ac, ap = sub(b, a), sub(c, a), sub(p, a)
    d1, d2 = dot(ab, ap), dot(ac, ap)
    if d1 <= 0 and d2 <= 0:
        return a
    bp = sub(p, b)
    d3, d4 = dot(ab, bp), dot(ac, bp)
    if d3 >= 0 and d4 <= d3:
        return b
    vc = d1 * d4 - d3 * d2
    if vc <= 0 and d1 >= 0 and d3 <= 0:
        v = d1 / (d1 - d3)
        return (a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2])
    cp = sub(p, c)
    d5, d6 = dot(ab, cp), dot(ac, cp)
    if d6 >= 0 and d5 <= d6:
        return c
    vb = d5 * d2 - d1 * d6
    if vb <= 0 and d2 >= 0 and d6 <= 0:
        w = d2 / (d2 - d6)
        return (a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2])
    va = d3 * d6 - d5 * d4
    if va <= 0 and d4 - d3 >= 0 and d5 - d6 >= 0:
        w = (d4 - d3) / ((d4 - d3) + (d5 - d6))
        return (b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2]))
    denom = 1 / (va + vb + vc)
    v, w = vb * denom, vc * denom
    return (a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w)


def _face_group_index(rule, scale):
    """Triangles of a face group in model units, with unit normals and the group's bounds."""
    cached = rule.get("_index")
    if cached and cached[0] == scale:
        return cached[1]
    t = rule["trianglesMm"]
    tris = []
    for i in range(0, len(t), 9):
        a, b, c = (tuple(t[i + 3 * k + j] * scale for j in range(3)) for k in range(3))
        u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
        v = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
        n = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        l = math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2)
        if l > 0:
            tris.append((a, b, c, (n[0] / l, n[1] / l, n[2] / l)))
    lo = [min(min(x[0][k], x[1][k], x[2][k]) for x in tris) for k in range(3)]
    hi = [max(max(x[0][k], x[1][k], x[2][k]) for x in tris) for k in range(3)]
    index = (tris, lo, hi)
    rule["_index"] = (scale, index)
    return index


def faces_rule_matches(rule, s, scale):
    """A surface belongs to a face group when the midpoints of its edges (and its centre, when it
    lies on the trimmed face) are on the group's triangles with the same normal: fragments of a
    picked face qualify, the neighbouring faces that share its edges do not."""
    tris, lo, hi = _face_group_index(rule, scale)
    tol = rule["toleranceMm"] * scale
    b = gmsh.model.getBoundingBox(2, s)
    if any(b[k] > hi[k] + tol or b[k + 3] < lo[k] - tol for k in range(3)):
        return False
    samples = []
    for _, c in gmsh.model.getBoundary([(2, s)], oriented=False):
        if c <= 0:
            continue
        t0, t1 = gmsh.model.getParametrizationBounds(1, c)
        samples.append(gmsh.model.getValue(1, c, [(t0[0] + t1[0]) / 2]))
    plo, phi = gmsh.model.getParametrizationBounds(2, s)
    uv = [(plo[0] + phi[0]) / 2, (plo[1] + phi[1]) / 2]
    try:
        if gmsh.model.isInside(2, s, uv, parametric=True):
            samples.append(gmsh.model.getValue(2, s, uv))
    except Exception:
        pass
    if not samples:
        return False
    hits = 0
    for p in samples:
        p = tuple(p)
        try:
            n = gmsh.model.getNormal(s, gmsh.model.getParametrization(2, s, list(p)))
        except Exception:
            continue
        best, best_n = None, None
        for a, bb, c, tn in tris:
            if any(p[k] < min(a[k], bb[k], c[k]) - tol or p[k] > max(a[k], bb[k], c[k]) + tol for k in range(3)):
                continue
            q = _closest_on_triangle(p, a, bb, c)
            d = math.dist(p, q)
            if best is None or d < best:
                best, best_n = d, tn
        if best is not None and best <= tol and abs(n[0] * best_n[0] + n[1] * best_n[1] + n[2] * best_n[2]) >= 0.866:
            hits += 1
    return hits >= 0.8 * len(samples)


# ---------------------------------------------------------------- internal channels
#
# A cold plate drilled or brazed with closed channels: the coolant is the cavity inside the host,
# reached only through its ports. A box around the host minus the host is the outside air and the
# channels together, joined at the ports; a disc over each port splits them, and the pieces that do
# not touch the box are the channels. Each disc becomes the port's face of the coolant.


def extract_channels(hosts, ports):
    """Cut a short plug out of each port (inset and radius from the plan's channelCap): the outside
    air and the channels fall apart, and the pieces that do not touch the box are the channels."""
    occ = gmsh.model.occ
    occ.synchronize()
    lo = [min(gmsh.model.getBoundingBox(3, t)[k] for _, t in hosts) for k in range(3)]
    hi = [max(gmsh.model.getBoundingBox(3, t)[k + 3] for _, t in hosts) for k in range(3)]
    pad = 0.05 * max(hi[k] - lo[k] for k in range(3))
    blo, bhi = [v - pad for v in lo], [v + pad for v in hi]
    # Gmsh's renumbering after a boolean on this region fails on curved channel walls ("Could not
    # fix wire"); the boolean itself is sound, so numbering is not preserved during the extraction.
    preserve = gmsh.option.getNumber("Geometry.OCCBooleanPreserveNumbering")
    gmsh.option.setNumber("Geometry.OCCBooleanPreserveNumbering", 0)
    try:
        box = occ.addBox(blo[0], blo[1], blo[2], bhi[0] - blo[0], bhi[1] - blo[1], bhi[2] - blo[2])
        region, _ = occ.cut([(3, box)], hosts, removeObject=True, removeTool=False)
        plugs = []
        for p in ports:
            n = p["normal"]
            # From the cap plane (inside the bore) out past the face, well into the air.
            outward = p["inset"] + pad / 2
            c = p["center"]
            plugs.append((3, occ.addCylinder(c[0], c[1], c[2], n[0] * outward, n[1] * outward, n[2] * outward, p["diameter"] / 2)))
        pieces, _ = occ.cut(region, plugs, removeObject=True, removeTool=True)
        occ.synchronize()
    finally:
        gmsh.option.setNumber("Geometry.OCCBooleanPreserveNumbering", preserve)
    vols = [t for d, t in pieces if d == 3]

    def touches_box(t):
        b = gmsh.model.getBoundingBox(3, t)
        eps = 1e-6 * max(1.0, pad)
        return any(b[k] <= blo[k] + eps or b[k + 3] >= bhi[k] - eps for k in range(3))

    channels = [t for t in vols if not touches_box(t)]
    outer = [t for t in vols if touches_box(t)]
    if not channels:
        occ.remove([(3, t) for t in vols], recursive=True)
        raise ValueError(
            "No closed coolant region was found: with every port capped, the cavity inside the host still "
            "connects to the outside. A port is missing, misplaced (its cap does not cover the opening) or too "
            "small, or the channels have another opening (an unplugged drilling, a gap in a brazed cover). Use "
            "find_channel_ports to list the openings.")
    occ.remove([(3, t) for t in outer], recursive=True)
    occ.synchronize()
    # Each port must have cut an opening of the channels: a flat face of a channel on its cap plane.
    for p in ports:
        hit = False
        for t in channels:
            for _, f in gmsh.model.getBoundary([(3, t)], oriented=False, recursive=False):
                if gmsh.model.getType(2, f) != "Plane":
                    continue
                cm = occ.getCenterOfMass(2, f)
                d = [cm[k] - p["center"][k] for k in range(3)]
                along = sum(d[k] * p["normal"][k] for k in range(3))
                if abs(along) < 1e-6 * max(1.0, pad) and math.sqrt(max(0.0, sum(v * v for v in d) - along * along)) <= p["diameter"] / 2:
                    hit = True
        if not hit:
            occ.remove([(3, t) for t in channels], recursive=True)
            raise ValueError(f"Port '{p['name']}' does not close an opening of the channels: its cap at "
                             f"({', '.join(f'{v:.4g}' for v in p['center'])}) mm misses them. Check its centre, normal and diameter.")
    volume = sum(occ.getMass(3, t) for t in channels)
    notes = [f"Coolant extracted from the channels: {len(channels)} closed region(s), {volume:.6g} mm³, "
             f"reached through {len(ports)} port(s) ({', '.join(p['name'] for p in ports)}). Each port's coolant face "
             f"lies {max(p['inset'] for p in ports):.3g} mm inside its opening; the mouth before it is part's wall."]
    return channels, notes


def rve(job):
    """A representative volume element: a cube of matrix with spherical filler particles placed by
    random sequential addition (seeded), each at least min_gap from the others and from the faces,
    so every particle is a whole body inside the matrix. The faces are matrix only; the app takes
    the conductivity from the temperature gradient in the interior (rve.ts), where the particle-free
    skin at the faces does not count. Written as STEP: the matrix (the largest body) and the particles."""
    import random
    size, radius, target = job["sizeMm"], job["radiusMm"], job["volumeFraction"]
    gap = job.get("minGapMm", 0.1 * radius)
    rng = random.Random(job.get("seed", 1))
    vol = 4 / 3 * math.pi * radius ** 3
    wanted = int(round(target * size ** 3 / vol))
    lo, hi = radius + gap, size - radius - gap
    if hi <= lo:
        raise ValueError("The RVE must be larger than a particle and its gap.")
    centres = []
    tries = 0
    while len(centres) < wanted and tries < 400_000:
        tries += 1
        c = [rng.uniform(lo, hi) for _ in range(3)]
        if all(math.dist(c, d) >= 2 * radius + gap for d in centres):
            centres.append(c)
    occ = gmsh.model.occ
    gmsh.model.add("rve")
    box = occ.addBox(0, 0, 0, size, size, size)
    spheres = [occ.addSphere(c[0], c[1], c[2], radius) for c in centres]
    matrix, _ = occ.cut([(3, box)], [(3, t) for t in spheres], removeObject=True, removeTool=False)
    occ.synchronize()
    gmsh.write(job["file"])
    return {"particles": len(centres), "pieces": len(centres), "volumeFraction": len(centres) * vol / size ** 3,
            "matrixVolumeMm3": occ.getMass(3, matrix[0][1]), "requested": target, "complete": len(centres) == wanted,
            "centresMm": centres, "fillerOnFaces": {f"{a}{m}": False for a in "xyz" for m in ("Min", "Max")}}


def channel_ports(job):
    """Openings of a host's internal channels: full circles on its planar outer faces that rim a hole
    leading to a cavity (just inside the rim, along the inward normal, is not material)."""
    volumes, names = load(job["file"], target_unit="MM")
    hosts = [volumes[i] for i in job["hostIndices"]]
    found = []
    for t in hosts:
        b = gmsh.model.getBoundingBox(3, t)
        size = max(b[3] - b[0], b[4] - b[1], b[5] - b[2])
        for _, f in gmsh.model.getBoundary([(3, t)], oriented=False, recursive=False):
            if gmsh.model.getType(2, f) != "Plane":
                continue
            _, n = outward_normal(f, t)
            for _, c in gmsh.model.getBoundary([(2, f)], oriented=False, recursive=False):
                if c <= 0 or gmsh.model.getType(1, c) != "Circle":
                    continue
                t0, t1 = gmsh.model.getParametrizationBounds(1, c)
                p0 = gmsh.model.getValue(1, c, [t0[0]])
                p1 = gmsh.model.getValue(1, c, [t1[0]])
                if math.dist(p0, p1) > 1e-6 * size:
                    continue  # an arc, not a full circle
                centre = gmsh.model.occ.getCenterOfMass(1, c)
                radius = gmsh.model.occ.getMass(1, c) / (2 * math.pi)
                inside_hole = not gmsh.model.isInside(3, t, centre)
                probe = [centre[k] - 0.5 * radius * n[k] for k in range(3)]
                if inside_hole and not gmsh.model.isInside(3, t, probe):
                    found.append({"centerMm": list(centre), "normal": [round(v, 9) for v in n], "diameterMm": 2 * radius,
                                  "body": names[volumes.index(t)]})
    return {"ports": found}


def rule_matches(rule, s, owner, region, enclosure, original_bounds, fluid_region=None, *, units_per_metre=1, exterior_air=None):
    kind = rule["kind"]
    if kind == "bodyExterior":
        return region == rule["body"]
    if kind == "channelPort":
        if region != fluid_region or gmsh.model.getType(2, s) != "Plane":
            return False
        point, n = surface_point_normal(s)  # the test below ignores the normal's sign
        m = rule["normal"]
        if abs(sum(n[k] * m[k] for k in range(3))) < 1 - 1e-6:
            return False
        c = gmsh.model.occ.getCenterOfMass(2, s)
        d = [c[k] - rule["center"][k] for k in range(3)]
        along = sum(d[k] * m[k] for k in range(3))
        radial = math.sqrt(max(0.0, sum(v * v for v in d) - along * along))
        return abs(along) <= 1e-6 * units_per_metre + 1e-9 and radial <= rule["radius"]
    if kind == "faces":
        return region in rule["regions"] and faces_rule_matches(rule, s, units_per_metre / 1000)
    if kind == "bodyFace" and region != rule["body"]:
        return False
    if gmsh.model.getType(2, s) != "Plane":
        return False
    # The remaining rules select flat faces lying in an extreme plane: of the enclosure (domain
    # faces, ports in its top) or of the body's region. Everything owning such a face lies on one
    # side of that plane, so its outward normal is the plane's outward direction; no inside test
    # is needed. (That test costs ~0.1 s per face on a body with thousands of faces.)
    point, n = surface_point_normal(s)
    if kind == "port":
        if not enclosure or region != fluid_region:
            return False
        top = enclosure["max"][2]
        if abs(n[2]) < 1 - 1e-6 or abs(point[2] - top) > 1e-9 * max(units_per_metre, abs(top)) + 1e-12 * units_per_metre:
            return False
        c = gmsh.model.occ.getCenterOfMass(2, s)
        return math.hypot(c[0] - rule["center"][0], c[1] - rule["center"][1]) < rule["radius"]
    axis, sign = AXES[rule["side"]]
    if abs(n[axis]) < 1 - 1e-6:
        return False
    if kind == "domainFace":
        if exterior_air:
            if region != exterior_air["region"]:
                return False
            enclosure = exterior_air["enclosure"]
        elif fluid_region and region != fluid_region:
            return False
        if not enclosure:
            return False
        plane = enclosure["max" if sign > 0 else "min"][axis]
        return abs(point[axis] - plane) <= 1e-9 * max(units_per_metre, abs(plane)) + 1e-12 * units_per_metre
    if kind == "bodyFace":
        lo, hi = original_bounds[region]
        plane = hi[axis] if sign > 0 else lo[axis]
        return abs(point[axis] - plane) <= 1e-9 * (units_per_metre + abs(plane))
    return False


# ---------------------------------------------------------------- extruded layer (pin-fin plates)
#
# A cold plate whose pins (or fins) stand on a base and touch a flat cover at their tips: the
# coolant fills the layer between the base's top face (the floor) and the cover. Everything in
# that layer is a prism, so it is meshed as a 2D cross-section stacked in layers, which needs far
# fewer cells than tetrahedra for the same resolution. The base below is meshed with tetrahedra
# whose top faces are exactly the cross-section's triangles.


def layer_bounds(tag):
    """x and y from the full extent (curved sides bulge past the vertices), z from the vertices,
    which is exact for the flat tops and bottoms this mesher needs and free of OCC's padding."""
    vlo, vhi = vertex_bounds(3, tag)
    lo, hi = extent_bounds(tag)
    return [lo[0], lo[1], vlo[2]], [hi[0], hi[1], vhi[2]]


def curve_bounds(face, samples=64):
    """Bounds of a face from points along its edges; OCC's boxes of curves are loose by microns."""
    pts = []
    for _, c in gmsh.model.getBoundary([(2, face)], oriented=False):
        t0, t1 = gmsh.model.getParametrizationBounds(1, c)
        ts = [t0[0] + (t1[0] - t0[0]) * i / samples for i in range(samples + 1)]
        v = gmsh.model.getValue(1, c, ts)
        pts += [v[i : i + 3] for i in range(0, len(v), 3)]
    return [min(p[k] for p in pts) for k in range(3)], [max(p[k] for p in pts) for k in range(3)]


def outline_points(face, samples):
    pts = []
    for _, c in gmsh.model.getBoundary([(2, face)], oriented=False):
        t0, t1 = gmsh.model.getParametrizationBounds(1, c)
        v = gmsh.model.getValue(1, c, [t0[0] + (t1[0] - t0[0]) * i / samples for i in range(samples)])
        pts += [(v[i], v[i + 1]) for i in range(0, len(v), 3)]
    return pts


def min_gap(faces, tight):
    """Smallest clearance between two pins in plan view, metres (sampled outlines, ~1 % accurate)."""
    if len(faces) < 2:
        return None
    size = max(max(b[1][0] - b[0][0], b[1][1] - b[0][1]) for b in tight)
    cell = 2 * size
    grid = {}
    for i, b in enumerate(tight):
        key = (int((b[0][0] + b[1][0]) / 2 // cell), int((b[0][1] + b[1][1]) / 2 // cell))
        grid.setdefault(key, []).append(i)

    def box_gap(i, j):
        a, b = tight[i], tight[j]
        dx = max(0.0, b[0][0] - a[1][0], a[0][0] - b[1][0])
        dy = max(0.0, b[0][1] - a[1][1], a[0][1] - b[1][1])
        return math.hypot(dx, dy)

    pairs = []
    for (gx, gy), members in grid.items():
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid.get((gx + dx, gy + dy), []):
                    for i in members:
                        if i < j:
                            pairs.append((box_gap(i, j), i, j))
    if not pairs:
        return None
    nearest = min(p[0] for p in pairs)
    candidates = [(i, j) for d, i, j in pairs if d <= nearest + 0.5 * size]
    pts = {}
    best = math.inf
    for i, j in candidates:
        for k in (i, j):
            if k not in pts:
                pts[k] = outline_points(faces[k], 48)
        for p in pts[i]:
            for q in pts[j]:
                d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2
                if d < best:
                    best = d
    return math.sqrt(best)


def _face_polygon(face, spacing):
    """A planar face's outer boundary as one polygon (mm): its curves sampled and chained."""
    pieces = []
    for _, c in gmsh.model.getBoundary([(2, face)], oriented=False):
        lo, hi = gmsh.model.getParametrizationBounds(1, abs(c))
        n = max(8, min(400, int(math.ceil(gmsh.model.occ.getMass(1, abs(c)) / spacing))))
        ts = [lo[0] + (hi[0] - lo[0]) * k / n for k in range(n + 1)]
        xyz = gmsh.model.getValue(1, abs(c), ts)
        pieces.append([(xyz[3 * k], xyz[3 * k + 1]) for k in range(n + 1)])
    if not pieces:
        return []
    loop = pieces.pop(0)
    while pieces:
        end = loop[-1]
        best = min(range(len(pieces)), key=lambda k: min(math.dist(end, pieces[k][0]), math.dist(end, pieces[k][-1])))
        piece = pieces.pop(best)
        if math.dist(end, piece[-1]) < math.dist(end, piece[0]):
            piece = piece[::-1]
        loop.extend(piece[1:])
    if math.dist(loop[0], loop[-1]) < 1e-9 * max(1.0, abs(loop[0][0]) + abs(loop[0][1])):
        loop.pop()
    return [[x, y] for x, y in loop]


def topology_domain(job):
    """Plan-view domain of a cover-plate cold plate for the topology optimiser, in mm.

    Reuses the layer analysis (floor, cover, cross-sections). The app supplies ports (with roles),
    heated patches and thermal data (src/engine/topology/py/domain.py documents the format).
    """
    progress("geometry-input")
    mm = lambda v: 1000 * v
    o = job["outline"]
    job = {**job, "outline": {"kind": "auto", "margin": mm(o["margin"])} if o["kind"] == "auto" else
           {"kind": "rectangle", "min": [mm(v) for v in o["min"]], "max": [mm(v) for v in o["max"]]}}
    g = layer_geometry(job)
    omin, omax = cavity_outline(job, g)
    spacing = float(job.get("sampleMm", 0.05))
    pins = [{"kind": "polygon", "points": _face_polygon(f, spacing)} for f in g["sections"]]
    base_tags = g["below"] + g["straddle"]
    if not base_tags:
        fail("No base solid below the floor.")
    base = {"xMin": min(g["bounds"][t][0][0] for t in base_tags), "xMax": max(g["bounds"][t][1][0] for t in base_tags),
            "yMin": min(g["bounds"][t][0][1] for t in base_tags), "yMax": max(g["bounds"][t][1][1] for t in base_tags)}
    from topology_heat import resolve_heat
    heat = resolve_heat(job, g)
    return {"floorZ": g["floor"], "coverZ": g["cover"], "baseBottomZ": g["lo"][2], "base": base,
            "cavity": {"xMin": omin[0], "xMax": omax[0], "yMin": omin[1], "yMax": omax[1]},
            "pins": pins, "prismatic": g["prismatic"], "problems": list(g["shape_problems"]),
            **{k: job[k] for k in ("ports", "frozenSolid", "frozenFluid", "kBase", "kRib", "flowLpm", "inletC", "fluid") if k in job}, "heat": heat}


def layer_geometry(job):
    """Loads the file and finds floor, cover and pin cross-sections. Leaves in the model: the
    solids below the floor, and the cross-section faces (tagged) at mid-height of the layer."""
    volumes, _ = load(job["file"], target_unit="MM")
    region_of_index = {b["index"]: b["region"] for b in job["bodies"]}
    used = {volumes[i]: r for i, r in region_of_index.items()}
    unused = [(3, t) for t in volumes if t not in used]
    if unused:
        gmsh.model.occ.remove(unused, recursive=True)
        gmsh.model.occ.synchronize()

    bounds = {t: layer_bounds(t) for t in used}
    lo = [min(b[0][k] for b in bounds.values()) for k in range(3)]
    hi = [max(b[1][k] for b in bounds.values()) for k in range(3)]
    extent = max(hi[k] - lo[k] for k in range(3))
    tol = 1e-6 * extent
    cover = hi[2]
    progress("cavity-find-floor", bodies=len(used), coverZMm=cover)

    # The floor: the largest upward-facing horizontal face below the cover.
    candidates = []
    for t in used:
        if bounds[t][1][2] > cover - tol and bounds[t][0][2] > lo[2] + tol:
            continue  # bodies reaching the cover from above the bottom are pins, not the base
        for _, f in gmsh.model.getBoundary([(3, t)], oriented=False):
            if gmsh.model.getType(2, f) != "Plane":
                continue
            # A face wholly at the cover cannot be the floor. Avoid classifying the
            # interior of the full fused solid once per pin tip.
            if gmsh.model.getBoundingBox(2, f)[2] > cover - tol:
                continue
            point, n = surface_point_normal(f)
            if abs(n[2]) < 1 - 1e-9 or not lo[2] + tol < point[2] < cover - tol:
                continue
            area = gmsh.model.occ.getMass(2, f)
            candidates.append((area, point[2], f, t))
    floor, floor_face = None, None
    for _, z, f, volume in sorted(candidates, reverse=True):
        epsilon = min(1e-2 * extent, 0.1 * (z - lo[2]), 0.1 * (cover - z))
        if faces_upward(gmsh.model, volume, f, epsilon):
            floor, floor_face = z, f
            break
    if floor is None:
        fail("No flat upward-facing base surface found below the pin tips; the extruded mesher needs pins standing on a flat base.")
    height = cover - floor
    if height < 1e-3 * extent:
        fail("The layer between the base and the pin tips is too thin to mesh.")

    below = [t for t in used if bounds[t][1][2] <= floor + tol]
    above = [t for t in used if bounds[t][0][2] >= floor - tol]
    straddle = [t for t in used if t not in below and t not in above]

    sections, section_region, prismatic = [], {}, True
    shape_problems = []

    # Separate pin bodies: a straight prism standing on the floor and touching the cover has a flat
    # bottom and top of equal area and vertical side walls; its bottom face is the cross-section.
    for t in above:
        b = bounds[t]
        if abs(b[0][2] - floor) > tol or abs(b[1][2] - cover) > tol:
            shape_problems.append("Some pins do not reach from the base to the cover (shorter pins, or pins not standing on the base); the extruded mesher needs every pin to touch both.")
            prismatic = False
            continue
        bottom = top = None
        for _, f in gmsh.model.getBoundary([(3, t)], oriented=False):
            fb = gmsh.model.getBoundingBox(2, f)
            flat = gmsh.model.getType(2, f) == "Plane" and fb[5] - fb[2] < 1e-3 * height
            if flat and abs(fb[2] - floor) < 1e-3 * height:
                bottom = f
            elif flat and abs(fb[2] - cover) < 1e-3 * height:
                top = f
            else:
                lo_uv, hi_uv = gmsh.model.getParametrizationBounds(2, f)
                uv = []
                for fu in (0.25, 0.5, 0.75):
                    for fv in (0.25, 0.75):
                        uv += [lo_uv[0] + fu * (hi_uv[0] - lo_uv[0]), lo_uv[1] + fv * (hi_uv[1] - lo_uv[1])]
                n = gmsh.model.getNormal(f, uv)
                if any(abs(n[i + 2]) > 1e-6 for i in range(0, len(n), 3)):
                    prismatic = False
        if bottom is None or top is None or abs(gmsh.model.occ.getMass(2, bottom) - gmsh.model.occ.getMass(2, top)) > 1e-6 * gmsh.model.occ.getMass(2, bottom):
            prismatic = False
        if bottom is not None:
            copy = gmsh.model.occ.copy([(2, bottom)])[0][1]
            sections.append(copy)
            section_region[copy] = used[t]

    # Pins fused with the base: cross-sections at three heights must agree, or the pins are not prisms.
    if straddle:
        def section(z):
            progress("cavity-pin-section", positionMm=z)
            plane = gmsh.model.occ.addRectangle(lo[0] - 0.1 * extent, lo[1] - 0.1 * extent, z, hi[0] - lo[0] + 0.2 * extent, hi[1] - lo[1] + 0.2 * extent)
            faces, _ = gmsh.model.occ.intersect([(2, plane)], [(3, t) for t in straddle], removeObject=True, removeTool=False)
            return [t for d, t in faces if d == 2]

        levels = {}
        for frac in (0.2, 0.5, 0.8):
            faces = section(floor + frac * height)
            gmsh.model.occ.synchronize()
            sig = sorted((round(c[0] / tol), round(c[1] / tol), round(gmsh.model.occ.getMass(2, f) / (tol * extent))) for f in faces for c in [gmsh.model.occ.getCenterOfMass(2, f)])
            levels[frac] = (faces, sig)
        sigs = [levels[f][1] for f in (0.2, 0.5, 0.8)]
        prismatic = prismatic and all(len(s) == len(sigs[0]) for s in sigs) and all(
            all(abs(a[i] - b[i]) <= 2 for i in range(3)) for s in sigs[1:] for a, b in zip(sigs[0], s)
        )
        for frac in (0.2, 0.8):
            gmsh.model.occ.remove([(2, f) for f in levels[frac][0]], recursive=True)
        mid = levels[0.5][0]
        # The fused sections sit at mid-height; bring them down to the floor like the pins' bottoms.
        gmsh.model.occ.translate([(2, f) for f in mid], 0, 0, -0.5 * height)
        gmsh.model.occ.synchronize()
        for f in mid:
            if len(straddle) == 1:
                owner = straddle[0]  # The section came from exactly one source solid.
            else:
                x, y, _ = gmsh.model.occ.getCenterOfMass(2, f)
                owner = next((t for t in straddle if gmsh.model.isInside(3, t, [x, y, floor + 0.5 * height])), None)
            if owner is None:
                fail("Could not tell which body a pin cross-section belongs to (non-convex pin?).")
            sections.append(f)
            section_region[f] = used[owner]
    gmsh.model.occ.synchronize()

    tight = [curve_bounds(f) for f in sections]
    sec_lo = [min(b[0][k] for b in tight) for k in range(2)] if sections else [lo[0], lo[1]]
    sec_hi = [max(b[1][k] for b in tight) for k in range(2)] if sections else [hi[0], hi[1]]
    progress("cavity-pin-clearance", pinCount=len(sections))
    return {
        "minGap": min_gap(sections, tight),
        "volumes": used,
        "body_index": {volumes[i]: i for i in region_of_index},
        "bounds": bounds,
        "lo": lo, "hi": hi, "tol": tol, "extent": extent,
        "floor": floor, "cover": cover, "height": height, "floor_face": floor_face,
        "below": below, "above": above, "straddle": straddle,
        "sections": sections, "section_region": section_region,
        "prismatic": prismatic, "shape_problems": sorted(set(shape_problems)),
        "sec_lo": sec_lo, "sec_hi": sec_hi, "tight": tight,
    }


def cavity_outline(job, g):
    """The coolant cavity in plan view, metres: given, or the pins' footprint plus a margin."""
    o = job["outline"]
    if o["kind"] == "rectangle":
        return list(o["min"]), list(o["max"])
    m = o["margin"]
    return [g["sec_lo"][0] - m, g["sec_lo"][1] - m], [g["sec_hi"][0] + m, g["sec_hi"][1] + m]


def check_layer(job, g, omin, omax):
    """Problems that stop the extruded mesh, in words for the user."""
    problems = list(g["shape_problems"])
    if not g["prismatic"] and not problems:
        problems.append("The pins change shape with height (tapered, rounded tips or fillets); the extruded mesher needs straight prismatic pins. Use the tetrahedral mesher.")
    if g["straddle"] and not g["sections"]:
        problems.append("Nothing stands on the base between the floor and the cover.")
    floor_b = gmsh.model.getBoundingBox(2, g["floor_face"])
    tol = g["tol"]
    if omin[0] < floor_b[0] - tol or omin[1] < floor_b[1] - tol or omax[0] > floor_b[3] + tol or omax[1] > floor_b[4] + tol:
        problems.append(
            f"The cavity ({omin[0]:.2f}..{omax[0]:.2f} x {omin[1]:.2f}..{omax[1]:.2f} mm) reaches past the base's top face "
            f"({floor_b[0]:.2f}..{floor_b[3]:.2f} x {floor_b[1]:.2f}..{floor_b[4]:.2f} mm); use a smaller margin or outline."
        )
    if g["sections"]:
        lo, hi = g["sec_lo"], g["sec_hi"]
        if lo[0] < omin[0] + tol or lo[1] < omin[1] + tol or hi[0] > omax[0] - tol or hi[1] > omax[1] - tol:
            problems.append("Some pins touch or cross the cavity outline; every pin must lie inside it.")
    for p in job.get("ports", []):
        r = p["diameter"] / 2
        c = p["center"]
        if c[0] - r < omin[0] - tol or c[1] - r < omin[1] - tol or c[0] + r > omax[0] + tol or c[1] + r > omax[1] + tol:
            problems.append(f"Port '{p['name']}' ({p['diameter']:.2f} mm at {c[0]:.2f}, {c[1]:.2f} mm) is not inside the cavity outline.")
    return problems


def set_shape(face_region, quads):
    """Quadrilaterals (recombined triangles) on the cross-section give hexahedra in the layer; the
    base then needs gmsh's Delaunay mesher, which fills in pyramids under the quads (HXT cannot)."""
    # setRecombine has no "off": a model that counted quads is reloaded before counting triangles.
    if quads:
        for f in face_region:
            gmsh.model.mesh.setRecombine(2, f)
        gmsh.option.setNumber("Mesh.RecombinationAlgorithm", 1)


def set_curve_points(face_region, h):
    """Points along the cross-section's curves at spacing h, set directly: integrating the size
    field along thousands of pin outlines took over a minute; this takes a few seconds."""
    curves = {c for f in face_region for _, c in gmsh.model.getBoundary([(2, f)], oriented=False)}
    for c in curves:
        closed = len(gmsh.model.getBoundary([(1, c)], oriented=False)) < 2
        # At least 16 segments around a pin, whatever h is.
        gmsh.model.mesh.setTransfiniteCurve(c, max(17 if closed else 2, math.ceil(gmsh.model.occ.getMass(1, c) / h) + 1))


def transition_thickness(g, h, base_size):
    """Distance over which base cells grow from h to base_size (estimate.ts uses the same rule).
    At 3h the growth was steep enough to leave a tetrahedron that ran away in the solver."""
    return min(g["floor"] - g["lo"][2], max(6 * h, min(2 * base_size, (g["floor"] - g["lo"][2]) / 4)))


def set_sizes(g, omin, omax, h, base_size):
    """Size h on the cavity floor, growing to base_size through the base and away from the cavity."""
    f = gmsh.model.mesh.field.add("Box")
    gmsh.model.mesh.field.setNumber(f, "VIn", h)
    gmsh.model.mesh.field.setNumber(f, "VOut", base_size)
    gmsh.model.mesh.field.setNumber(f, "XMin", omin[0])
    gmsh.model.mesh.field.setNumber(f, "XMax", omax[0])
    gmsh.model.mesh.field.setNumber(f, "YMin", omin[1])
    gmsh.model.mesh.field.setNumber(f, "YMax", omax[1])
    gmsh.model.mesh.field.setNumber(f, "ZMin", g["floor"] - 0.25 * h)
    gmsh.model.mesh.field.setNumber(f, "ZMax", g["floor"] + 0.25 * h)
    # Linear growth from h to base_size within a few cells of the floor: the base is a solid, and a
    # thick fine zone under a large floor costs millions of tetrahedra for little accuracy.
    gmsh.model.mesh.field.setNumber(f, "Thickness", transition_thickness(g, h, base_size))
    gmsh.model.mesh.field.setAsBackgroundMesh(f)
    gmsh.option.setNumber("Mesh.MeshSizeExtendFromBoundary", 0)
    gmsh.option.setNumber("Mesh.MeshSizeFromPoints", 0)
    # At least 20 segments around each pin, whatever h is.
    gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 20)
    gmsh.option.setNumber("Mesh.MeshSizeMax", base_size)
    gmsh.option.setNumber("Mesh.Algorithm", 6)


def layer_notes(job, g):
    """Things the user should know that do not stop the mesh."""
    notes = []
    for p in job.get("ports", []):
        r = p["diameter"] / 2
        c = p["center"]
        for f in g["sections"]:
            b = gmsh.model.getBoundingBox(2, f)
            nx = min(max(c[0], b[0]), b[3])
            ny = min(max(c[1], b[1]), b[4])
            if math.hypot(nx - c[0], ny - c[1]) < r:
                notes.append(f"Port '{p['name']}' lies partly over pins; their tips under the opening are treated as insulated walls. Move it into the open margin around the pins if that is not intended.")
                break
    return notes


def median(values):
    v = sorted(values)
    n = len(v)
    return None if n == 0 else (v[n // 2] if n % 2 else 0.5 * (v[n // 2 - 1] + v[n // 2]))


def pin_array(g):
    """The pins as an array, for the hand estimate: median cross-section size and perimeter, and
    per flow axis the spacing between rows across the flow, the pitch along a row and whether
    neighbouring rows are offset (staggered). Metres; None without pins."""
    faces = g["sections"]
    if not faces:
        return None
    centres = [gmsh.model.occ.getCenterOfMass(2, f)[:2] for f in faces]
    sizes = [(b[1][0] - b[0][0], b[1][1] - b[0][1]) for b in g["tight"]]
    perimeters = [sum(gmsh.model.occ.getMass(1, c) for _, c in gmsh.model.getBoundary([(2, f)], oriented=False)) for f in faces]
    areas = [gmsh.model.occ.getMass(2, f) for f in faces]
    size = [median(s[0] for s in sizes), median(s[1] for s in sizes)]
    ref = min(size)
    uniform = sum(1 for s in sizes if abs(s[0] - size[0]) <= 0.05 * size[0] and abs(s[1] - size[1]) <= 0.05 * size[1]) / len(sizes)

    def rows(axis):
        # Rows across a flow along `axis`: pins sharing a coordinate on that axis.
        other = 1 - axis
        tol = 0.05 * ref
        keyed = sorted(centres, key=lambda c: c[axis])
        groups = []
        for c in keyed:
            if groups and abs(c[axis] - groups[-1][0]) <= tol:
                groups[-1][1].append(c[other])
            else:
                groups.append([c[axis], [c[other]]])
        if len(groups) < 2:
            return None
        spacing = median(b[0] - a[0] for a, b in zip(groups, groups[1:]))
        within = [median(b - a for a, b in zip(sorted(m), sorted(m)[1:])) for _, m in groups if len(m) > 1]
        pitch = median(w for w in within if w is not None) if within else None
        staggered = False
        if pitch:
            offsets = []
            for (_, a), (_, b) in zip(groups, groups[1:]):
                d = (min(b) - min(a)) % pitch
                offsets.append(min(d, pitch - d) / pitch)
            staggered = median(offsets) > 0.25
        return {"rows": len(groups), "rowSpacing": spacing, "pitch": pitch, "staggered": staggered}

    return {
        "size": size,
        "perimeter": median(perimeters),
        "area": median(areas),
        "uniform": uniform,
        "x": rows(0),
        "y": rows(1),
    }


def base_bottom(g):
    """Area of the base's flat downward faces at its lowest level (where a 'zMin' heat flux goes), m²."""
    area = 0.0
    lo = g["lo"][2]
    for t in g["below"] + g["straddle"]:
        for _, f in gmsh.model.getBoundary([(3, t)], oriented=False):
            if gmsh.model.getType(2, f) != "Plane":
                continue
            if gmsh.model.getBoundingBox(2, f)[2] > lo + g["tol"]:
                continue
            point, n = surface_point_normal(f)
            # On the lowest plane of the solid assembly there is no material
            # below a flat face. A UV midpoint may be inside a trimmed opening.
            if abs(n[2]) > 1 - 1e-9 and abs(point[2] - lo) < g["tol"]:
                area += gmsh.model.occ.getMass(2, f)
    return area


def layer(job):
    """Analysis for the app's mesh options; with job["sizes"], also 2D cell counts per size."""
    progress("geometry-input")
    job = cover_job_in_mm(job)
    g = layer_geometry(job)
    progress("cavity-dimensions", pinCount=len(g["sections"]))
    omin, omax = cavity_outline(job, g)
    problems = check_layer(job, g, omin, omax)
    pin_area = sum(gmsh.model.occ.getMass(2, f) for f in g["sections"])
    cavity_area = (omax[0] - omin[0]) * (omax[1] - omin[1])
    base_volume = sum(gmsh.model.occ.getMass(3, t) for t in g["below"])
    for t in g["straddle"]:
        base_volume += gmsh.model.occ.getMass(3, t) - g["height"] * sum(gmsh.model.occ.getMass(2, f) for f in g["sections"] if g["section_region"][f] == g["volumes"][t])
    result = {
        "floorZ": g["floor"], "coverZ": g["cover"], "height": g["height"], "baseBottomZ": g["lo"][2],
        "pins": len(g["sections"]), "pinArea": pin_area, "cavityArea": cavity_area, "minGap": g["minGap"],
        "fluidVolume": (cavity_area - pin_area) * g["height"], "baseVolume": base_volume,
        "outline": {"min": omin, "max": omax},
        "pinFootprint": {"min": g["sec_lo"], "max": g["sec_hi"]},
        "pinRegions": sorted(set(g["section_region"].values())),
        "baseRegions": sorted(set(g["volumes"][t] for t in g["below"] + g["straddle"])),
        "prismatic": g["prismatic"],
        "pinArray": pin_array(g),
        "baseBottomArea": base_bottom(g),
        "baseFootprint": {"min": [min(g["bounds"][t][0][k] for t in g["below"] + g["straddle"]) for k in range(2)], "max": [max(g["bounds"][t][1][k] for t in g["below"] + g["straddle"]) for k in range(2)]} if g["below"] + g["straddle"] else None,
        "problems": problems,
        "notes": layer_notes(job, g),
        "counts": [],
    }
    # Sizes to count: millimetres, or as cells across the narrowest gap between pins.
    sizes = list(job.get("sizes") or [])
    if g["minGap"]:
        sizes += [g["minGap"] / n for n in job.get("gapCells") or []]
    if not problems:
        progress("cavity-partition")
        try:
            _, face_region, _, _, _, port_areas, port_problems = build_planform(gmsh.model, job, g, omin, omax)
        except CoverPlanformError as error:
            problems.append(str(error))
            return layer_result_in_si(result)
        result["portAreas"] = port_areas
        for p in port_areas:
            result["notes"].append(f"Port '{p['name']}': {1e6 * p['openAreaM2']:.6g} mm² open to coolant out of {1e6 * p['nominalAreaM2']:.6g} mm² nominal.")
        problems.extend(port_problems)
    if sizes and not problems:
        shapes = job.get("shapes") or ["triangles"]
        for quads in sorted({s == "quads" for s in shapes}):  # triangles first: recombination cannot be undone
            set_shape(face_region, quads)
            # Recombining is slow and the quad/triangle ratio barely changes with size (0.49-0.51
            # on a 1192-pin plate), so quads are counted at the coarsest size only; the app scales.
            for h in ([max(sizes)] if quads else sizes):
                gmsh.model.mesh.clear()
                for f in gmsh.model.mesh.field.list():
                    gmsh.model.mesh.field.remove(f)
                set_sizes(g, omin, omax, h, 4 * h)
                set_curve_points(face_region, h)
                progress("mesh-section")
                gmsh.model.mesh.generate(2)
                fluid = pins = 0
                for f, r in face_region.items():
                    _, tags, _ = gmsh.model.mesh.getElements(2, f)
                    k = sum(len(x) for x in tags)
                    if r == job["fluidRegion"]:
                        fluid += k
                    else:
                        pins += k
                # For quads, the counts are cross-section faces (mostly quads, some triangles).
                result["counts"].append({"size": h, "fluidTriangles": fluid, "pinTriangles": pins, "quads": quads})
    return layer_result_in_si(result)


def layer_heights(height, layers, clustering=0.5):
    """Layer boundaries from floor to cover, finer next to both walls (blend of uniform and cosine)."""
    return [height * ((1 - clustering) * k / layers + clustering * 0.5 * (1 - math.cos(math.pi * k / layers))) for k in range(layers + 1)]


def extrude(job):
    progress("geometry-input")
    job = cover_job_in_mm(job)
    g = layer_geometry(job)
    require_patch_source(job.get("surfacePatches", []), CACHE["input_identity"])
    omin, omax = cavity_outline(job, g)
    problems = check_layer(job, g, omin, omax)
    if problems:
        fail(" ".join(problems))
    progress("mesh-partition")
    vol_region, face_region, face_port, side_curves, heating_faces, _, port_problems = build_planform(gmsh.model, job, g, omin, omax)
    if port_problems:
        fail(" ".join(port_problems))
    progress("mesh-interfaces")
    require_regions((*vol_region.values(), *face_region.values()), (*g["volumes"].values(), job["fluidRegion"]))
    h = job["size"]
    quads = bool(job.get("quads"))
    set_shape(face_region, quads)
    set_sizes(g, omin, omax, h, max(job["baseSize"], h))
    set_curve_points(face_region, h)
    if job.get("localRefinement"):
        if quads:
            raise ValueError("The approved local refinement requires the original triangular planform.")
        apply_two_arc_refinement(gmsh.model, job["localRefinement"], CACHE["input_identity"].get("inputSha256"),
                                 face_region, face_port, h)
    gmsh.option.setNumber("Mesh.Algorithm3D", 1 if quads else 10)
    gmsh.option.setNumber("Mesh.Optimize", 1)
    progress("mesh-generate", attempt=1, attempts=1)
    generate_volume_mesh(gmsh, job, CACHE["input_identity"].get("inputSha256"), face_region, face_port, None if quads else h)
    if quads:
        progress("mesh-optimize")
        # Delaunay leaves a few nearly flat pyramids (quality ~0.02) under the quads, which
        # OpenFOAM's checkMesh rejects; moving their nodes lifts the worst to ~0.25.
        gmsh.model.mesh.optimize("Relocate3D")
    elif job.get("strictMesh"):
        refine_base_tetrahedra(gmsh.model, vol_region, face_region, job["layers"], job["strictMesh"]["maxCells"])

    fluid = job["fluidRegion"]
    rules = job["patches"]
    region_bounds = {}
    for t, r in g["volumes"].items():
        b = g["bounds"][t]
        if r in region_bounds:
            rb = region_bounds[r]
            region_bounds[r] = ([min(rb[0][k], b[0][k]) for k in range(3)], [max(rb[1][k], b[1][k]) for k in range(3)])
        else:
            region_bounds[r] = b
    cavity = {"min": [omin[0], omin[1], g["floor"]], "max": [omax[0], omax[1], g["cover"]]}

    def gap_patch(region, side, port=None):
        """Patch for a boundary face of the extruded layer; first matching rule wins."""
        axis, sign = AXES[side]
        for rule in rules:
            kind = rule["kind"]
            # A port opens onto the coolant only; pin tops under it stay walls.
            if kind == "port" and port is not None and region == fluid and rule["port"] == port:
                return rule["name"]
            if kind == "bodyExterior" and rule["body"] == region:
                return rule["name"]
            # Cavity faces: the side walls (coolant only) and the cover, which also touches the pin tips.
            if kind == "domainFace" and rule["side"] == side:
                return rule["name"]
            if kind == "bodyFace" and rule["body"] == region and rule["side"] == side:
                rb = region_bounds.get(region)
                plane = cavity["max" if sign > 0 else "min"][axis]
                if rb and abs((rb[1] if sign > 0 else rb[0])[axis] - plane) <= 1e-6 + 1e-9 * abs(plane):
                    return rule["name"]
        return "exterior"

    out = open(job["msh"], "w")
    node_tags, coords, _ = gmsh.model.mesh.getNodes()
    xyz = {}
    for i, t in enumerate(node_tags):
        xyz[int(t)] = (coords[3 * i], coords[3 * i + 1], coords[3 * i + 2])
    max_node = max(xyz)

    # Planform triangles, oriented counter-clockwise seen from above (gmsh's prism convention).
    # Cross-section faces (triangles, or quads when recombined), counter-clockwise seen from above:
    # gmsh's prism and hexahedron node order then gives positive volumes.
    planform = []  # (region, port, nodes)
    for f, region in face_region.items():
        types, _, nodes = gmsh.model.mesh.getElements(2, f)
        for et, nn in zip(types, nodes):
            k = {2: 3, 3: 4}.get(int(et))
            if k is None:
                fail("Unexpected element type in the cross-section mesh.")
            for i in range(0, len(nn), k):
                face = [int(n) for n in nn[i : i + k]]
                area2 = sum(xyz[face[j]][0] * xyz[face[(j + 1) % k]][1] - xyz[face[(j + 1) % k]][0] * xyz[face[j]][1] for j in range(k))
                if area2 < 0:
                    face.reverse()
                planform.append((region, face_port.get(f), face))
    plan_nodes = sorted({n for p in planform for n in p[2]})
    layers = job["layers"]
    zs = [g["floor"] + dz for dz in layer_heights(g["height"], layers, job.get("clustering", 0.5))]
    index = {n: i for i, n in enumerate(plan_nodes)}

    def lifted(n, k):
        return n if k == 0 else max_node + 1 + index[n] * layers + (k - 1)

    # Patches and regions get physical tags; one physical surface per patch name.
    regions = []
    for r in list(vol_region.values()) + list(face_region.values()):
        if r not in regions:
            regions.append(r)
    patches = {}  # name -> (tag, set(regions))
    boundary = []  # (patch, nodes)
    interfaces = set()

    def patch(name, region):
        if name not in patches:
            patches[name] = (len(regions) + len(patches) + 1, set())
        patches[name][1].add(region)
        return patches[name][0]

    # Base boundary: every surface of the lower volumes that is not covered by the layer.
    original_bounds = region_bounds
    covered = set(face_region)
    for _, s in gmsh.model.getEntities(2):
        up, _ = gmsh.model.getAdjacencies(2, s)
        owners = [v for v in up if v in vol_region]
        if s in covered:
            r_lower = vol_region[owners[0]]
            r_upper = face_region[s]
            if r_lower != r_upper:
                interfaces.add(tuple(sorted((r_lower, r_upper))))
            continue
        if len(owners) == 2:
            a, b = vol_region[owners[0]], vol_region[owners[1]]
            if a != b:
                interfaces.add(tuple(sorted((a, b))))
            continue
        if len(owners) != 1:
            continue
        region = vol_region[owners[0]]
        name = heating_faces.get(s) or next((rule["name"] for rule in rules if rule["kind"] not in ("port", "domainFace")
                                             and rule_matches(rule, s, owners[0], region, None, original_bounds, units_per_metre=1000)), "exterior")
        tag = patch(name, region)
        types, _, nodes = gmsh.model.mesh.getElements(2, s)
        for et, nn in zip(types, nodes):
            for i in range(0, len(nn), 3):
                boundary.append((tag, (2, int(nn[i]), int(nn[i + 1]), int(nn[i + 2]))))

    # Layer boundary: the cover (top) and the cavity side walls.
    pin_regions = {r for r in face_region.values() if r != fluid}
    for r in pin_regions:
        interfaces.add(tuple(sorted((fluid, r))))
    for region, port, face in planform:
        tag = patch(gap_patch(region, "zMax", port), region)
        boundary.append((tag, (2 if len(face) == 3 else 3, *[lifted(n, layers) for n in face])))
    for side, curves in side_curves.items():
        tag = None
        for c in curves:
            types, _, nodes = gmsh.model.mesh.getElements(1, c)
            for et, nn in zip(types, nodes):
                for i in range(0, len(nn), 2):
                    a, b = int(nn[i]), int(nn[i + 1])
                    if tag is None:
                        tag = patch(gap_patch(fluid, side), fluid)
                    for k in range(layers):
                        boundary.append((tag, (3, lifted(a, k), lifted(b, k), lifted(b, k + 1), lifted(a, k + 1))))

    region_tag = {r: i + 1 for i, r in enumerate(regions)}
    cells = {r: 0 for r in regions}
    base_cells = []  # (gmsh type, nodes per element, physical tag, node list)
    for v, region in vol_region.items():
        types, _, nodes = gmsh.model.mesh.getElements(3, v)
        for et, nn in zip(types, nodes):
            k = {4: 4, 7: 5}.get(int(et))  # tetrahedra; pyramids under quads
            if k is None:
                fail("Unexpected element type in the base mesh.")
            base_cells.append((int(et), k, region_tag[region], nn))
            cells[region] += len(nn) // k
    for region, *_ in planform:
        cells[region] += layers

    progress("mesh-write")
    # Gmsh 2.2 ASCII, which gmshToFoam reads: physical volumes become cell zones.
    w = out.write
    w("$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$PhysicalNames\n")
    w(f"{len(regions) + len(patches)}\n")
    for r in regions:
        w(f'3 {region_tag[r]} "{r}"\n')
    for name, (tag, _) in patches.items():
        w(f'2 {tag} "{name}"\n')
    w("$EndPhysicalNames\n$Nodes\n")
    w(f"{len(xyz) + len(plan_nodes) * layers}\n")
    for t, p in xyz.items():
        w(msh_node_line(t, p))
    for n in plan_nodes:
        x, y, _ = xyz[n]
        for k in range(1, layers + 1):
            w(msh_node_line(lifted(n, k), (x, y, zs[k])))
    n_cells = sum(len(nn) // k for _, k, _, nn in base_cells) + len(planform) * layers
    w(f"$EndNodes\n$Elements\n{len(boundary) + n_cells}\n")
    eid = 0
    for tag, (et, *nn) in boundary:
        eid += 1
        w(f"{eid} {et} 2 {tag} {tag} {' '.join(map(str, nn))}\n")
    for et, k, tag, nn in base_cells:
        for i in range(0, len(nn), k):
            eid += 1
            w(f"{eid} {et} 2 {tag} {tag} {' '.join(str(int(n)) for n in nn[i : i + k])}\n")
    for region, _, face in planform:
        tag = region_tag[region]
        et = 6 if len(face) == 3 else 5  # prism or hexahedron: bottom face, then the same face one layer up
        for k in range(layers):
            eid += 1
            w(f"{eid} {et} 2 {tag} {tag} {' '.join(str(lifted(n, k)) for n in face)} {' '.join(str(lifted(n, k + 1)) for n in face)}\n")
    w("$EndElements\n")
    out.close()
    return {
        "cells": cells,
        "patches": {n: sorted(rs) for n, (_, rs) in patches.items()},
        "interfaces": sorted(list(i) for i in interfaces),
        "layerHeights": [(z - g["floor"]) / 1000 for z in zs],
    }


# ---------------------------------------------------------------- previews

def patch_payload(xyz, tris):
    """A patch as flat arrays: points used by its triangles, in mm, and their indices."""
    used = {}
    positions = []
    indices = []
    for tri in tris:
        for n in tri:
            i = used.get(n)
            if i is None:
                i = used[n] = len(used)
                positions.extend(xyz[n])
            indices.append(i)
    return {"positionsMm": positions, "triangles": indices}


def surface_mesh(model_entities, xyz_all, only_triangles=True):
    """Concatenated triangles of the given surfaces, from the mesh that is already there."""
    tris = []
    for _, s in model_entities:
        types, _, nodes = gmsh.model.mesh.getElements(2, s)
        for et, nn in zip(types, nodes):
            k = {2: 3, 3: 4}.get(int(et))
            if k is None:
                continue  # polygons of higher order are not used here
            for i in range(0, len(nn), k):
                tri = [int(n) for n in nn[i : i + k]]
                if k == 4:
                    tris.append((tri[0], tri[1], tri[2]))
                    tris.append((tri[0], tri[2], tri[3]))
                else:
                    tris.append(tuple(tri))
    return tris


def preview(job):
    """Coarse surface mesh of every body: what the model looks like, before any run."""
    # OCC display facets handle periodic CAD seams without requiring a valid
    # finite-element surface mesh. These options affect this preview command only.
    detail = job.get("previewDetail")
    if detail not in (None, "coarse"):
        raise ValueError("Invalid CAD preview detail.")
    coarse = detail == "coarse"
    gmsh.option.setNumber("Mesh.StlLinearDeflection", 0.02 if coarse else 0.002)
    gmsh.option.setNumber("Mesh.StlAngularDeflection", 0.7 if coarse else 0.35)
    display_names = {}
    volumes, names = load(job["file"], display_names=display_names)
    lo = [min(gmsh.model.getBoundingBox(3, t)[i] for t in volumes) for i in range(3)]
    hi = [max(gmsh.model.getBoundingBox(3, t)[i + 3] for t in volumes) for i in range(3)]
    extent = max(hi[i] - lo[i] for i in range(3))
    gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 8 if coarse else 24)
    gmsh.option.setNumber("Mesh.MeshSizeMax", extent / (15 if coarse else 50))
    gmsh.option.setNumber("Mesh.MeshSizeMin", extent / (80 if coarse else 400))
    gmsh.option.setNumber("Mesh.Optimize", 0 if coarse else 1)
    if coarse:
        gmsh.option.setNumber("Mesh.MeshSizeFromPoints", 0)
        gmsh.option.setNumber("Mesh.MeshSizeExtendFromBoundary", 0)
    progress("preview-tessellation", bodyCount=len(volumes))
    tessellation = preview_tessellate(gmsh)
    if coarse:
        tessellation["previewDetail"] = "coarse"
        tessellation["previewWarnings"].insert(0, "Coarse display-only CAD fallback. These surface facets are not an accepted simulation mesh.")
    node_tags, coords, _ = gmsh.model.mesh.getNodes()
    xyz = {int(t): (coords[3 * i] * 1e3, coords[3 * i + 1] * 1e3, coords[3 * i + 2] * 1e3) for i, t in enumerate(node_tags)}
    patches = []
    for i, (t, name) in enumerate(zip(volumes, names)):
        boundary = gmsh.model.getBoundary([(3, t)], oriented=False, recursive=False)
        tris, face_ranges = [], []
        for ordinal, face in enumerate(boundary):
            ft = surface_mesh([face], xyz)
            face_ranges.append([ordinal, len(tris), len(ft)])
            tris.extend(ft)
        patches.append({"name": name, "displayName": display_names.get(t, f"Body {i + 1}"), "bodyIndex": i,
                        "faceRanges": face_ranges, **patch_payload(xyz, tris)})
    return {"patches": patches, "bodies": len(volumes), **tessellation}


def faces(job):
    """Every B-rep face of the model, for face groups: per body in load order, the face's ordinal
    in that body's boundary (as in the preview's faceRanges), surface type, area, centroid, the
    outward normal of a plane, its bounds and its display triangles, all in mm."""
    gmsh.option.setNumber("Mesh.StlLinearDeflection", 0.002)
    gmsh.option.setNumber("Mesh.StlAngularDeflection", 0.35)
    volumes, names = load(job["file"])
    lo = [min(gmsh.model.getBoundingBox(3, t)[i] for t in volumes) for i in range(3)]
    hi = [max(gmsh.model.getBoundingBox(3, t)[i + 3] for t in volumes) for i in range(3)]
    extent = max(hi[i] - lo[i] for i in range(3))
    gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 24)
    gmsh.option.setNumber("Mesh.MeshSizeMax", extent / 50)
    gmsh.option.setNumber("Mesh.MeshSizeMin", extent / 400)
    tessellation = preview_tessellate(gmsh)
    node_tags, coords, _ = gmsh.model.mesh.getNodes()
    xyz = {int(t): (coords[3 * i] * 1e3, coords[3 * i + 1] * 1e3, coords[3 * i + 2] * 1e3) for i, t in enumerate(node_tags)}
    wanted = set(job.get("bodyIndices") or range(len(volumes)))
    out = []
    for i, (t, name) in enumerate(zip(volumes, names)):
        if i not in wanted:
            continue
        boundary = gmsh.model.getBoundary([(3, t)], oriented=False, recursive=False)
        for ordinal, (_, f) in enumerate(boundary):
            kind = gmsh.model.getType(2, f)
            b = gmsh.model.getBoundingBox(2, f)
            c = gmsh.model.occ.getCenterOfMass(2, f)
            entry = {"bodyIndex": i, "cadName": name, "faceIndex": ordinal, "surfaceType": kind,
                     "areaMm2": gmsh.model.occ.getMass(2, f) * 1e6,
                     "centroidMm": [v * 1e3 for v in c], "boundsMm": [v * 1e3 for v in b],
                     "trianglesMm": [v for tri in surface_mesh([(2, f)], xyz) for n in tri for v in xyz[n]]}
            # How far the display triangles stray from the true surface (chords of curved faces).
            tris = entry["trianglesMm"]
            chord = 0.0
            step = max(1, len(tris) // 9 // 40)
            for k in range(0, len(tris), 9 * step):
                cm = [(tris[k + j] + tris[k + 3 + j] + tris[k + 6 + j]) / 3e3 for j in range(3)]
                try:
                    q, _ = gmsh.model.getClosestPoint(2, f, cm)
                    chord = max(chord, math.dist(cm, q[:3]) * 1e3)
                except Exception:
                    pass
            entry["chordMm"] = chord
            if kind == "Plane":
                _, n = outward_normal(f, t)
                entry["normal"] = list(n)
            out.append(entry)
    return {"faces": out, "bodies": len(volumes), "coverage": tessellation["faceCoverage"]}


def preview_mesh(job):
    """Surface triangles of an existing .msh, one patch per physical surface (or per surface)."""
    gmsh.open(job["msh"])
    node_tags, coords, _ = gmsh.model.mesh.getNodes()
    xyz = {int(t): (coords[3 * i] * 1e3, coords[3 * i + 1] * 1e3, coords[3 * i + 2] * 1e3) for i, t in enumerate(node_tags)}
    groups = gmsh.model.getPhysicalGroups(2)
    patches = []
    if groups:
        for dim, tag in groups:
            name = gmsh.model.getPhysicalName(dim, tag) or f"surface{tag}"
            entities = [(2, t) for t in gmsh.model.getEntitiesForPhysicalGroup(dim, tag)]
            tris = surface_mesh(entities, xyz)
            if tris:
                patches.append({"name": name, **patch_payload(xyz, tris)})
    else:
        for _, s in gmsh.model.getEntities(2):
            tris = surface_mesh([(2, s)], xyz)
            if tris:
                patches.append({"name": gmsh.model.getEntityName(2, s) or f"surface{s}", **patch_payload(xyz, tris)})
    cells = 0
    for _, t in gmsh.model.getEntities(3):
        # The second return value holds element tags (one per element), the third holds node tags.
        types, tags, _ = gmsh.model.mesh.getElements(3, t)
        cells += sum(len(x) for x in tags)
    return {"patches": patches, "cells": cells}

def repair_step(job):
    advanced = (job.get("backend") == "assembly" or max(job["retainBodyIndex"], job["trimBodyIndex"]) > 1
                or job.get("sourceLineage") is not None)
    ocp = os.environ.get("THERMAL_OCP_PYTHON_DIR", "")
    if not advanced:
        try:
            return repair_overlap(job, gmsh, body_names, step_length_unit)
        except ValueError as problem:
            if not ocp or not any(token in str(problem) for token in (
                    "advanced CAD workflow", "requires identity STEP", "two STEP solids", "two distinct solids",
                    "flat pair", "hierarchy", "axis-aligned", "single closed shell", "non-manifold edge")):
                raise
    return run_native_cad(job, "assembly_repair", "repair")


def run_native_cad(job, module, operation, *args):
    ocp = os.environ.get("THERMAL_OCP_PYTHON_DIR", "")
    if not ocp or not os.path.isabs(ocp) or not os.path.isdir(ocp):
        error = os.environ.get("THERMAL_OCP_RUNTIME_ERROR", "")
        raise ValueError("Native STEP diagnosis and repair require the application-managed OCP 8 runtime."
                         + (f" {error}" if error else ""))
    # Require this distribution even if the host interpreter has another OCP.
    import importlib.util
    sys.path.insert(0, ocp)
    spec = importlib.util.find_spec("OCP")
    runtime = os.path.realpath(ocp)
    if not spec or not spec.origin or os.path.commonpath((runtime, os.path.realpath(spec.origin))) != runtime:
        raise ValueError("OCP is missing from the configured CAD runtime.")
    from geometry_memory import watch_memory
    with watch_memory(6 * 1024 ** 3):
        try:
            import OCP
            if not OCP.__version__.startswith("8."):
                raise ImportError("Expected OCP 8 in the configured CAD runtime.")
            native = __import__(module)
        except (ImportError, OSError) as problem:
            raise RuntimeError(f"Could not load the OCP 8 native CAD dependency: {problem}") from problem
        return getattr(native, operation)(job, gmsh, load, step_length_unit, *args)


def main():
    command, job_path = sys.argv[1], sys.argv[2]
    job = json.load(open(job_path))
    # No ~/.gmshrc or option files: the app must not depend on, or write to, the user's home.
    gmsh.initialize(readConfigFiles=False)
    gmsh.option.setNumber("General.Terminal", 0)
    CACHE["dir"] = job.get("cacheDir")
    CACHE["input_identity"] = {} if command in {"mesh", "extrude", "thermalDomains"} else None
    try:
        progress("starting-command", command=command)
        commands = {"prepare": prepare, "inspect": inspect, "grid": grid, "mesh": mesh, "layer": layer, "topologyDomain": topology_domain, "extrude": extrude, "preview": preview, "thermalDomains": lambda j: __import__("thermal_domains").preview(gmsh, tet_job_in_mm(j), globals()), "faces": faces, "channelPorts": channel_ports, "rve": rve, "previewMesh": preview_mesh,
                    "boundFaces": lambda j: run_native_cad(j, "face_revision_bridge", "read", faces),
                    "nativeMaterialOwnership": lambda j: __import__("native_material_ownership").audit(gmsh, j, globals()),
                    "probe": lambda j: geometry_probe(j, gmsh, load, extent_bounds, step_length_unit),
                    "split": lambda j: geometry_split(j, gmsh, load, extent_bounds, step_length_unit),
                    "repairOverlap": repair_step,
                    "measureLocalOverlap": lambda j: run_native_cad(j, "local_overlap", "measure"),
                    "measureLocalBoundary": lambda j: run_native_cad(j, "local_boundary", "measure"),
                    "measureFeatureEnvelope": lambda j: run_native_cad(j, "feature_envelope", "measure"),
                    "previewSurfacePatch": lambda j: run_native_cad(j, "feature_envelope", "preview"),
                    "previewSourceWindow": lambda j: run_native_cad(j, "source_window_preview", "preview"),
                    "diagnoseCadValidity": lambda j: run_native_cad(j, "cad_validity", "diagnose"),
                    "measureExteriorProtection": lambda j: run_native_cad(j, "reconstruction_exterior_measure", "measure"),
                    "repairPcurves": lambda j: run_native_cad(j, "pcurve_repair", "repair"),
                    "healProtected": lambda j: run_native_cad(j, "protected_healing", "repair"),
                    "inspectStandaloneShell": lambda j: run_native_cad(j, "standalone_shell_sewing", "inspect"),
                    "sewStandaloneShell": lambda j: run_native_cad(j, "standalone_shell_sewing", "sew"),
                    "repairReconstruction": lambda j: run_native_cad(j, "reconstruction_assembly", "repair"),
                    "buildPairedReplacement": lambda j: run_native_cad(j, "paired_replacement", "build"),
                    "verifyPairedReplacement": lambda j: run_native_cad(j, "paired_replacement", "verify"),
                    "exportCadAssembly": lambda j: run_native_cad(j, "cad_exchange_export", "export"),
                    "simplifyFind": lambda j: run_native_cad(j, "simplify", "find"),
                    "simplifyApply": lambda j: run_native_cad(j, "simplify", "apply"),
                    "gapsFind": lambda j: run_native_cad(j, "simplify", "gaps"),
                    "gapsClose": lambda j: run_native_cad(j, "simplify", "close"),
                    "stlInspect": lambda j: run_native_cad(j, "simplify", "stl_inspect"),
                    "stlImport": lambda j: run_native_cad(j, "simplify", "stl"),
                    "topologyReconstruct": lambda j: run_native_cad(j, "topology_reconstruct", "reconstruct")}
        result = commands[command](job)
        out = {"ok": True, "result": result}
    except SystemExit as e:
        out = {"ok": False, "error": str(e), "failure": {
            **last_progress(), **getattr(e, "geometry_details", {}), "traceback": traceback.format_exc()}}
    except MeshPartitionError as e:
        partition = e.geometry_details["meshPartition"]
        partition.update(CACHE["input_identity"] or {})
        out = {"ok": False, "error": f"ValueError: {e}", "failure": {
            **last_progress(), **e.geometry_details, "traceback": traceback.format_exc()}}
    except Exception as e:  # gmsh raises plain Exceptions with its own messages
        out = {"ok": False, "error": f"{type(e).__name__}: {e}", "failure": {
            **last_progress(), **getattr(e, "geometry_details", {}), "traceback": traceback.format_exc()}}
    finally:
        gmsh.finalize()
    out["requestId"] = job.get("requestId")
    temporary = job["out"] + "." + uuid.uuid4().hex + ".tmp"
    try:
        with open(temporary, "x") as f:
            json.dump(out, f)
        os.replace(temporary, job["out"])
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


if __name__ == "__main__":
    main()
