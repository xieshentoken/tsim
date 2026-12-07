"""Refit a misplaced shared STEP guide to the existing physical face boundaries."""

import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_step import subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer, indexed
from reconstruction_curves import (
    BoundaryError, NATIVE_ERRORS, Trim, curve_samples, deviation, edge_range,
    endpoint_deviation, lifted_curve,
)


def _measure_lift(edge, trims, limit):
    original, first, last = edge_range(edge)
    prior = BRep_Tool.Curve_s(edge, first, last)
    budget = BRep_Tool.Tolerance_s(edge)
    trials = []
    for trim in trims:
        try:
            guide = lifted_curve(trim, first, last, limit)
            if guide is None:
                continue
            adaptor = GeomAdaptor_Curve(guide, first, last)
            errors = tuple(deviation(adaptor, other.pcurve, other.adaptor) for other in trims)
            if max(errors) >= limit:
                continue
            anchors = endpoint_deviation(edge, guide, first, last)
        except NATIVE_ERRORS:
            continue
        samples = curve_samples((prior, guide), first, last, 129)
        motion = max(original.Value(t).Distance(guide.Value(t)) for t in samples)
        if motion <= budget:
            trials.append((max(errors), motion, guide, errors, anchors))
    if not trials:
        raise BoundaryError("The two original trim images do not certify one bounded shared guide.")
    _, motion, guide, errors, anchors = min(trials, key=lambda trial: trial[:2])
    return guide, (first, last), {
        "nativeTrimResidualsMm": errors,
        "designFitMm": limit,
        "maximumGuideDisplacementMm": motion,
        "originalAnchorResidualMm": anchors,
    }


def refit_retained_guides(source, relations, protected=()):
    """Change only native 3D representatives of matching, unmoved trim images.

    The caller must independently transfer and read the complete occurrence,
    verify each regenerated edge, and require the existing final CAD gates.
    """
    shape, _ = topology_copy(source)
    edge_ids = indexed(shape, TopAbs_EDGE)
    faces = indexed(shape, TopAbs_FACE)
    vertices = indexed(shape, TopAbs_VERTEX)
    observations = {row["edgeIndex"]: row for row in relations}
    incidence = {i: [] for i in observations}
    for face_index in range(1, faces.Extent() + 1):
        for edge in subshapes(faces.FindKey(face_index), TopAbs_EDGE):
            edge_index = edge_ids.FindIndex(edge)
            if edge_index in incidence:
                incidence[edge_index].append(face_index)

    protected = set(protected)
    occupied_faces = set(protected)
    occupied_anchors = {vertices.FindIndex(vertex) for i in protected
                        for vertex in subshapes(faces.FindKey(i), TopAbs_VERTEX)}
    builder = BRep_Builder()
    accepted, rejected = [], []
    for edge_index, row in observations.items():
        incident = incidence[edge_index]
        if (len(incident) != 2 or occupied_faces.intersection(incident)
                or set(incident) != set(row["incidentFaceIndices"])):
            continue
        reader_budget = row["receiverToleranceMm"]
        residual = row["maxReceiverResidualMm"]
        if not 0. < reader_budget < residual < math.inf:
            continue
        edge = TopoDS.Edge(edge_ids.FindKey(edge_index).Oriented(TopAbs_FORWARD))
        budget = BRep_Tool.Tolerance_s(edge)
        if (BRep_Tool.Degenerated_s(edge) or not BRep_Tool.SameRange_s(edge)
                or not BRep_Tool.SameParameter_s(edge) or budget != row["stagedToleranceMm"]):
            continue
        endpoints = (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))
        anchors = {vertices.FindIndex(vertex) for vertex in endpoints}
        if len(anchors) != 2 or anchors.intersection(occupied_anchors | {0}):
            continue
        try:
            trims = [Trim.from_face(i, edge, TopoDS.Face(faces.FindKey(i))) for i in incident]
            if any(BRep_Tool.IsClosed_s(edge, trim.face) for trim in trims):
                continue
            target = min(7e-8, .75 * reader_budget, budget)
            guide, limits, proof = _measure_lift(edge, trims, target)
        except NATIVE_ERRORS as error:
            rejected.append({"edgeIndex": edge_index, "reason": str(error) or type(error).__name__})
            continue
        parameters = tuple(BRep_Tool.Parameter_s(vertex, edge) for vertex in endpoints)
        tolerances = tuple(BRep_Tool.Tolerance_s(vertex) for vertex in endpoints)
        builder.UpdateEdge(edge, guide, TopLoc_Location(), 0.)
        builder.Range(edge, *limits, True)
        if (BRep_Tool.Tolerance_s(edge) != budget
                or tuple(BRep_Tool.Parameter_s(vertex, edge) for vertex in endpoints) != parameters
                or tuple(BRep_Tool.Tolerance_s(vertex) for vertex in endpoints) != tolerances):
            raise BoundaryError("Refitting the guide changed an original entity or anchor limit.")
        accepted.append({
            "edgeIndex": edge_index, "incidentFaceIndices": incident,
            "sourceEdgeToleranceMm": budget, "sourceObservedStockResidualMm": residual,
            "originalTrimAndSupportGeometryRetained": True, **proof,
        })
        occupied_faces.update(incident)
        occupied_anchors.update(anchors)

    if not accepted or not all(analyzer(shape, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("No retained physical guide refit preserved the complete native solid.")
    return shape, {
        "method": "stock-guide-from-retained-trim-images",
        "faceIndexMap": {i: i for i in range(1, faces.Extent() + 1)},
        "edgeIndexMap": {i: i for i in range(1, edge_ids.Extent() + 1)},
        "vertexIndexMap": {i: i for i in range(1, vertices.Extent() + 1)},
        "affectedFaceIndicesBefore": sorted({i for row in accepted for i in row["incidentFaceIndices"]}),
        "regeneratedEdgeIndices": [row["edgeIndex"] for row in accepted],
        "retainedGuideEvidence": accepted,
        "skipped": rejected,
    }
