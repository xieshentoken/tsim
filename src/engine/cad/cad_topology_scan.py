"""Read-only measurements of small and free subshapes on a selected STEP occurrence."""
import math

from OCP.BRep import BRep_Tool
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.collections import (IndexedDataMap_TopoDS_Shape_List_TopoDS_Shape_TopTools_ShapeMapHasher,
                             IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher)

from assembly_step import bounds

SCAN_LIMIT = 4096
FINDING_LIMIT = 24


def scan(shape, limit_mm):
    edges, faces = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher(), IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
    TopExp.MapShapes_s(shape, TopAbs_EDGE, edges)
    TopExp.MapShapes_s(shape, TopAbs_FACE, faces)
    ancestors = IndexedDataMap_TopoDS_Shape_List_TopoDS_Shape_TopTools_ShapeMapHasher()
    TopExp.MapShapesAndAncestors_s(shape, TopAbs_EDGE, TopAbs_FACE, ancestors)
    complete = edges.Size() <= SCAN_LIMIT and faces.Size() <= SCAN_LIMIT
    total = 0
    findings = []

    def record(kind, index, entity, measure=None):
        nonlocal total
        total += 1
        if len(findings) >= FINDING_LIMIT:
            return
        box = bounds(entity)
        if len(box) != 6 or not all(math.isfinite(value) for value in box):
            raise ValueError("Subshape bounds are unavailable.")
        findings.append({"kind": kind, "index": index, "boundsMm": box,
                         **({"measure": measure} if measure is not None else {})})

    for index in range(1, min(SCAN_LIMIT, edges.Size()) + 1):
        edge = TopoDS.Edge(edges.FindKey(index))
        if BRep_Tool.Degenerated_s(edge):
            continue
        try:
            incident = {faces.FindIndex(face) for face in ancestors.FindFromKey(edge)} if ancestors.Contains(edge) else set()
            sewn = len(incident) == 1 and BRep_Tool.IsClosed_s(edge, TopoDS.Face(faces.FindKey(next(iter(incident)))))
            if len(incident) < 2 and not sewn:
                record("free-edge", index, edge)
            properties = GProp_GProps()
            BRepGProp.LinearProperties_s(edge, properties)
            length = properties.Mass()
            if not math.isfinite(length) or length < 0:
                raise ValueError("Edge length is unavailable.")
            if length <= limit_mm:
                record("small-edge", index, edge, length)
        except (ValueError, RuntimeError, Standard_Failure):
            complete = False

    for index in range(1, min(SCAN_LIMIT, faces.Size()) + 1):
        face = TopoDS.Face(faces.FindKey(index))
        try:
            properties = GProp_GProps()
            BRepGProp.SurfaceProperties_s(face, properties)
            area = properties.Mass()
            if not math.isfinite(area) or area < 0:
                raise ValueError("Face area is unavailable.")
            if area <= limit_mm ** 2:
                record("small-face", index, face, area)
        except (ValueError, RuntimeError, Standard_Failure):
            complete = False
    return {"limitMm": limit_mm, "complete": complete, "total": total, "findings": findings}
