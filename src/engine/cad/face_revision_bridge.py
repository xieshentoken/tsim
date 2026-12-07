"""Reconcile picked Gmsh face ordinals with native XDE face indices on identical STEP bytes."""
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.GeomAbs import GeomAbs_Plane
from OCP.TopAbs import TopAbs_FACE, TopAbs_IN, TopAbs_ON, TopAbs_REVERSED
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt

from assembly_step import (
    AREA_MM2, GMSH_BOUNDS_MM, LENGTH_MM, face_rows, gmsh_inventory, inventory,
    metrics, near, read_step, subshapes, vectors_near,
)
from cad_validity import require_source, selected_occurrences


def matches_plane(shape, face, native_row):
    kind, area, centre, box = native_row
    if (kind != int(GeomAbs_Plane) or not near(area, face["areaMm2"], AREA_MM2, 1e-8)
            or not vectors_near(centre, face["centroidMm"], LENGTH_MM)
            or not vectors_near(box, face["boundsMm"], GMSH_BOUNDS_MM)):
        return False
    plane = BRepAdaptor_Surface(shape).Plane()
    sign = -1 if shape.Orientation() == TopAbs_REVERSED else 1
    normal = plane.Axis().Direction().Coord()
    if sum(sign * a * b for a, b in zip(normal, face["normal"])) < 1 - 1e-10:
        return False
    # A face's centroid can be outside its trim. Check actual interior witnesses
    # from display triangles, in addition to its native area, centre and bounds.
    triangles = face["trianglesMm"]
    if not triangles or len(triangles) % 9:
        return False
    count = len(triangles) // 9
    for index in range(0, count, max(1, count // 64)):
        t = triangles[9 * index:9 * index + 9]
        point = gp_Pnt(*(sum(t[j::3]) / 3 for j in range(3)))
        if plane.Distance(point) > LENGTH_MM or BRepClass_FaceClassifier(shape, point, LENGTH_MM).State() not in (TopAbs_IN, TopAbs_ON):
            return False
    return True


def read(job, gmsh, load, length_unit, face_reader):
    path, indices = job["file"], job["bodyIndices"]
    if (not isinstance(indices, list) or not 0 < len(indices) <= 32
            or any(type(i) is not int or i < 0 for i in indices) or len(set(indices)) != len(indices)):
        raise ValueError("Select 1–32 distinct STEP instances for face identity.")
    before = require_source(path, job["sourceSha256"], length_unit)
    names, imported = gmsh_inventory(gmsh, path, load)
    if max(indices) >= len(names):
        raise ValueError("A face binding refers to a missing assembly instance.")
    _, native, _ = inventory(read_step(path))
    selected = selected_occurrences(imported, names, native, [metrics(row.shape) for row in native], indices)
    inventory_rows = face_reader(job)
    result = []
    for index, (position, confidence) in zip(indices, selected):
        instance = native[position]
        if confidence != "geometry":
            raise ValueError("Native to imported face identity requires a verified assembly occurrence.")
        shapes = [TopoDS.Face(face) for face in subshapes(instance.shape, TopAbs_FACE)]
        native_rows = face_rows(instance.shape)
        rows = [face for face in inventory_rows["faces"] if face["bodyIndex"] == index]
        if len(rows) != len(shapes) or any(face["cadName"] != names[index] for face in rows):
            raise ValueError("The native and imported face inventories disagree.")
        for face in rows:
            if face["surfaceType"] != "Plane" or not face.get("normal"):
                continue
            matches = [i for i, (shape, row) in enumerate(zip(shapes, native_rows), 1)
                       if matches_plane(shape, face, row)]
            if len(matches) == 1:
                result.append({"nativeFaceIndex": matches[0], "instancePath": instance.path, "face": face})
    if require_source(path, job["sourceSha256"], length_unit) != before:
        raise ValueError("The STEP changed while reconciling the face identities.")
    return {"sourceSha256": before["sha256"], "faces": result}
