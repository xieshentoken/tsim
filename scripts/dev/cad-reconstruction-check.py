"""Exercise native common-edge and support reconstruction on damaged solids."""
import tempfile
from pathlib import Path

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.BRepTools import BRepTools
from OCP.Geom import Geom_BezierCurve, Geom_RectangularTrimmedSurface
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.GeomConvert import GeomConvert
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SOLID, TopAbs_WIRE
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.collections import Array1_double, Array1_gp_Pnt, Array1_gp_Pnt2d, Array1_int
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Vec

from assembly_step import inventory, read_step, subshapes, write_step
from cad_reconstruction import ReconstructionError, rebuild_selected
from cad_validity import analyzer
from reconstruction_curves import Trim
from reconstruction_isoparametric import synchronize_edge_supports
from reconstruction_spline import blended_lift


def read_back(shape):
    document = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    XCAFDoc_DocumentTool.SetLengthUnit_s(document, .001)
    XCAFDoc_DocumentTool.ShapeTool_s(document.Main()).AddShape(shape, False)
    with tempfile.TemporaryDirectory(prefix="thermal-reconstruction-check-") as folder:
        path = str(Path(folder) / "native-reconstruction.step")
        write_step(document, path)
        _, occurrences, _ = inventory(read_step(path))
    assert len(occurrences) == 1
    return occurrences[0].shape


def common_edge_fixture(offset=3e-7):
    body = BRepPrimAPI_MakeBox(1., 1., 1.).Shape()
    edge = TopoDS.Edge(subshapes(body, TopAbs_EDGE)[0].Oriented(TopAbs_FORWARD))
    # Record both native trims before modifying the 3D curve. OCCT normally
    # generates trims lazily on planes and a nonplanar edge has no such trim.
    faces = [TopoDS.Face(item) for item in subshapes(body, TopAbs_FACE)]
    incident = [face for face in faces if any(e.IsSame(edge) for e in subshapes(face, TopAbs_EDGE))]
    assert len(incident) == 2
    builder = BRep_Builder()
    first, last = BRep_Tool.Range_s(edge)
    for face in incident:
        pcurve = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        builder.UpdateEdge(edge, pcurve, face, 0.)
        builder.Range(edge, face, first, last)
    start = BRep_Tool.Pnt_s(TopExp.FirstVertex_s(edge))
    end = BRep_Tool.Pnt_s(TopExp.LastVertex_s(edge))
    middle = BRepAdaptor_Curve(edge).Value((first + last) / 2).Translated(gp_Vec(offset, offset, 0.))
    poles = Array1_gp_Pnt(1, 3)
    for i, point in enumerate((start, middle, end), 1):
        poles.SetValue(i, point)
    builder.UpdateEdge(edge, Geom_BezierCurve(poles), 0.)
    return body


def close_knot_fixture():
    body = BRepPrimAPI_MakeBox(1., 1., 1.).Shape()
    edge = TopoDS.Edge(subshapes(body, TopAbs_EDGE)[0].Oriented(TopAbs_FORWARD))
    faces = [TopoDS.Face(item) for item in subshapes(body, TopAbs_FACE)
             if any(member.IsSame(edge) for member in subshapes(item, TopAbs_EDGE))]
    first, last = BRep_Tool.Range_s(edge)
    builder = BRep_Builder()
    trims = []
    for i, face in enumerate(faces):
        original = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        by_parameter = (first, first + (last - first) * (.25 + i * 1e-13), last)
        poles, knots, multiplicities = Array1_gp_Pnt2d(1, 3), Array1_double(1, 3), Array1_int(1, 3)
        for j, parameter in enumerate(by_parameter, 1):
            poles.SetValue(j, original.Value(parameter))
            knots.SetValue(j, parameter)
            multiplicities.SetValue(j, 1 if j == 2 else 2)
        builder.UpdateEdge(edge, Geom2d_BSplineCurve(poles, knots, multiplicities, 1), face, 0.)
        builder.Range(edge, face, first, last)
        trims.append(Trim.from_face(i + 1, edge, face))
    curve = blended_lift(trims, first, last, BRep_Tool.Tolerance_s(edge))
    assert curve.NbKnots() == 3
    builder.UpdateEdge(edge, curve, 0.)
    builder.Range(edge, first, last, True)
    return body


def synchronization_fixture():
    body = common_edge_fixture(2e-7)
    edge = TopoDS.Edge(subshapes(body, TopAbs_EDGE)[0].Oriented(TopAbs_FORWARD))
    faces = [TopoDS.Face(item) for item in subshapes(body, TopAbs_FACE)
             if any(member.IsSame(edge) for member in subshapes(item, TopAbs_EDGE))]
    builder = BRep_Builder()
    first, last = BRep_Tool.Range_s(edge)
    guide = GeomConvert.CurveToBSplineCurve_s(BRep_Tool.Curve_s(edge, first, last))
    builder.UpdateEdge(edge, guide, 0.)
    builder.Range(edge, first, last, True)
    for face in faces:
        slots = []
        for item in subshapes(face, TopAbs_EDGE):
            relation = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
            a, b = BRep_Tool.Range_s(relation)
            slots.append((relation, BRep_Tool.CurveOnSurface_s(relation, face, a, b), a, b))
        bounded = Geom_RectangularTrimmedSurface(BRep_Tool.Surface_s(face), *BRepTools.UVBounds_s(face))
        surface = GeomConvert.SurfaceToBSplineSurface_s(bounded)
        builder.UpdateFace(face, surface, TopLoc_Location(), 0.)
        for relation, pcurve, a, b in slots:
            builder.UpdateEdge(relation, pcurve, face, 0.)
            builder.Range(relation, face, a, b)
    return body, edge, faces


def moved_plane_fixture():
    body = BRepPrimAPI_MakeBox(1., 1., 1.).Shape()
    face = TopoDS.Face(subshapes(body, TopAbs_FACE)[0])
    normal = BRepAdaptor_Surface(face).Plane().Axis().Direction()
    surface = BRep_Tool.Surface_s(face)
    moved = surface.Translated(gp_Vec(normal).Multiplied(3e-7))
    BRep_Builder().UpdateFace(face, moved, TopLoc_Location(), 0.)
    return body


def moved_face_with_hole():
    box = BRepPrimAPI_MakeBox(1., 1., 1.).Shape()
    cutter = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(.5, .5, -.25), gp_Dir(0, 0, 1)), .2, 1.5).Shape()
    cut = BRepAlgoAPI_Cut(box, cutter).Shape()
    body, = subshapes(cut, TopAbs_SOLID)
    faces = [TopoDS.Face(item) for item in subshapes(body, TopAbs_FACE)]
    index, face = next((i, face) for i, face in enumerate(faces, 1) if len(subshapes(face, TopAbs_WIRE)) == 2)
    normal = BRepAdaptor_Surface(face).Plane().Axis().Direction()
    moved = BRep_Tool.Surface_s(face).Translated(gp_Vec(normal).Multiplied(3e-7))
    BRep_Builder().UpdateFace(face, moved, TopLoc_Location(), 0.)
    return body, index, set(range(1, len(faces) + 1)) - {index}


def main():
    body = common_edge_fixture()
    assert not analyzer(body, True).IsValid()
    repaired, evidence = rebuild_selected({3: body}, fit_targets={3: {1: 8.5e-8}})
    report = evidence["bodies"][0]
    assert report["nativeTolerancesPreserved"] and report["sourceVerticesPreserved"]
    assert report["standard"] and report["exact"]
    assert report["exchangeFitTargetCount"] == 1 and not report["exchangeFitFailures"]
    assert report["reconstructedEdges"][0]["designFitMm"] == 8.5e-8
    assert report["reconstructedEdges"][0]["toleranceMm"] == 1e-7
    assert len(report["reconstructedEdges"]) == 1 and not report["reconstructedSupports"]
    assert report["reconstructedEdges"][0]["sampledDisplacementMm"] > 1e-7
    assert not analyzer(body, True).IsValid(), "The source must remain immutable."
    assert analyzer(read_back(repaired[3]), True).IsValid()

    body = moved_plane_fixture()
    assert not analyzer(body, True).IsValid()
    repaired, evidence = rebuild_selected({3: body}, protection={3: range(2, 7)})
    report = evidence["bodies"][0]
    assert report["nativeTolerancesPreserved"] and report["sourceVerticesPreserved"]
    assert report["standard"] and report["exact"]
    assert [item["faceIndex"] for item in report["reconstructedSupports"]] == [1]
    assert type(BRep_Tool.Surface_s(TopoDS.Face(subshapes(body, TopAbs_FACE)[0]))) is not type(
        BRep_Tool.Surface_s(TopoDS.Face(subshapes(repaired[3], TopAbs_FACE)[0])))
    assert analyzer(read_back(repaired[3]), True).IsValid()

    try:
        rebuild_selected({3: body}, protection={3: range(1, 7)})
    except ReconstructionError as error:
        assert error.geometry_details["cadReconstruction"]["bodies"][0]["unresolved"]
    else:
        raise AssertionError("A protected incompatible support must block the result.")
    body, index, locked = moved_face_with_hole()
    repaired, evidence = rebuild_selected({3: body}, protection={3: locked})
    assert [row["faceIndex"] for row in evidence["bodies"][0]["reconstructedSupports"]] == [index]
    repaired_face = subshapes(repaired[3], TopAbs_FACE)[index - 1]
    assert len(subshapes(repaired_face, TopAbs_WIRE)) == 2
    assert analyzer(read_back(repaired[3]), True).IsValid()

    body, edge, faces = synchronization_fixture()
    received, rows = synchronize_edge_supports(body, edge, faces, 8.5e-8)
    assert not analyzer(body, True).IsValid()
    assert len(rows) == 2 and all(0. < row["supportDisplacementBoundMm"] < 4e-7 for row in rows)
    assert analyzer(received, True).IsValid()
    assert analyzer(read_back(received), True).IsValid()

    exact_pair = read_back(close_knot_fixture())
    assert analyzer(exact_pair, True).IsValid()
    print("Native 3D edge, support surface, synchronized boundaries, near-coincident knots, exact STEP readback, and protection gates passed.")


if __name__ == "__main__":
    main()
