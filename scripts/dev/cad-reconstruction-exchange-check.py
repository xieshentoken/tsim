"""Check geometry-preserving trim repair and stock STEP split-lineage verification."""
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Geom import Geom_BezierCurve
from OCP.GeomConvert import GeomConvert
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_ManifoldSolidBrep, STEPControl_Writer
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_gp_Pnt

from assembly_step import inventory, read_step, subshapes
from cad_validity import analyzer
from reconstruction_curves import BoundaryError
from reconstruction_exchange import ExchangeSplitTarget, split_exchange_edges, verify_exchange_splits


def fixture():
    shape = BRepPrimAPI_MakeBox(1., 1., 1.).Shape()
    edge = TopoDS.Edge(subshapes(shape, TopAbs_EDGE)[0].Oriented(TopAbs_FORWARD))
    builder = BRep_Builder()
    first, last = BRep_Tool.Range_s(edge)
    indices = []
    for index, item in enumerate(subshapes(shape, TopAbs_FACE), 1):
        face = TopoDS.Face(item)
        if any(part.IsSame(edge) for part in subshapes(face, TopAbs_EDGE)):
            trim = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
            builder.UpdateEdge(edge, trim, face, 0.)
            builder.Range(edge, face, first, last)
            indices.append(index)
    adaptor = BRepAdaptor_Curve(edge)
    poles = Array1_gp_Pnt(1, 4)
    for i, fraction in enumerate([0., .1, .7, 1.], 1):
        poles.SetValue(i, adaptor.Value(first + (last - first) * fraction))
    curve = GeomConvert.CurveToBSplineCurve_s(Geom_BezierCurve(poles))
    builder.UpdateEdge(edge, curve, 0.)
    target = ExchangeSplitTarget(1, tuple(indices), .85 * BRep_Tool.Tolerance_s(edge))
    return shape, target


def stock_readback(shape):
    with TemporaryDirectory(prefix="thermal-exchange-control-") as folder:
        path = str(Path(folder) / "stage.step")
        writer = STEPControl_Writer()
        assert writer.Transfer(shape, STEPControl_ManifoldSolidBrep) == IFSelect_RetDone
        assert writer.Write(path) == IFSelect_RetDone
        _, occurrences, _ = inventory(read_step(path))
        assert len(occurrences) == 1
        return occurrences[0].shape


def check():
    source, target = fixture()
    assert not analyzer(source, True).IsValid()
    try:
        split_exchange_edges(source, [target], target.incident_face_indices[:1])
    except BoundaryError as error:
        assert "protected" in str(error)
    else:
        raise AssertionError("A monitored face must exclude its common edge from subdivision.")
    replacement, proofs = split_exchange_edges(source, [target])
    assert not analyzer(source, True).IsValid()
    row, = proofs
    segment, = row["segments"]
    assert segment["pointwiseTraceDriftMm"] < 1e-12
    assert segment["maxDeviationMm"] < target.max_residual_mm
    assert segment["edgeToleranceMm"] <= row["sourceEdgeToleranceMm"]
    verified = verify_exchange_splits(replacement, stock_readback(replacement), proofs)
    assert verified["sharedSegments"] == 1 and verified["addedVertices"] == 0
    assert verified["maxDeviationMm"] < target.max_residual_mm
    try:
        verify_exchange_splits(replacement, source, proofs)
    except BoundaryError as error:
        assert "whole-solid validity" in str(error)
    else:
        raise AssertionError("A private relation proof cannot waive exact STEP validity.")
    print("PASS anchored trim repair, protected face exclusion and strict default STEP readback")


if __name__ == "__main__":
    check()
