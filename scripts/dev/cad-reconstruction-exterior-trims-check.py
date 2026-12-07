"""Real cylinder fixture for one-sided exterior trim and independent STEP acceptance."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS
from OCP.collections import HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt2d

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/engine/cad"))
from assembly_repair import valid
from assembly_step import inventory, read_step, subshapes
from reconstruction_curves import BoundaryError, interpolate, interval_samples
from reconstruction_exterior_trims import exterior_trim_binding, reconstruct_exterior_guide_trims, verify_exterior_guide_readback
from reconstruction_stock import write_stock_donor


def alter_one_side(edge, face, offset):
    chart = BRepAdaptor_Curve2d(edge, face)
    stations = interval_samples(chart.FirstParameter(), chart.LastParameter(), 9)
    points = []
    for i, t in enumerate(stations):
        uv = chart.Value(t)
        points.append(gp_Pnt2d(uv.X(), uv.Y() + offset * ((i / 8) * (1 - i / 8))))
    pcurve = interpolate(stations, points, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
    builder = BRep_Builder()
    builder.UpdateEdge(edge, pcurve, face, 0.)
    builder.Range(edge, face, stations[0], stations[-1])


def fixture():
    solid = BRepPrimAPI_MakeCylinder(2.4, 5).Solid()
    faces = [TopoDS.Face(item) for item in subshapes(solid, TopAbs_FACE)]
    fi, = [i for i, face in enumerate(faces, 1) if BRepAdaptor_Surface(face, False).GetType() == GeomAbs_Cylinder]
    face = faces[fi - 1]
    edges = [TopoDS.Edge(item.Oriented(TopAbs_FORWARD)) for item in subshapes(solid, TopAbs_EDGE)]
    for ei, edge in enumerate(edges, 1):
        incidence = [i for i, f in enumerate(faces, 1) if any(part.IsSame(edge) for part in subshapes(f, TopAbs_EDGE))]
        if len(incidence) == 2 and fi in incidence and not BRep_Tool.IsClosed_s(edge, face):
            alter_one_side(edge, face, -4e-4)
            other, = set(incidence) - {fi}
            return solid, ei, fi, other, edges, faces
    raise AssertionError("Expected a cylinder cap ring with two independently editable coedges")


def require_rejection(operation, fragment):
    try:
        operation()
    except BoundaryError as error:
        assert fragment in str(error), str(error)
    else:
        raise AssertionError("Expected a rejected out-of-scope edit")


source, ei, fi, other, edges, faces = fixture()
print("Native fixture state", valid(source))
assert not valid(source)[1]
row = exterior_trim_binding(source, ei, fi)
candidate, receipt = reconstruct_exterior_guide_trims(source, [row])
assert receipt["nativeExact"] and receipt["nativeStandard"]
original, = receipt["rows"]
assert original["sourceResidualMm"] > 1e-6
assert original["nativeResidualMm"] < 1e-9 and original["oppositeResidualMm"] < 1e-9
assert original["materialSides"]["acceptedSamples"] >= 13

with TemporaryDirectory(prefix="cad-exterior-trim-check-") as directory:
    folder = Path(directory)
    write_stock_donor(source, folder / "original.step")
    write_stock_donor(candidate, folder / "reconstructed.step")
    original_stock, = inventory(read_step(str(folder / "original.step")))[1]
    reconstructed_stock, = inventory(read_step(str(folder / "reconstructed.step")))[1]
    baseline = verify_exterior_guide_readback(source, source, original_stock.shape, [row])
    print("No-edit stock input", baseline["rows"][0]["readbackResidualMm"], "mm.")
    stock = verify_exterior_guide_readback(source, candidate, reconstructed_stock.shape, [row])
    assert stock["transportPassed"], stock
    assert stock["rows"][0]["readbackResidualMm"] < 1e-9

require_rejection(lambda: reconstruct_exterior_guide_trims(source, [{**row, "sourceCurveSha256": "0" * 64}]), "frozen native source")
wrong_side = exterior_trim_binding(source, ei, other)
require_rejection(lambda: reconstruct_exterior_guide_trims(source, [wrong_side]), "no exact measured defect")
require_rejection(lambda: reconstruct_exterior_guide_trims(source, [row, wrong_side]), "one bound target side")
alter_one_side(edges[ei - 1], faces[other - 1], -4e-4)
wrong_both = exterior_trim_binding(source, ei, fi)
require_rejection(lambda: reconstruct_exterior_guide_trims(source, [wrong_both]), "opposite original coedge")
print("PASS single-sided original cylinder trim native and normal STEP, with immutable guides, opposite coedges, and vertices. Four negative gates passed.")
