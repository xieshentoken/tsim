"""Verify transverse continuation on an actual off-support STEP edge."""
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
import runpy
import sys

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_ManifoldSolidBrep, STEPControl_Writer
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_step import inventory, metrics, read_step, subshapes
from cad_validity import analyzer, curve_deviation
from reconstruction_curves import BoundaryError, Trim, edge_range
from reconstruction_identity import verify_selected_exchange
from reconstruction_transverse import transverse_boundary


def generate_source(path):
    argv = sys.argv
    try:
        sys.argv = [argv[0], str(path)]
        runpy.run_path(str(Path(__file__).with_name("reconstruction-step-fixture.py")), run_name="__main__")
    finally:
        sys.argv = argv


def check(folder):
    source = folder / "off-support.step"
    generate_source(source)
    _, occurrences, _ = inventory(read_step(str(source)))
    shape = next(item.shape for item in occurrences if item.path[-1].endswith("Off-support edge"))
    assert analyzer(shape, False).IsValid() and not analyzer(shape, True).IsValid()
    edges = [TopoDS.Edge(item.Oriented(TopAbs_FORWARD)) for item in subshapes(shape, TopAbs_EDGE)]
    faces = [TopoDS.Face(item) for item in subshapes(shape, TopAbs_FACE)]
    edge, trims = None, []
    for item in edges:
        candidates = [Trim.from_face(index, item, face) for index, face in enumerate(faces, 1)
                      if any(part.IsSame(item) for part in subshapes(face, TopAbs_EDGE))]
        if len(candidates) == 2 and all(curve_deviation(item, trim.face)["maxDeviationMm"] > BRep_Tool.Tolerance_s(item)
                                         for trim in candidates):
            edge, trims = item, candidates
            break
    assert edge is not None
    for inadmissible in (
        [replace(trims[0], protected=True), trims[1]],
        [trims[0], replace(trims[1], adaptor=trims[0].adaptor, pcurve=trims[0].pcurve)],
    ):
        try:
            transverse_boundary(edge, inadmissible)
        except BoundaryError:
            pass
        else:
            raise AssertionError("A protected or coincident support cannot enter the transverse fit.")

    def entity_state():
        return [BRep_Tool.Tolerance_s(TopoDS.Edge(e)) for e in subshapes(shape, TopAbs_EDGE)], [
            (BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord(), BRep_Tool.Tolerance_s(TopoDS.Vertex(v)))
            for v in subshapes(shape, TopAbs_VERTEX)
        ]

    before = entity_state()
    boundary, evidence = transverse_boundary(edge, trims)
    assert evidence["maxCurveOnSurfaceMm"] < 5e-8 and evidence["maxPointwiseDisplacementMm"] > 1e-7, evidence
    assert evidence["minTransverseAngleSine"] > .9 and evidence["conditionMax"] < 10., evidence
    builder = BRep_Builder()
    _, first, last = edge_range(edge)
    builder.UpdateEdge(edge, boundary.curve, TopLoc_Location(), 0.)
    builder.Range(edge, first, last, True)
    for trim, result in zip(trims, boundary.trims):
        builder.UpdateEdge(edge, result.curve, trim.face, 0.)
        builder.Range(edge, trim.face, first, last)
    assert entity_state() == before
    assert analyzer(shape, False).IsValid() and analyzer(shape, True).IsValid()
    target = folder / "reconstructed.step"
    writer = STEPControl_Writer()
    assert writer.Transfer(shape, STEPControl_ManifoldSolidBrep) == IFSelect_RetDone
    assert writer.Write(str(target)) == IFSelect_RetDone
    _, actual, _ = inventory(read_step(str(target)))
    assert len(actual) == 1
    returned = actual[0].shape
    assert analyzer(returned, False).IsValid() and analyzer(returned, True).IsValid()
    verify_selected_exchange(shape, returned, metrics(shape), metrics(returned), "transverse fixture")
    print("PASS synchronized transverse support intersection, unchanged anchors, exact default STEP and protected/tangent exclusion")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="thermal-transverse-") as work:
        check(Path(work))
