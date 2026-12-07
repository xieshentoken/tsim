"""Reconcile serialized native occurrences without bounding-box algorithm drift."""
import hashlib
import json


def vertex_signature(points):
    coordinates = sorted({tuple(round(float(v), 7) or 0.0 for v in point) for point in points})
    if not coordinates:
        return None
    return {'algorithm': 'rounded-native-vertex-coordinates-v1', 'roundingMm': 1e-7,
            'coordinateCount': len(coordinates),
            'sha256': hashlib.sha256(json.dumps(coordinates, separators=(',', ':')).encode()).hexdigest()}


def gmsh_signature(gmsh, entity):
    vertices = gmsh.model.getBoundary([entity], oriented=False, recursive=True)
    return vertex_signature(gmsh.model.getValue(0, tag, []) for dimension, tag in vertices if dimension == 0)


def native_signature(shape):
    from OCP.BRep import BRep_Tool
    from OCP.TopAbs import TopAbs_VERTEX
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    explorer = TopExp_Explorer(shape, TopAbs_VERTEX)
    points = []
    while explorer.More():
        points.append(BRep_Tool.Pnt_s(TopoDS.Vertex(explorer.Current())).Coord())
        explorer.Next()
    return vertex_signature(points)
