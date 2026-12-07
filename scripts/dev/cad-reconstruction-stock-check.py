"""Exercise successful default STEP readback and recovery from a measured tolerance drop."""
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import (
    BRepBuilderAPI_Copy, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeVertex,
    BRepBuilderAPI_MakeWire,
)
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.GC import GC_MakeArcOfCircle
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopoDS import TopoDS, TopoDS_Compound
from OCP.gp import gp_Pnt

from assembly_step import inventory, read_step, subshapes
from cad_validity import analyzer, indexed
from reconstruction_curves import BoundaryError
from reconstruction_identity import identity, same_topology
from reconstruction_stock import qualify_postcut_stock, rebuild_selected_native, rebuild_selected_stock
from reconstruction_stock_inspection import edge_correspondence, inspect_stock, vertex_correspondence


def check_same_anchors_drift():
    a, b = (gp_Pnt(x, 0., 0.) for x in (0., 1.))
    ends = [BRepBuilderAPI_MakeVertex(point).Vertex() for point in (a, b)]

    def arc(sagitta):
        return GC_MakeArcOfCircle(a, gp_Pnt(.5, sagitta, 0.), b).Value()

    original = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(original)
    curved = []
    for direction in (1., -1.):
        tip = BRepBuilderAPI_MakeVertex(gp_Pnt(.5, direction, 0.)).Vertex()
        edge = BRepBuilderAPI_MakeEdge(arc(.1 * direction), *ends).Edge()
        side = BRepBuilderAPI_MakeEdge(ends[1], tip).Edge()
        close = BRepBuilderAPI_MakeEdge(tip, ends[0]).Edge()
        wire = BRepBuilderAPI_MakeWire(edge, side, close).Wire()
        builder.Add(original, BRepBuilderAPI_MakeFace(wire, True).Face())
        curved.append(edge)
    copy = BRepBuilderAPI_Copy(original, False, False)
    received = copy.Shape()
    shifted = TopoDS.Edge(copy.ModifiedShape(curved[0]))
    longer = arc(.15)
    builder.UpdateEdge(shifted, longer, 0.)
    builder.Range(shifted, longer.FirstParameter(), longer.LastParameter(), True)

    edges = [subshapes(body, TopAbs_EDGE) for body in (original, received)]
    vertex_indices = [indexed(body, TopAbs_VERTEX) for body in (original, received)]
    vertices = vertex_correspondence(*(subshapes(body, TopAbs_VERTEX) for body in (original, received)))
    try:
        edge_correspondence(*edges, *vertex_indices, vertices)
    except BoundaryError:
        pass
    else:
        raise AssertionError("Endpoints alone cannot distinguish a shifted trace from its neighboring arc.")
    mappings, changes = edge_correspondence(*edges, *vertex_indices, vertices,
                                            *(subshapes(body, TopAbs_FACE) for body in (original, received)))
    drift, = changes
    assert drift["edgeIndex"] == indexed(original, TopAbs_EDGE).FindIndex(curved[0])
    assert drift["receiverEdgeIndex"] == indexed(received, TopAbs_EDGE).FindIndex(shifted)
    assert len(mappings) == len(edges[0]) and drift["sampledExchangeDisplacementMm"] > .04


def check_postcut_failure(off_support_box, directory):
    source = off_support_box(0., spike_center=.012)
    edge = TopoDS.Edge(subshapes(source, TopAbs_EDGE)[0])
    BRep_Builder().UpdateEdge(edge, 1e-6)
    assert all(analyzer(source, exact).IsValid() for exact in (False, True))
    workspace = directory / "postcut-stock-rejection"
    workspace.mkdir()
    candidate, receipt = qualify_postcut_stock(source, 0, set(range(1, 7)), workspace)
    assert candidate is None and not receipt["accepted"]
    before, = receipt["passes"]
    assert before["standard"] and not before["exact"]
    assert before["measuredBoundaries"]
    assert receipt["finalReadback"]["standard"] and not receipt["finalReadback"]["exact"]
    assert not receipt["boundaryNeighborhoods"]["acceptedEdits"]
    assert {path.name for path in workspace.iterdir()} == {"postcut-initial.step"}
    assert BRep_Tool.Tolerance_s(edge) == 1e-6 and analyzer(source, True).IsValid()


def main():
    with TemporaryDirectory(prefix="thermal-stock-check-") as directory:
        file = Path(directory) / "three-products.step"
        fixture = Path(__file__).with_name("reconstruction-step-fixture.py")
        old_arguments = sys.argv
        try:
            sys.argv = [str(fixture), str(file)]
            namespace = runpy.run_path(str(fixture))
        finally:
            sys.argv = old_arguments
        _, occurrences, _ = inventory(read_step(str(file)))
        assert len(occurrences) == 3
        source = occurrences[0].shape
        assert not analyzer(source, True).IsValid()
        private, native = rebuild_selected_native({0: source})
        assert analyzer(private[0], True).IsValid()
        assert "stockExchange" not in native["bodies"][0]
        candidates, report = rebuild_selected_stock({0: source})
        body = report["bodies"][0]
        assert body["stockExchange"]["accepted"]
        assert [stage["pass"] for stage in body["stockExchange"]["passes"]] == ["initial"]
        assert same_topology(identity(source), identity(candidates[0]))
        assert not analyzer(source, True).IsValid()
        check_postcut_failure(namespace["off_support_box"], Path(directory))

    # The same fixture's localized spike passes in its synthetic native input
    # budget. The regular STEP importer samples a lower budget and exposes it.
    source = namespace["off_support_box"](0.)
    edge = TopoDS.Edge(subshapes(source, TopAbs_EDGE)[0])
    BRep_Builder().UpdateEdge(edge, 1e-6)
    assert analyzer(source, True).IsValid()
    candidates, report = rebuild_selected_stock({0: source})
    exchange = report["bodies"][0]["stockExchange"]
    before, after = exchange["passes"]
    measured, = before["measuredBoundaries"]
    assert not before["exact"] and before["standard"]
    assert measured["stagedToleranceMm"] == 1e-6
    assert measured["receiverToleranceMm"] == 1e-7
    assert 0 < measured["fitTargetMm"] < measured["receiverToleranceMm"]
    assert measured["category"] == "common-curve-or-support"
    assert after["exact"] and not any(after["regressions"].values()) and exchange["accepted"]
    assert analyzer(candidates[0], True).IsValid()
    assert same_topology(identity(source), identity(candidates[0]))
    assert BRep_Tool.Tolerance_s(edge) == 1e-6
    ideal = BRepPrimAPI_MakeBox(1., 1., 1.).Shape()
    BRep_Builder().UpdateEdge(TopoDS.Edge(subshapes(ideal, TopAbs_EDGE)[0]), 1e-6)
    drifted = inspect_stock(ideal, source, set())
    assert drifted.report["exact"] and not drifted.clear
    assert drifted.edge_map[1] == 1
    evidence, = drifted.report["displacedTraces"]
    assert evidence["edgeIndex"] == evidence["receiverEdgeIndex"] == 1
    assert evidence["sampledExchangeDisplacementMm"] >= 2e-7
    check_same_anchors_drift()
    print("Default STEP and receiver-guided reconstruction checks passed.")


if __name__ == "__main__":
    main()
