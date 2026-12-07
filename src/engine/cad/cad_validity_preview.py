"""Display facets from the exact OCCT face that failed the validity check."""
import math

from OCP.BRep import BRep_Tool
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


def face_triangles(face_shape, bounds_mm, remaining):
    if not bounds_mm or remaining < 9:
        return None
    try:
        face = TopoDS.Face(face_shape)
        scale = max(bounds_mm[i + 3] - bounds_mm[i] for i in range(3))
        if not math.isfinite(scale) or scale <= 0:
            return None
        # Facets are display-only and added after the validity measurements.
        mesher = BRepMesh_IncrementalMesh(face, max(scale * 0.002, 0.0001), False, 0.35, False)
        if not mesher.IsDone():
            return None
        location = TopLoc_Location()
        mesh = BRep_Tool.Triangulation_s(face, location)
        if mesh is None or not 0 < mesh.NbTriangles() * 9 <= min(remaining, 5400):
            return None
        transform = location.Transformation()
        points = [mesh.Node(i).Transformed(transform).Coord() for i in range(1, mesh.NbNodes() + 1)]
        triangles = [coordinate
                     for i in range(1, mesh.NbTriangles() + 1)
                     for j in mesh.Triangle(i).Get()
                     for coordinate in points[j - 1]]
        if all(math.isfinite(v) for v in triangles):
            return triangles
    except (AttributeError, TypeError, ValueError, RuntimeError):
        return None
    return None
