"""Measured shared edge on two non-planar supports, including native refusal cases."""
from dataclasses import replace
import hashlib
from pathlib import Path

from OCP.BRep import BRep_Tool
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS

from cad_validity import indexed
from owned_patch_native import read
from reconstruction_curves import Trim, deviation, edge_range
from reconstruction_spline_terminal import fit_spline_terminal_boundary

folder = Path(__file__).resolve().parents[2] / 'qa/measured-29-body/source-shell-partition-20261203'
fixture = folder / 'spline-terminal-face-pair.brep'
with fixture.open('rb') as stream:
    assert hashlib.file_digest(stream, 'sha256').hexdigest() == '620127af470d7c3102c4671e5a62469897275c9f37895e4d53fe69763b8e8221'
pair = read(fixture)
edges, faces = indexed(pair, TopAbs_EDGE), indexed(pair, TopAbs_FACE)
edge = TopoDS.Edge(edges.FindKey(4).Oriented(TopAbs_FORWARD))
trims = [Trim.from_face(i, edge, TopoDS.Face(faces.FindKey(i))) for i in (1, 2)]
original, first, last = edge_range(edge)
limit = BRep_Tool.Tolerance_s(edge)
result = fit_spline_terminal_boundary(edge, trims, limit)
assert result is not None
for t in (first, last):
    assert original.Value(t).Distance(result.curve.Value(t)) < 1e-12
for trim, corrected in zip(trims, result.trims, strict=True):
    new_trace = Geom2dAdaptor_Curve(corrected.curve, first, last) if corrected.curve else trim.pcurve
    assert deviation(GeomAdaptor_Curve(result.curve, first, last), new_trace, trim.adaptor) < limit
assert fit_spline_terminal_boundary(edge, [replace(trims[0], protected=True), trims[1]], limit) is None
assert fit_spline_terminal_boundary(edge, trims, 1e-12) is None
assert BRep_Tool.Tolerance_s(edge) == limit
print('PASS measured two-spline edge, full native coedges, original anchors, tolerance and protected-face refusal')
