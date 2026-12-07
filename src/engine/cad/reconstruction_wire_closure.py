"""Recover source UV endpoints when a reconstructed wire is closed in 3-D only."""
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepCheck import BRepCheck_Wire, BRepCheck_NoError, BRepCheck_NotClosed
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_TrimmedCurve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.Geom2dConvert import Geom2dConvert
from OCP.TopAbs import TopAbs_FORWARD, TopAbs_WIRE
from OCP.TopoDS import TopoDS

from assembly_step import subshapes
from cad_validity import analyzer
from reconstruction_curves import Trim, deviation, edge_range


def restore_wire_endpoints(source_face, face, edge_ids, original_edges, edges, fit_targets):
    """Try only an unchanged support. The caller verifies support identity and protection."""
    if not analyzer(source_face, False).IsValid():
        return []
    wires = [BRepCheck_Wire(TopoDS.Wire(wire)) for wire in subshapes(face, TopAbs_WIRE)]
    if not any(wire.Closed() == BRepCheck_NoError and wire.Closed2d(face) == BRepCheck_NotClosed
               for wire in wires):
        return []
    staged = []
    for index in dict.fromkeys(edge_ids):
        old = TopoDS.Edge(original_edges[index - 1].Oriented(TopAbs_FORWARD))
        edge = TopoDS.Edge(edges[index - 1].Oriented(TopAbs_FORWARD))
        if BRep_Tool.IsClosed_s(edge, face) or BRep_Tool.Degenerated_s(edge):
            continue
        if not BRep_Tool.SameParameter_s(edge) or not BRep_Tool.SameRange_s(edge):
            return []
        adaptor, first, last = edge_range(edge)
        if any(BRep_Tool.Range_s(e, f) != (first, last) for e,f in ((old,source_face),(edge,face))):
            return []
        original = BRep_Tool.CurveOnSurface_s(old, source_face, first, last)
        current = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        if original is None or current is None:
            return []
        limits = (first, last)
        endpoints = [original.Value(t) for t in limits]
        if all(endpoint.Distance(current.Value(t)) <= 1e-12 for endpoint, t in zip(endpoints, limits)):
            continue
        proposed = (current.Copy() if isinstance(current, Geom2d_BSplineCurve) else
                    Geom2dConvert.CurveToBSplineCurve_s(Geom2d_TrimmedCurve(current, first, last)))
        if not proposed.FirstParameter() <= first < last <= proposed.LastParameter():
            return []
        if (proposed.FirstParameter(), proposed.LastParameter()) != limits:
            proposed.Segment(first, last)
        if any(proposed.Multiplicity(i) != proposed.Degree() + 1 for i in (1, proposed.NbKnots())):
            return []
        proposed.SetPole(1, endpoints[0])
        proposed.SetPole(proposed.NbPoles(), endpoints[1])
        trim = Trim.from_face(0, edge, face)
        residual = deviation(adaptor, Geom2dAdaptor_Curve(proposed, first, last), trim.adaptor)
        if not residual < fit_targets.get(index, BRep_Tool.Tolerance_s(edge)):
            return []
        staged.append((index, edge, first, last, current, proposed, residual))
    if not staged:
        return []
    builder = BRep_Builder()
    applied = []
    valid = False
    try:
        for entry in staged:
            _, edge, first, last, _, proposed, _ = entry
            applied.append(entry)
            builder.UpdateEdge(edge, proposed, face, 0.)
            builder.Range(edge, face, first, last)
        valid = analyzer(face, True).IsValid() and analyzer(face, False).IsValid()
    finally:
        if not valid:
            for _, edge, first, last, previous, _, _ in applied:
                builder.UpdateEdge(edge, previous, face, 0.)
                builder.Range(edge, face, first, last)
    return ([{'edgeIndex': index, 'method': 'original-uv-wire-endpoint', 'maxDeviationMm': residual}
             for index, _, _, _, _, _, residual in staged] if valid else [])
