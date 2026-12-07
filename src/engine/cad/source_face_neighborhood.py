"""Find original trimmed faces and shared edges near a local Boolean alert."""

import math

from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.collections import IndexedDataMap_TopoDS_Shape_List_TopoDS_Shape_TopTools_ShapeMapHasher as EdgeFaceMap
from OCP.gp import gp_Pnt

from assembly_step import bounds
from cad_validity import indexed
from joined_spline_support import join_complete_supports, join_first_spans
from source_spline_rail import matching_spline_rail


_MAX_CHECKS = 48
_MAX_RESULTS = 8


def _box_distance(point, extent):
    return math.hypot(*(max(extent[i] - v, 0, v - extent[i + 3]) for i, v in enumerate(point)))


def _nearest(probe, point, entities, radius):
    candidates, incomplete = [], False
    for ordinal, shape, attributes in entities:
        try:
            lower = _box_distance(point, bounds(shape))
        except (ValueError, RuntimeError, Standard_Failure):
            incomplete = True
            continue
        if lower <= radius:
            candidates.append((lower, ordinal, shape, attributes))
    ranked = []
    incomplete |= len(candidates) > _MAX_CHECKS
    for _, ordinal, shape, attributes in sorted(candidates, key=lambda row: row[:2])[:_MAX_CHECKS]:
        try:
            query = BRepExtrema_DistShapeShape(probe, shape)
            if not query.IsDone() or query.NbSolution() < 1:
                incomplete = True
                continue
            distance = query.Value()
            witness = query.PointOnShape2(1).Coord()
            if not math.isfinite(distance) or distance < 0 or not all(map(math.isfinite, witness)):
                incomplete = True
                continue
        except (ValueError, RuntimeError, Standard_Failure):
            incomplete = True
            continue
        if distance <= radius:
            ranked.append({"index": ordinal, "distanceMm": distance, "pointMm": list(witness), **attributes})
    ranked.sort(key=lambda row: (row["distanceMm"], row["index"]))
    return ranked[:_MAX_RESULTS], incomplete or len(ranked) > _MAX_RESULTS


def measure_source_neighborhood(shapes, window):
    """Report source entities near the window centre without changing CAD or coverage."""
    point = [(a + b) / 2 for a, b in zip(window["min"], window["max"], strict=True)]
    radius = math.dist(point, window["max"])
    probe = BRepBuilderAPI_MakeVertex(gp_Pnt(*point)).Vertex()
    results = []
    for body_index, shape in shapes.items():
        faces = indexed(shape, TopAbs_FACE)
        face_rows, faces_incomplete = _nearest(probe, point, (
            (i, faces.FindKey(i), {}) for i in range(1, faces.Extent() + 1)
        ), radius)
        visible_faces = {row["index"] for row in face_rows}

        # Read adjacency from the original occurrence, not from the clipped
        # solid or its generated edges. A seam of one face isn't a two-face join.
        ancestors = EdgeFaceMap()
        TopExp.MapShapesAndAncestors_s(shape, TopAbs_EDGE, TopAbs_FACE, ancestors)
        edges = indexed(shape, TopAbs_EDGE)

        def shared_edges():
            for i in range(1, ancestors.Size() + 1):
                incident = sorted({faces.FindIndex(face) for face in ancestors.FindFromIndex(i)})
                if len(incident) != 2 or not visible_faces.issuperset(incident):
                    continue
                edge = ancestors.FindKey(i)
                ordinal = edges.FindIndex(edge)
                if ordinal > 0:
                    yield ordinal, edge, {"faceIndices": incident}

        edge_rows, edges_incomplete = _nearest(probe, point, shared_edges(), radius)
        for row in edge_rows:
            first, second = (TopoDS.Face(faces.FindKey(i)) for i in row["faceIndices"])
            edge = TopoDS.Edge(edges.FindKey(row["index"]))
            rail = matching_spline_rail(first, second, edge)
            if rail:
                row["matchingSplineRail"] = rail
                try:
                    joined = join_complete_supports(first, second, edge, rail)
                    scope = "complete-source-support"
                    if not joined:
                        joined = join_first_spans(first, second, edge, rail)
                        scope = "first-source-span"
                    if joined:
                        row["joinedSupportDeviationMm"] = joined[1]
                        row["joinedSupportScope"] = scope
                except (ValueError, RuntimeError, Standard_Failure):
                    edges_incomplete = True
        results.append({"bodyIndex": body_index, "faces": face_rows, "sharedEdges": edge_rows,
                        "partial": faces_incomplete or edges_incomplete})
    return {"centreMm": point, "searchRadiusMm": radius, "sources": results}
