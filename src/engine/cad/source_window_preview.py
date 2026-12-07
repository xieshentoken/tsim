"""Display the original STEP skins inside a world-space repair window, without box caps."""
import re
from pathlib import Path

from assembly_step import bounds, inventory, overlaps_bounds, read_step, subshapes
from local_junction_contract import digest, finite_vector
from local_junction_identity import gmsh_signature, native_signature
from OCP.BRep import BRep_Tool
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


def clip_polygon(points, box):
    """Sutherland–Hodgman clipping against six axis-aligned half spaces."""
    for axis in range(3):
        for side, plane in ((1, box[axis]), (-1, box[axis + 3])):
            if not points:
                return []
            output = []
            prev = points[-1]
            prev_dist = side * (prev[axis] - plane)
            for point in points:
                dist = side * (point[axis] - plane)
                if (dist < 0) != (prev_dist < 0):
                    t = prev_dist / (prev_dist - dist)
                    cut = [v + t * (w - v) for v, w in zip(prev, point)]
                    cut[axis] = plane
                    output.append(tuple(cut))
                if dist >= 0:
                    output.append(point)
                prev, prev_dist = point, dist
            points = output
    return points


def surface(shape, region, box, deflection):
    positions, indices, ids, missed = [], [], {}, 0
    for native_face in subshapes(shape, TopAbs_FACE):
        if not overlaps_bounds(bounds(native_face), box, deflection):
            continue
        face = TopoDS.Face(native_face)
        mesher = BRepMesh_IncrementalMesh(face, deflection, False, 0.12, False)
        location = TopLoc_Location()
        mesh = BRep_Tool.Triangulation_s(face, location)
        if not mesher.IsDone() or mesh is None:
            missed += 1
            continue
        if mesh.NbTriangles() > 600000:
            raise ValueError("A source face exceeds the local display budget.")
        transform = location.Transformation()
        nodes = [mesh.Node(i).Transformed(transform).Coord() for i in range(1, mesh.NbNodes()+1)]
        for i in range(1, mesh.NbTriangles()+1):
            tri = mesh.Triangle(i).Get()
            a, b, c = [nodes[n-1] for n in tri]
            if any(max(a[k], b[k], c[k]) < box[k] or min(a[k], b[k], c[k]) > box[k+3] for k in range(3)):
                continue
            poly = clip_polygon([a, c, b] if face.Orientation() == TopAbs_REVERSED else [a, b, c], box)
            for j in range(1, len(poly)-1):
                corner = [poly[0], poly[j], poly[j+1]]
                if len(set(corner)) < 3:
                    continue
                for p in corner:
                    if p not in ids:
                        ids[p] = len(ids)
                        positions.extend(p)
                    indices.append(ids[p])
            if len(indices) > 255000:
                raise ValueError("The source window exceeds the local display budget.")
    return {"region": region, "positions": positions, "indices": indices}, missed


def selected_indices(names, assignments, regions):
    # The CAD spec uses ordered, first-match rules with only '*' as a wildcard.
    patterns = [(row["id"], re.compile(".*".join(re.escape(s) for s in row["cadName"].split("*"))))
                for row in assignments]
    owners = [next((region for region, pattern in patterns if pattern.fullmatch(name)), None) for name in names]
    if len(set(regions)) != 2 or any(owners.count(region) != 1 for region in regions):
        raise ValueError("Select two uniquely assigned source solids for a local comparison.")
    return [(region, owners.index(region)) for region in regions]


def preview(job, gmsh, load, step_length_unit):
    file = Path(job["file"])
    box, rows = job["boundsMm"], job["regions"]
    explicit_index = job.get("bodyIndex")
    if (not finite_vector(box, 6) or any(box[k] >= box[k+3] for k in range(3))
            or len(rows) != (1 if explicit_index is not None else 2)):
        raise ValueError("Select a finite repair window and its source occurrences.")
    if digest(file) != job["sourceSha256"] or step_length_unit(str(file)) != "mm":
        raise ValueError("The original millimetre STEP changed since this candidate was generated.")
    tags, names = load(str(file), target_unit="MM")
    doc = read_step(str(file))
    _, instances, _ = inventory(doc)
    wanted = {}
    if explicit_index is not None:
        if type(explicit_index) is not int or not 0 <= explicit_index < len(tags):
            raise ValueError("The selected index is outside the current CAD inventory.")
        selection = [(rows[0], explicit_index)]
    else:
        selection = selected_indices(names, job["assignments"], rows)
    for region, idx in selection:
        signature = gmsh_signature(gmsh, (3, tags[idx]))
        if not signature or signature["sha256"] in wanted:
            raise ValueError("The original CAD instance cannot be uniquely located.")
        wanted[signature["sha256"]] = region
    matched, regions, warnings = set(), [], []
    width = max(box[k+3] - box[k] for k in range(3))
    deflection = min(0.02, max(0.0001, width / 400))
    for instance in instances:
        shape = instance.shape
        signature = native_signature(shape)
        region = signature and wanted.get(signature["sha256"])
        if region is None:
            continue
        if region in matched:
            raise ValueError("Two original occurrences match the same source region.")
        matched.add(region)
        patch, missing = surface(shape, region, box, deflection)
        if patch["indices"]:
            regions.append(patch)
        else:
            warnings.append(f"{region}: no source skin intersects the display window at this tessellation.")
        if missing:
            warnings.append(f"{region}: {missing} source faces overlapping the window could not be tessellated.")
    if matched != set(wanted.values()) or not regions or digest(file) != job["sourceSha256"]:
        raise ValueError("No uniquely identified original STEP skins are available in this window.")
    return {"sourceSha256": job["sourceSha256"], "boundsMm": box, "sourceRegions": regions,
            "sourceWarnings": warnings, "sourceDeflectionMm": deflection}
