"""Check the packaged reference-edit to natural-ribbon lineage handoff.

Run with the app's OCP runtime and the packaged src/engine/cad on PYTHONPATH.
"""

from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakePrism
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt, gp_Vec

from assembly_step import inventory, read_step, subshapes
from cad_validity import analyzer
from reconstruction_assembly import _natural_lineage
from reconstruction_natural_recipe import ribbon_lineage
from reconstruction_stock import write_stock_donor
from reconstruction_stock_references import apply_reference_edits


def read_stock(shape, path):
    write_stock_donor(shape, path)
    _, occurrences, _ = inventory(read_step(str(path)))
    occurrence, = occurrences
    return occurrence.shape


def prism():
    outline = BRepBuilderAPI_MakePolygon()
    for x, y in ((.9, 0), (2, 0), (2, 3), (1.2, 3), (1.03, 2), (.94, 1)):
        outline.Add(gp_Pnt(x, y, 0))
    outline.Close()
    section = BRepBuilderAPI_MakeFace(outline.Wire()).Face()
    return BRepPrimAPI_MakePrism(section, gp_Vec(0, 0, 1)).Shape()


def seam_fixture(shape, x, y):
    faces = [TopoDS.Face(face) for face in subshapes(shape, TopAbs_FACE)]
    for edge in subshapes(shape, TopAbs_EDGE):
        edge = TopoDS.Edge(edge.Oriented(TopAbs_FORWARD))
        vertices = (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))
        if sorted(BRep_Tool.Pnt_s(v).Coord() for v in vertices) == [(x, y, 0.), (x, y, 1.)]:
            break
    else:
        raise AssertionError("The extruded profile lacks the two source seam endpoints.")
    ids = [i for i, face in enumerate(faces, 1)
           if any(edge.IsSame(candidate) for candidate in subshapes(face, TopAbs_EDGE))]
    first, last = BRep_Tool.Range_s(edge)
    builder = BRep_Builder()
    # The synthetic input sets an existing finite corridor budget before either
    # operation. Each generated entity still has to meet the normal checks.
    builder.UpdateEdge(edge, 1e-4)
    for index in ids:
        face = faces[index - 1]
        trim = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        builder.UpdateEdge(edge, trim, face, 0.)
        builder.Range(edge, face, first, last)
    builder.SameParameter(edge, True)
    builder.SameRange(edge, True)
    conflict, authority = ids
    return {"axis": "x", "bodyIndices": [0, 1], "authorityBodyIndex": 1,
            "conflictingFaceIndex": conflict, "authoritativeFaceIndex": authority,
            "rays": [{"pointMm": [x, y, z], "halfLengthMm": .003, "sourceCrossingsMm": {"authority": x}}
                     for z in (.25, .55)]}


def reject(action, reason):
    try:
        action()
    except ValueError as error:
        assert reason in str(error), error
    else:
        raise AssertionError(f"Expected a lineage rejection containing {reason!r}.")


def check(directory):
    source = read_stock(prism(), directory / "source.step")
    rows = [seam_fixture(source, x, y) for x, y in ((1.03, 2.), (.94, 1.))]
    pairs = [[r["conflictingFaceIndex"], r["authoritativeFaceIndex"]] for r in rows]
    left, shared, right = sorted(set(pairs[0] + pairs[1]))
    assert pairs == [[left, shared], [shared, right]]
    edited, report, _, _ = apply_reference_edits(source, {}, source, set(), set(),
                                                 [(row, ()) for row in rows], (), set())
    numeric = report["referenceFaceIndexMap"]
    generated = report["referenceGeneratedFaceLineage"]
    patches = {tuple(parents): face for face, parents in generated.items()}
    assert set(patches) == {tuple(pair) for pair in pairs}
    assert report["referenceStrips"][1]["sourceFaceIndices"] != tuple(pairs[1])
    assert next(iter(set(numeric.values()) & generated.keys()), None) is None

    retained = BRepPrimAPI_MakeBox(gp_Pnt(-2, 0, 0), 1, 3, 1).Shape()
    originals = [retained, source]
    stage = [retained, edited]
    guides = [[left], [left, shared], [shared], [shared, right], [right]]
    request = {"bodyIndices": [0, 1], "retainedFaceIndices": [1, 2, 3], "trimmedFaceIndices": [left, shared, right],
               "atlas": {"carrierFaceIndex": 1, "sideFaceIndex": 2, "cylinderFaceIndex": 3,
                         "trimSideFaceIndex": left, "guides": [{"sourceFaceIndices": group} for group in guides]}}

    def resolve(body_report):
        return ribbon_lineage(request, *_natural_lineage(originals, stage, stage, {0: {}, 1: body_report}, request))

    _, resolution = resolve(report)
    assert resolution["guides"] == [numeric[left], patches[(left, shared)], numeric[shared],
                                     patches[(shared, right)], numeric[right]]
    assert len(set(resolution["guides"])) == 5

    missing = {key: value for key, value in report.items() if key != "referenceGeneratedFaceLineage"}
    reject(lambda: resolve(missing), "no generated face ancestry")
    mismatch = {**report, "referenceGeneratedFaceLineage": {patches[(shared, right)]: [shared, right]}}
    reject(lambda: resolve(mismatch), f"no generated face for approved source parents {[left, shared]}")
    ambiguous = {**report, "referenceGeneratedFaceLineage": dict.fromkeys(generated, [left, shared])}
    reject(lambda: resolve(ambiguous), "ambiguous generated faces")

    received = read_stock(edited, directory / "reconstructed.step")
    assert len(subshapes(received, TopAbs_FACE)) == len(subshapes(source, TopAbs_FACE)) + 2
    assert all(analyzer(received, exact).IsValid() for exact in (False, True))
    print(f"Packaged lineage resolves five guides {resolution['guides']} from source {guides}.")
    print("Missing, mismatched and ambiguous ancestry rejected. Both reference patches reopened in exact STEP.")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="thermal-ribbon-lineage-") as directory:
        check(Path(directory))
