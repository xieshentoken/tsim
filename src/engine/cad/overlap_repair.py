"""Local, explicitly owned overlap repair for a pair of rectilinear STEP blocks."""

import math
import os
import re
from collections import Counter
from itertools import product

from geometry_diagnostics import source_info, step_statements
from overlap_workspace import OverlapWorkspace
from worker_progress import progress


# This operation works on millimetre STEP solids. Refuse features too close to
# OCC's native STEP precision for this narrow rectilinear verification.
LENGTH_EPS_MM = 1e-6
_REFERENCE = re.compile(rb"#([0-9]+)")
_QUOTED = re.compile(rb"'(?:[^']|'')*'")
_ENTITY = re.compile(rb"\s*#([0-9]+)\s*=\s*([A-Z][A-Z0-9_]*)\s*\((.*)\)\s*$", re.S)
_COORDINATES = re.compile(rb"^\s*'',\s*\(([^()]*)\)\s*$")


def verify_step_layout(path):
    """Accept two direct solids or two identity-placed leaves under one root."""
    geometry = {}
    references = {}
    occurrences = []
    transformations = []
    solids = relationships = 0
    with open(path, "rb") as source:
        for statement in step_statements(source, strict=True):
            code = _QUOTED.sub(b"''", statement).upper()
            if any(key in code for key in (
                b"BREP_WITH_VOIDS", b"MAPPED_ITEM", b"REPRESENTATION_MAP", b"CARTESIAN_TRANSFORMATION_OPERATOR",
                b"PROPERTY_DEFINITION", b"STYLED_ITEM", b"PRESENTATION_LAYER_ASSIGNMENT",
                b"MATERIAL_DESIGNATION", b"EXTERNALLY_DEFINED", b"DOCUMENT_FILE",
            )):
                raise ValueError("STEP attributes, mapped instances or void bodies require the advanced CAD workflow.")
            relationships += code.count(b"REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION")
            match = _ENTITY.fullmatch(code)
            if not match:
                continue
            index, kind, args = match.groups()
            if kind == b"MANIFOLD_SOLID_BREP":
                solids += 1
                if solids > 2:
                    raise ValueError("Local repair supports exactly two STEP solids.")
            elif kind == b"NEXT_ASSEMBLY_USAGE_OCCURRENCE":
                occurrences.append(_REFERENCE.findall(args))
                if len(occurrences) > 2:
                    raise ValueError("Local repair supports only a flat pair of STEP solids.")
            elif kind == b"ITEM_DEFINED_TRANSFORMATION":
                transformations.append(_REFERENCE.findall(args))
            elif kind == b"AXIS2_PLACEMENT_3D":
                references[index] = _REFERENCE.findall(args)
            elif kind in (b"CARTESIAN_POINT", b"DIRECTION"):
                match = _COORDINATES.fullmatch(args)
                if match:
                    geometry[index] = kind, tuple(float(v) for v in match[1].split(b","))
    if solids != 2:
        raise ValueError("Local repair supports exactly two STEP solids.")
    if not occurrences and not transformations and not relationships:
        return
    if (len(occurrences) != 2 or len(transformations) != 2 or relationships != 2
            or any(len(row) != 2 for row in (*occurrences, *transformations))
            or occurrences[0][0] != occurrences[1][0]
            or len({occurrences[0][0], occurrences[0][1], occurrences[1][1]}) != 3):
        raise ValueError("Local repair cannot preserve this STEP assembly hierarchy.")
    for a, b in transformations:
        start, end = references.get(a, []), references.get(b, [])
        starts = [geometry.get(tag) for tag in start]
        ends = [geometry.get(tag) for tag in end]
        if len(starts) != 3 or starts != ends or any(v is None or len(v[1]) != 3 or not all(map(math.isfinite, v[1])) for v in starts):
            raise ValueError("Local repair requires identity STEP component placements.")


def load_pair(gmsh, path, unit="MM"):
    gmsh.option.setString("Geometry.OCCTargetUnit", unit)
    gmsh.model.occ.importShapes(path, highestDimOnly=False)
    gmsh.model.occ.synchronize()
    bodies = [tag for _, tag in gmsh.model.getEntities(3)]
    if len(bodies) != 2:
        raise ValueError("Expected two distinct solids when importing the STEP.")
    # Reject dangling faces, wires or points which a solid rewrite would discard.
    for dim in (3, 2, 1):
        entities = gmsh.model.getEntities(dim)
        boundary = set(gmsh.model.getBoundary(entities, combined=False, oriented=False))
        if boundary != set(gmsh.model.getEntities(dim - 1)):
            raise ValueError("STEP contains geometry outside the two solid boundaries.")
    return bodies


def shape(gmsh, tag, mm_per_unit=1):
    model = gmsh.model
    oriented = model.getBoundary([(3, tag)], oriented=True)
    faces = [(dim, abs(face)) for dim, face in oriented]

    def point(tag):
        return tuple(v * mm_per_unit for v in model.getValue(0, tag, []))

    vertices = [point(p) for _, p in model.getBoundary([(3, tag)], recursive=True)]
    volume = model.occ.getMass(3, tag) * mm_per_unit ** 3
    shells, _ = model.occ.getSurfaceLoops(tag)
    if not vertices or not all(math.isfinite(v) for p in vertices for v in p) or not math.isfinite(volume) or volume <= 0 or len(shells) != 1:
        raise ValueError("Expected a bounded solid with a single closed shell and positive signed volume.")
    signed_edges = [edge if face > 0 else -edge for dim, face in oriented
                    for _, edge in model.getBoundary([(dim, abs(face))], oriented=True)]
    edges = Counter(map(abs, signed_edges))
    direction = Counter(signed_edges)
    if not edges or len(set(faces)) != len(faces) or any(n != 2 or direction[edge] != direction[-edge] for edge, n in edges.items()):
        raise ValueError("The repair solid boundary has an open, misoriented or non-manifold edge.")
    for face in faces:
        if model.getType(*face) != "Plane":
            raise ValueError("Local overlap repair supports only axis-aligned planar faces.")
        verts = [point(p) for _, p in model.getBoundary([face], recursive=True)]
        if not verts or not any(max(p[k] for p in verts) - min(p[k] for p in verts) <= LENGTH_EPS_MM for k in range(3)):
            raise ValueError("Local overlap repair requires axis-aligned faces.")
    for edge in edges:
        points = [point(p) for _, p in model.getBoundary([(1, edge)], oriented=False)]
        if model.getType(1, edge) != "Line" or len(points) != 2 or sum(abs(a - b) > LENGTH_EPS_MM for a, b in zip(*points)) != 1:
            raise ValueError("Local overlap repair requires straight axis-aligned solid edges.")
    bounds = (tuple(map(min, zip(*vertices))), tuple(map(max, zip(*vertices))))
    area = sum(model.occ.getMass(*face) for face in faces) * mm_per_unit ** 2
    return bounds, vertices, volume, area, len(faces)


def box_contains(bounds, point):
    return all(lo < x < hi for lo, x, hi in zip(bounds[0], point, bounds[1]))


def box_measure(bounds):
    return math.prod(hi - lo for lo, hi in zip(*bounds))


def near(value, expected):
    return math.isclose(value, expected, rel_tol=1e-8, abs_tol=1e-12)


def expected_partition(retain, trim):
    planes = [sorted(set((retain[0][k], retain[1][k], trim[0][k], trim[1][k]))) for k in range(3)]
    widths = [[b - a for a, b in zip(axis, axis[1:])] for axis in planes]
    if min(w for axis in widths for w in axis) <= 10 * LENGTH_EPS_MM:
        raise ValueError("Some source faces are closer than the supported STEP verification resolution.")
    points, owners, areas = {}, {}, [0., 0.]
    contact = 0.
    for cell in product(*(range(len(axis)) for axis in widths)):
        p = [(axis[i] + axis[i + 1]) / 2 for axis, i in zip(planes, cell)]
        points[cell] = p
        owners[cell] = 0 if box_contains(retain, p) else 1 if box_contains(trim, p) else None
    for cell, owner in owners.items():
        if owner is None:
            continue
        for k in range(3):
            area = math.prod(widths[j][cell[j]] for j in range(3) if j != k)
            for direction in (-1, 1):
                neighbor = tuple(i + direction if j == k else i for j, i in enumerate(cell))
                adjacent = owners.get(neighbor)
                if adjacent != owner:
                    areas[owner] += area
                    if owner == 0 and adjacent == 1:
                        contact += area
    return planes, points, owners, areas, contact


def identify_output(gmsh, bodies, partition, volumes, mm_per_unit=1):
    planes, points, owners, areas, _ = partition
    roles = {}
    measured = {}
    for index, tag in enumerate(bodies):
        _, vertices, volume, area, _ = shape(gmsh, tag, mm_per_unit)
        if any(not any(abs(v - x) <= LENGTH_EPS_MM for x in planes[k]) for p in vertices for k, v in enumerate(p)):
            raise ValueError("The repaired STEP has geometry outside the source plane coordinates.")
        inside = {cell for cell, p in points.items() if gmsh.model.isInside(3, tag, [v / mm_per_unit for v in p])}
        matches = [role for role in (0, 1) if inside == {cell for cell, owner in owners.items() if owner == role}
                   and near(volume, volumes[role]) and near(area, areas[role])]
        if len(matches) != 1 or matches[0] in roles:
            raise ValueError("Cannot reconcile the repaired STEP's body geometry and material lineage.")
        roles[matches[0]] = index
        measured[index] = volume
    return roles, measured


def repair(job, gmsh, body_names, length_unit):
    file = job["file"]
    progress("repair-check-source")
    source = source_info(file, length_unit)
    if source["sha256"] != job["sourceSha256"]:
        raise ValueError("The STEP changed since the diagnostic measurement. Inspect it again.")
    if source["lengthUnit"] != "mm":
        raise ValueError("Local overlap repair requires explicitly millimetre STEP geometry.")
    verify_step_layout(file)
    indices = (job["retainBodyIndex"], job["trimBodyIndex"])
    box = job["boundsMm"]
    lower, upper = box["min"], box["max"]
    if (any(type(i) is not int for i in indices) or set(indices) != {0, 1}
            or len(lower) != 3 or len(upper) != 3 or not all(type(v) in (int, float) and math.isfinite(v) for v in (*lower, *upper))
            or any(a >= b for a, b in zip(lower, upper))):
        raise ValueError("Specify two distinct source indices and finite ordered repair bounds in mm.")

    # The public diagnostics measure in metres. Confirm the model order and
    # source fingerprint in its normal import scale before editing in mm.
    normal_bodies = load_pair(gmsh, file, "M")
    reference = [shape(gmsh, tag, 1000) for tag in normal_bodies]
    names = body_names(normal_bodies)
    gmsh.model.add("overlap-repair")
    bodies = load_pair(gmsh, file)
    if len(reference) != 2 or names != body_names(bodies):
        raise ValueError("Source body identity differs between the diagnostic and editing imports.")
    stats = [shape(gmsh, tag) for tag in bodies]
    for index, (bounds, vertices, volume, _area, faces) in enumerate(stats):
        corners = set(product(*zip(*bounds)))
        if faces != 6 or set(vertices) != corners or not near(volume, box_measure(bounds)):
            raise ValueError("Local overlap repair supports only two axis-aligned box solids.")
        normal_bounds, _, normal_volume, _, _ = reference[index]
        if not near(volume, normal_volume) or any(abs(a - b) > LENGTH_EPS_MM for original, normal in zip(bounds, normal_bounds) for a, b in zip(original, normal)):
            raise ValueError("Source body geometry differs between the diagnostic and editing imports.")
    retained, trimmed = [bodies[i] for i in indices]
    retain, trim = [stats[i][0] for i in indices]
    common = tuple(map(max, zip(retain[0], trim[0]))), tuple(map(min, zip(retain[1], trim[1])))
    if any(b - a <= 10 * LENGTH_EPS_MM for a, b in zip(*common)):
        raise ValueError("No resolvable volumetric overlap exists between the two selected bodies.")
    if any(a < lo or b > hi for a, b, lo, hi in zip(common[0], common[1], lower, upper)):
        raise ValueError("The overlap extends outside the supplied repair bounds; no candidate was created.")
    removed = box_measure(common)
    before = [stats[i][2] for i in indices]
    after = [before[0], before[1] - removed]
    if after[1] <= 0 or near(after[1], 0):
        raise ValueError("The requested cut would consume the whole trimmed body.")

    partition = expected_partition(retain, trim)
    progress("repair-cut", retainBodyIndex=indices[0], trimBodyIndex=indices[1], overlapMm3=removed)
    result, _ = gmsh.model.occ.cut([(3, trimmed)], [(3, retained)], removeObject=True, removeTool=False)
    gmsh.model.occ.synchronize()
    if len(result) != 1 or result[0][0] != 3:
        raise ValueError("The cut lost or split the trimmed body.")
    identify_output(gmsh, [retained, result[0][1]], partition, after)
    progress("repair-write-step")
    output = job["candidateStep"]
    gmsh.write(output)
    gmsh.model.add("overlap-repair-reimport")
    progress("repair-reimport")
    output_bodies = load_pair(gmsh, output)
    identify_output(gmsh, output_bodies, partition, after)
    with OverlapWorkspace(gmsh, job_dir=os.path.dirname(job["out"])) as workspace:
        residual = workspace.volume(*output_bodies)
    # Verify with the normal import scale too. It is this entity order and
    # naming which subsequent material and boundary mapping will consume.
    gmsh.model.add("overlap-repair-inspection")
    output_bodies_m = load_pair(gmsh, output, "M")
    roles, measured = identify_output(gmsh, output_bodies_m, partition, after, 1000)
    candidate_names = body_names(output_bodies_m)
    candidate_source = source_info(output, length_unit)
    if residual != 0 or candidate_source["lengthUnit"] != "mm":
        raise ValueError("The repaired STEP still overlaps or changed length units on re-import.")
    if source_info(file, length_unit) != source:
        raise ValueError("The source STEP changed during repair.")
    mapping = []
    for role, index in enumerate(indices):
        candidate = roles[role]
        mapping.append({"sourceIndex": index, "sourceName": names[index], "candidateIndex": candidate,
                        "candidateName": candidate_names[candidate], "beforeVolumeMm3": before[role],
                        "afterVolumeMm3": measured[candidate]})
    progress("repair-verified", contactAreaMm2=partition[-1])
    return {"schemaVersion": 1, "source": source, "outputSha256": candidate_source["sha256"],
            "operation": {"retainBodyIndex": indices[0], "trimBodyIndex": indices[1], "boundsMm": box},
            "removedVolumeMm3": removed, "residualOverlapMm3": residual, "contactAreaMm2": partition[-1],
            "bodyMapping": mapping, "requiresRemapping": ["materials", "boundaries", "interfaces", "heatSources"]}
