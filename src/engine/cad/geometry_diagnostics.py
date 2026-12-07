"""General, bounded OCC measurements; no mesh generation or source-file edits."""
import hashlib
import math
import os
import re
import time
from datetime import datetime, timezone
from worker_progress import progress

MAX_BODIES, MAX_SECTIONS, MAX_FACES = 32, 12, 64

_STEP_CHUNK = 64 * 1024
_STEP_MAX_STATEMENT = 1024 * 1024
_STEP_DELIMITER = re.compile(rb"(/\*|\*/|'|;)")
_STEP_STRING = re.compile(rb"'(?:[^']|'')*'")
_STEP_ENTITY = re.compile(rb"^\s*#([0-9]+)\s*=")
_LENGTH_UNIT = re.compile(rb"\bLENGTH_UNIT\s*\(")
_SI_METRE = re.compile(rb"\bSI_UNIT\s*\(\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\.\s*\)")
_INCH = re.compile(rb"\bCONVERSION_BASED_UNIT\s*\(\s*'INCH'\s*,")
_UNIT_CONTEXT = re.compile(rb"\bGLOBAL_UNIT_ASSIGNED_CONTEXT\s*\(\s*\(([^()]*)\)\s*\)")
_STEP_REFERENCE = re.compile(rb"#([0-9]+)")
_METRE_PREFIX = {b"$": "m", b".MILLI.": "mm", b".MICRO.": "um", b".CENTI.": "cm"}


def step_statements(source, *, strict=False):
    """Yield bounded Part 21 statements, keeping quoted text and discarding comments."""
    statement = bytearray()
    carry = b""
    quoted = comment = oversized = False
    while True:
        block = source.read(_STEP_CHUNK)
        if not block:
            break
        block = carry + block
        # Keep a possible first byte of a comment delimiter for the next block.
        carry = block[-1:] if block.endswith((b"/", b"*")) else b""
        if carry:
            block = block[:-1]
        parts = _STEP_DELIMITER.split(block)
        for part, delimiter in zip(parts[::2], parts[1::2] + [b""]):
            if comment:
                if delimiter == b"*/":
                    comment = False
                continue
            if not oversized:
                if len(statement) + len(part) + len(delimiter) > _STEP_MAX_STATEMENT:
                    if strict:
                        raise ValueError("A STEP entity exceeds the supported local-repair layout scan.")
                    oversized = True
                else:
                    statement.extend(part)
            if delimiter == b"'":
                quoted = not quoted
            elif not quoted:
                if delimiter == b"/*":
                    comment = True
                    delimiter = b" "  # Comments separate tokens.
                elif delimiter == b";":
                    if not oversized:
                        yield bytes(statement)
                    statement.clear()
                    oversized = False
                    continue
            if not oversized:
                statement.extend(delimiter)


def step_length_unit(path):
    """Read declared length units across the STEP data section without loading the file."""
    declared, assigned = {}, set()
    in_data = False
    with open(path, "rb") as source:
        for statement in step_statements(source):
            code = statement.strip().upper()
            if code == b"DATA":
                in_data = True
                continue
            if code == b"ENDSEC":
                in_data = False
                continue
            if not in_data or not any(key in code for key in (b"LENGTH_UNIT", b"CONVERSION_BASED_UNIT", b"GLOBAL_UNIT_ASSIGNED_CONTEXT")):
                continue
            code = _STEP_STRING.sub(lambda m: b"'INCH'" if m.group() == b"'INCH'" else b"''", code)
            entity = _STEP_ENTITY.match(code)
            if not entity:
                continue
            for context in _UNIT_CONTEXT.finditer(code):
                assigned.update(_STEP_REFERENCE.findall(context[1]))
            si = _SI_METRE.search(code)
            if _INCH.search(code):
                declared[entity[1]] = "in"
            elif _LENGTH_UNIT.search(code):
                declared[entity[1]] = _METRE_PREFIX.get(si[1], "unknown") if si else "unknown"
    # A conversion-based inch unit can reference a separate SI unit for its conversion
    # factor. Prefer length units actually assigned to representation contexts.
    units = {unit for entity, unit in declared.items() if entity in assigned} or set(declared.values())
    return units.pop() if len(units) == 1 else "unknown"


def source_info(path, length_unit):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return {"sha256": digest.hexdigest(), "sizeBytes": os.path.getsize(path),
            "lengthUnit": length_unit(path), "coordinateUnit": "mm"}


def selected_indices(job, count):
    indices = job.get("bodyIndices", list(range(min(count, MAX_BODIES))))
    if not isinstance(indices, list) or not 1 <= len(indices) <= MAX_BODIES or len(set(indices)) != len(indices):
        raise ValueError("Select 1–32 distinct body indices.")
    if any(type(i) is not int or i < 0 or i >= count for i in indices):
        raise ValueError("A selected body index does not exist in this STEP file.")
    return indices


def plane_axis(plane):
    if plane.get("axis") not in ("x", "y", "z") or type(plane.get("positionMm")) not in (int, float) or not math.isfinite(plane["positionMm"]):
        raise ValueError("A plane needs axis x, y or z and a finite positionMm.")
    return "xyz".index(plane["axis"])


def plane_surface(gmsh, axis, position, lo, hi):
    """A plane large enough to cross the selected volume, in its native model units."""
    other = [k for k in range(3) if k != axis]
    margin = max(max(hi[k] - lo[k] for k in range(3)), 1e-6)
    points = []
    for a, b in [(0, 0), (1, 0), (1, 1), (0, 1)]:
        xyz = [0., 0., 0.]
        xyz[axis] = position
        for k, upper in zip(other, (a, b)):
            xyz[k] = hi[k] + margin if upper else lo[k] - margin
        points.append(gmsh.model.occ.addPoint(*xyz))
    lines = [gmsh.model.occ.addLine(points[i], points[(i + 1) % 4]) for i in range(4)]
    return gmsh.model.occ.addPlaneSurface([gmsh.model.occ.addCurveLoop(lines)])


def probe(job, gmsh, load, extent_bounds, length_unit):
    started = time.monotonic()
    source = source_info(job["file"], length_unit)
    planes = job.get("sections", [])
    if not isinstance(planes, list) or len(planes) > MAX_SECTIONS:
        raise ValueError("At most 12 section planes may be probed at once.")
    for plane in planes:
        plane_axis(plane)
    volumes, names = load(job["file"])
    indices = selected_indices(job, len(volumes))
    bodies, sections = [], []
    for i in indices:
        tag = volumes[i]
        progress("probe-body", bodyIndex=i, tag=tag, cadName=names[i])
        lo, hi = extent_bounds(tag)
        faces = gmsh.model.getBoundary([(3, tag)], oriented=False)
        loops, _ = gmsh.model.occ.getSurfaceLoops(tag)
        bodies.append({"index": i, "cadName": names[i], "minMm": [v * 1e3 for v in lo],
                       "maxMm": [v * 1e3 for v in hi], "bboxMinExtentMm": min(hi[k] - lo[k] for k in range(3)) * 1e3,
                       "volumeMm3": gmsh.model.occ.getMass(3, tag) * 1e9,
                       "surfaceMm2": sum(gmsh.model.occ.getMass(2, s) for _, s in faces) * 1e6,
                       "faceCount": len(faces), "boundaryShellCount": len(loops)})
        for plane in planes:
            progress("probe-section", bodyIndex=i, tag=tag, cadName=names[i], **plane)
            axis = plane_axis(plane)
            position = plane["positionMm"] / 1e3
            cut_faces = []
            if lo[axis] <= position <= hi[axis]:
                sheet = plane_surface(gmsh, axis, position, lo, hi)
                cut, _ = gmsh.model.occ.intersect([(2, sheet)], [(3, tag)], removeObject=True, removeTool=False)
                gmsh.model.occ.synchronize()
                cut_faces = [t for d, t in cut if d == 2]
            samples = []
            for face in cut_faces[:MAX_FACES]:
                bounds = gmsh.model.getBoundingBox(2, face)
                samples.append({"areaMm2": gmsh.model.occ.getMass(2, face) * 1e6,
                                "minMm": [v * 1e3 for v in bounds[:3]], "maxMm": [v * 1e3 for v in bounds[3:]]})
            sections.append({**plane, "bodyIndex": i, "areaMm2": sum(gmsh.model.occ.getMass(2, f) for f in cut_faces) * 1e6,
                             "faceCount": len(cut_faces), "faces": samples, "truncated": len(cut_faces) > MAX_FACES})
            # Keep loaded solids intact; removing orphan section faces only is safe.
            original_faces = {s for _, s in faces}
            disposable = [(2, f) for f in cut_faces if f not in original_faces]
            if disposable:
                gmsh.model.occ.remove(disposable, recursive=False)
                gmsh.model.occ.synchronize()
    if source_info(job["file"], length_unit)["sha256"] != source["sha256"]:
        raise ValueError("The source STEP changed during the probe; discard these measurements and retry.")
    return {"schemaVersion": 1, "source": source, "measuredAt": datetime.now(timezone.utc).isoformat(),
            "durationMs": round((time.monotonic() - started) * 1000),
            "totals": {"bodies": len(volumes), "volumeMm3": sum(gmsh.model.occ.getMass(3, t) for t in volumes) * 1e9},
            "bodies": bodies, "sections": sections,
            "limits": {"maxBodies": MAX_BODIES, "maxSections": MAX_SECTIONS, "maxSectionFaces": MAX_FACES,
                       "maxTimeMs": job["maxTimeMs"], "maxOutputBytes": 2 * 1024 * 1024, "bodiesTruncated": len(indices) < len(volumes)},
            "limitations": ["Signed OCC volumes may be zero or negative; preserve them and review topology/numerical evidence before simulation. Positive volume alone is not proof of validity.",
                             "Bounding-box minimum extent is not local wall thickness or minimum gap.",
                            "Boundary shells can represent cavity walls; shell count is not a count of independent solid parts.",
                            "Sections are samples at requested planes, not proof of prismaticity, periodicity or flow connectivity.",
                            "Face bounding boxes include CAD tolerance. No mesh quality, curvature radius, contact resistance or physics validity is inferred."]}
