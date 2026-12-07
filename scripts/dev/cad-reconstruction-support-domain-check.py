"""Check interior-preserving finite support continuation and default STEP exchange."""
import runpy
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepTools import BRepTools
from OCP.Geom import Geom_BSplineSurface, Geom_RectangularTrimmedSurface
from OCP.GeomConvert import GeomConvert
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_ManifoldSolidBrep, STEPControl_Writer
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double, Array1_int, Array2_double, Array2_gp_Pnt
from OCP.gp import gp_Pnt

from assembly_step import inventory, metrics, read_step, subshapes
from cad_validity import analyzer, curve_deviation
from reconstruction_curves import BoundaryError, Trim
from reconstruction_identity import verify_selected_exchange
from reconstruction_support_domain import continue_finite_support, continue_support_boundary, has_finite_support_witness


def rational_support_check():
    poles, weights = Array2_gp_Pnt(1, 3, 1, 3), Array2_double(1, 3, 1, 3)
    knots, multiples = Array1_double(1, 2), Array1_int(1, 2)
    for i in range(1, 4):
        for j in range(1, 4):
            poles.SetValue(i, j, gp_Pnt(i, j, .15 * i * j))
            weights.SetValue(i, j, 1. + .1 * i + .07 * j * j)
    for i in (1, 2):
        knots.SetValue(i, float(i - 1))
        multiples.SetValue(i, 3)
    original = Geom_BSplineSurface(poles, weights, knots, knots, multiples, multiples, 2, 2)
    assert original.IsURational() and original.IsVRational()
    result, proof = continue_finite_support(original, [-.01, 1., 0., 1.02])
    assert result.Bounds() == (-.01, 1., 0., 1.02)
    assert original.Bounds() == (0., 1., 0., 1.)
    assert proof["interiorDriftMm"] < 1e-11, proof
    assert proof["continuedPolynomialDriftMm"] < 1e-11, proof
    assert proof["derivativeDriftAtJoinMm"] < 1e-10, proof


def source_control(folder):
    shared = runpy.run_path(str(Path(__file__).with_name("cad-reconstruction-transverse-check.py")))
    source = folder / "source.step"
    shared["generate_source"](source)
    _, occurrences, _ = inventory(read_step(str(source)))
    solid = next(item.shape for item in occurrences if item.path[-1].endswith("Off-support edge"))
    faces = [TopoDS.Face(f) for f in subshapes(solid, TopAbs_FACE)]
    edges = [TopoDS.Edge(e.Oriented(TopAbs_FORWARD)) for e in subshapes(solid, TopAbs_EDGE)]
    for i, edge in enumerate(edges, 1):
        for j, face in enumerate(faces, 1):
            related = any(part.IsSame(edge) for part in subshapes(face, TopAbs_EDGE))
            witness = curve_deviation(edge, face) if related else None
            if witness and witness["maxDeviationMm"] > BRep_Tool.Tolerance_s(edge):
                return solid, i, j, edge, face
    raise AssertionError("Expected a genuine shared 3D edge outside both support tolerances.")


def finite_solid_check(folder):
    solid, index, protected, target, face = source_control(folder)

    def joint_trims():
        return [Trim.from_face(i, target, TopoDS.Face(incident)) for i, incident in enumerate(subshapes(solid, TopAbs_FACE), 1)
                if any(edge.IsSame(target) for edge in subshapes(incident, TopAbs_EDGE))]

    assert not has_finite_support_witness(target, joint_trims())
    location = TopLoc_Location()
    plane = BRep_Tool.Surface_s(face, location)
    first, last = BRep_Tool.Range_s(target, face)
    trim = BRep_Tool.CurveOnSurface_s(target, face, first, last)
    uv_a, uv_b = trim.Value(first).Coord(), trim.Value(last).Coord()
    axis = next(i for i in (0, 1) if abs(uv_a[i] - uv_b[i]) < 1e-12)
    rect = list(BRepTools.UVBounds_s(face))
    side = axis * 2 + int(abs(rect[axis * 2 + 1] - uv_a[axis]) < abs(rect[axis * 2] - uv_a[axis]))
    rect[side] += 5e-7 if side % 2 == 0 else -5e-7
    clipped = GeomConvert.SurfaceToBSplineSurface_s(Geom_RectangularTrimmedSurface(plane, *rect))
    rails = []
    for e in subshapes(face, TopAbs_EDGE):
        edge = TopoDS.Edge(e.Oriented(TopAbs_FORWARD))
        a, b = BRep_Tool.Range_s(edge, face)
        rails.append((edge, BRep_Tool.CurveOnSurface_s(edge, face, a, b), a, b))
    builder = BRep_Builder()
    builder.UpdateFace(face, clipped, location, 0.)
    for edge, curve, a, b in rails:
        builder.UpdateEdge(edge, curve, face, 0.)
        builder.Range(edge, face, a, b)
    assert not analyzer(solid, True).IsValid()
    assert has_finite_support_witness(target, joint_trims())
    try:
        continue_support_boundary(solid, index, [protected])
    except BoundaryError as error:
        assert "protected" in str(error)
    else:
        raise AssertionError("A protected support must exclude its shared edge from continuation.")
    repaired, receipt = continue_support_boundary(solid, index)
    assert not analyzer(solid, True).IsValid(), "Repair must use a private native copy."
    assert len(receipt["faces"]) == 1 and receipt["faces"][0]["interiorDriftMm"] < 1e-10
    anchors = lambda body: sorted([(BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord(), BRep_Tool.Tolerance_s(TopoDS.Vertex(v)))
                                     for v in subshapes(body, TopAbs_VERTEX)])
    assert anchors(solid) == anchors(repaired)
    assert analyzer(repaired, False).IsValid() and analyzer(repaired, True).IsValid()
    path = folder / "continued.step"
    writer = STEPControl_Writer()
    assert writer.Transfer(repaired, STEPControl_ManifoldSolidBrep) == IFSelect_RetDone
    assert writer.Write(str(path)) == IFSelect_RetDone
    _, result, _ = inventory(read_step(str(path)))
    assert len(result) == 1
    returned = result[0].shape
    assert analyzer(returned, False).IsValid() and analyzer(returned, True).IsValid()
    verify_selected_exchange(repaired, returned, metrics(repaired), metrics(returned), "support extension fixture")


if __name__ == "__main__":
    rational_support_check()
    with TemporaryDirectory(prefix="thermal-finite-support-") as work:
        finite_solid_check(Path(work))
    print("PASS rational terminal derivatives, exact retained support, protected face exclusion and default STEP readback")
