"""Partition the coolant planform and prove that the original base supports it."""
import math

from mesh_interfaces import assign_volume_fragments, volume_source
from surface_patches import bind_rectangles, patches_in_mm, rectangle_tools


class CoverPlanformError(ValueError):
    pass


def cover_job_in_mm(job):
    """Keep the OCC topology operations at the STEP's millimetre scale."""
    def mm(value):
        return 1000 * value

    def point(values):
        return [mm(value) for value in values]

    outline = job["outline"]
    outline_mm = {"kind": "auto", "margin": mm(outline["margin"])} if outline["kind"] == "auto" else {
        "kind": "rectangle", "min": point(outline["min"]), "max": point(outline["max"])}
    return {**job, "outline": outline_mm,
            "ports": [{**port, "center": point(port["center"]), "diameter": mm(port["diameter"])} for port in job["ports"]],
            "sizes": point(job.get("sizes", [])), "baseSize": mm(job["baseSize"]),
            **({"size": mm(job["size"])} if "size" in job else {}),
            "surfacePatches": patches_in_mm(job.get("surfacePatches", []))}


def layer_result_in_si(result):
    """Only the CAD worker uses mm. TypeScript estimates continue to use SI."""
    for fields, factor in ((('floorZ', 'coverZ', 'height', 'baseBottomZ', 'minGap'), 1e-3),
                           (('pinArea', 'cavityArea', 'baseBottomArea'), 1e-6), (('fluidVolume', 'baseVolume'), 1e-9)):
        for field in fields:
            if result[field] is not None:
                result[field] *= factor
    for field in ("outline", "pinFootprint", "baseFootprint"):
        if result[field] is not None:
            result[field] = {side: [value * 1e-3 for value in point] for side, point in result[field].items()}
    pins = result["pinArray"]
    if pins:
        pins["size"] = [value * 1e-3 for value in pins["size"]]
        pins["perimeter"] *= 1e-3
        pins["area"] *= 1e-6
        for axis in ("x", "y"):
            if pins[axis]:
                pins[axis]["rowSpacing"] *= 1e-3
                if pins[axis]["pitch"] is not None:
                    pins[axis]["pitch"] *= 1e-3
    for row in result["counts"]:
        row["size"] *= 1e-3
    return result


def faces_upward(model, volume, face, epsilon):
    """Check sidedness at a point on the trimmed face, clear of pin footprints."""
    lo, hi = model.getParametrizationBounds(2, face)
    for u, v in ((0.5, 0.5), (0.25, 0.25), (0.75, 0.75), (0.25, 0.75), (0.75, 0.25),
                 (0.1, 0.1), (0.9, 0.9), (0.1, 0.9), (0.9, 0.1), (0.2, 0.5), (0.5, 0.2), (0.8, 0.5), (0.5, 0.8)):
        uv = [lo[0] + u * (hi[0] - lo[0]), lo[1] + v * (hi[1] - lo[1])]
        if not model.isInside(2, face, uv, parametric=True):
            continue
        x, y, z = model.getValue(2, face, uv)
        below = bool(model.isInside(3, volume, [x, y, z - epsilon]))
        above = bool(model.isInside(3, volume, [x, y, z + epsilon]))
        if below != above:
            return below
    return False


def port_coverage(model, fluid, ports, face_region, face_port, tolerance):
    coolant = {face for face, region in face_region.items() if region == fluid}
    area_by_port = {port["name"]: 0.0 for port in ports}
    adjacent = {}
    for face in coolant:
        if face in face_port:
            area_by_port[face_port[face]] += model.occ.getMass(2, face)
        for _, curve in model.getBoundary([(2, face)], oriented=False):
            adjacent.setdefault(curve, set()).add(face)

    problems = []
    evidence = [{"name": p["name"], "openAreaM2": area_by_port[p["name"]] * 1e-6,
                 "nominalAreaM2": math.pi * (p["diameter"] / 2) ** 2 * 1e-6}
                for p in ports]
    for row in evidence:
        if area_by_port[row["name"]] <= tolerance ** 2:
            problems.append(f"Port '{row['name']}' has no open fluid area after subtracting the pin tips.")
    if not coolant:
        return evidence, [*problems, "The cavity has no open coolant cross-section."]

    neighbors = {face: set() for face in coolant}
    for curve, faces in adjacent.items():
        if len(faces) > 1 and model.occ.getMass(1, curve) > tolerance:
            for face in faces:
                neighbors[face].update(faces - {face})
    visited = set()
    pending = [min(coolant)]
    while pending:
        face = pending.pop()
        if face in visited:
            continue
        visited.add(face)
        pending.extend(neighbors[face] - visited)
    if visited != coolant:
        face = min(coolant - visited)
        x, y, z = model.occ.getCenterOfMass(2, face)
        problems.append(f"The coolant planform has disconnected areas near ({x:.6g}, {y:.6g}, {z:.6g}) mm; verify the inlet and outlet communicate through one cavity.")
    return evidence, problems


def build_planform(model, job, g, omin, omax):
    """Imprint the cavity, pins and ports on the actual lower solids and map the bottom heater."""
    occ = model.occ
    floor = g["floor"]
    lower = [(t, g["volumes"][t], g["body_index"][t]) for t in g["below"]]
    for t in g["straddle"]:
        lo, hi, extent = g["lo"], g["hi"], g["extent"]
        cut = occ.addBox(lo[0] - extent, lo[1] - extent, lo[2] - extent,
                         hi[0] - lo[0] + 2 * extent, hi[1] - lo[1] + 2 * extent, floor - lo[2] + extent)
        part, _ = occ.intersect([(3, t)], [(3, cut)], removeObject=True, removeTool=True)
        lower.extend((tag, g["volumes"][t], g["body_index"][t]) for dim, tag in part if dim == 3)
    occ.remove([(3, t) for t in g["above"]], recursive=True)
    cavity_area = (omax[0] - omin[0]) * (omax[1] - omin[1])
    rect = occ.addRectangle(omin[0], omin[1], floor, omax[0] - omin[0], omax[1] - omin[1])
    ports = job["ports"]
    disks = [occ.addDisk(p["center"][0], p["center"][1], floor, p["diameter"] / 2, p["diameter"] / 2) for p in ports]
    patches = job.get("surfacePatches", [])
    objects = [(3, tag) for tag, _, _ in lower]
    tools = [(2, rect)] + [(2, f) for f in g["sections"]] + [(2, d) for d in disks] + rectangle_tools(model, patches)
    sources = [volume_source(model, tag, f"lower volume {tag}", region, index=index, volume_to_mm3=1) for tag, region, index in lower]
    _, mapping = occ.fragment(objects, tools)
    occ.synchronize()

    n = len(objects)
    vol_region = assign_volume_fragments(model, sources, mapping[:n], volume_to_mm3=1)
    rect_faces = {tag for dim, tag in mapping[n] if dim == 2}
    support_area = sum(occ.getMass(2, face) for face in rect_faces)
    if abs(support_area - cavity_area) > cavity_area * 1e-6:
        raise CoverPlanformError(f"The cavity partition at Z={floor:.6g} mm does not cover the full rectangle ({support_area:.6g} of {cavity_area:.6g} mm²).")
    unjoined = {}
    for face in rect_faces:
        up, _ = model.getAdjacencies(2, face)
        if not any(v in vol_region for v in up):
            unjoined[face] = occ.getMass(2, face)

    section_owners = {}
    port_offset = n + 1 + len(g["sections"])
    for f, out in zip(g["sections"], mapping[n + 1:port_offset]):
        assigned = {tag for dim, tag in out if dim == 2}
        if not assigned or not assigned <= rect_faces:
            raise CoverPlanformError(f"Mesh partition lost cross-section {f} of {g['section_region'][f]!r}.")
        region = g["section_region"][f]
        for face in assigned:
            prior = section_owners.setdefault(face, region)
            if prior != region:
                raise CoverPlanformError(f"Mesh partition has ambiguous ownership of cross-section face {face}: {prior!r} and {region!r}.")
    face_region = {f: section_owners.get(f, job["fluidRegion"]) for f in rect_faces}
    face_port = {tag: p["name"] for p, rows in zip(ports, mapping[port_offset:port_offset + len(ports)])
                 for dim, tag in rows if dim == 2 and tag in face_region}
    port_areas, port_problems = port_coverage(model, job["fluidRegion"], ports, face_region, face_port, g["tol"])
    if unjoined:
        largest = max(unjoined, key=unjoined.get)
        x, y, z = occ.getCenterOfMass(2, largest)
        area = sum(unjoined.values())
        port_problems.insert(0, f"The OCC partition left {area:.6g} mm² of cavity floor without an adjacent lower solid. "
                             f"Largest fragment centroid: ({x:.6g}, {y:.6g}, {z:.6g}) mm. Check floor coverage or the partition topology.")

    original_volumes = {}
    if patches:
        for (_, _, index), rows in zip(lower, mapping[:n]):
            original_volumes.setdefault(index, set()).update(tag for dim, tag in rows if dim == 3)
    heating_faces = bind_rectangles(model, patches, mapping[port_offset + len(ports):], original_volumes, vol_region)
    side_curves = {"xMin": [], "xMax": [], "yMin": [], "yMax": []}
    seen = set()
    for face in face_region:
        for _, c in model.getBoundary([(2, face)], oriented=False):
            if c in seen:
                continue
            seen.add(c)
            b = model.getBoundingBox(1, c)
            sides = (("xMin", 0, omin[0]), ("xMax", 0, omax[0]), ("yMin", 1, omin[1]), ("yMax", 1, omax[1]))
            for side, axis, val in sides:
                if abs(b[axis] - val) < 10 * g["tol"] and abs(b[axis + 3] - val) < 10 * g["tol"]:
                    side_curves[side].append(c)
    return vol_region, face_region, face_port, side_curves, heating_faces, port_areas, port_problems


def refine_base_tetrahedra(model, vol_region, face_region, layers, max_cells):
    """Refine boundary tets while retaining every triangle shared with a prism."""
    from tet_boundary_refinement import refine_boundary_tets
    layer_cells = layers * sum(sum(len(tags) for tags in model.mesh.getElements(2, f)[1]) for f in face_region)
    if layer_cells >= max_cells:
        raise ValueError(f"The coolant and pin layers require {layer_cells} cells before meshing the base, at or above maxCells ({max_cells}).")
    surfaces = {volume: [] for volume in vol_region}
    for _, face in model.getEntities(2):
        up, _ = model.getAdjacencies(2, face)
        owners = [volume for volume in up if volume in vol_region]
        regions = {vol_region[volume] for volume in owners}
        if len(owners) == 2 and len(regions) == 1:
            continue
        for volume in owners:
            if face_region.get(face) != vol_region[volume]:
                surfaces[volume].append(face)
    refine_boundary_tets(model, vol_region, surfaces, max_cells - layer_cells, balance_base_faces=True)
