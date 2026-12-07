"""Exercise native ownership direction and tolerance protection on exact solids."""

from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon, BRepBuilderAPI_NurbsConvert
from OCP.BRepFeat import BRepFeat_SplitShape
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakePrism
from OCP.BRepTools import BRepTools
from OCP.Geom2d import Geom2d_Line
from OCP.TopAbs import TopAbs_FACE, TopAbs_SHELL
from OCP.TopoDS import TopoDS, TopoDS_Solid
from OCP.gp import gp_Ax2d, gp_Dir2d, gp_Pnt, gp_Pnt2d, gp_Vec

from assembly_repair import LocalBooleans, tolerance_limit, valid
from assembly_step import inventory, metrics, read_step, subshapes
from cad_validity import indexed
from reconstruction_identity import verify_selected_exchange
from reconstruction_protection import (
    approved_overlap, require_unbroken_gaps, trim_overlap, validate, verify_occupancy, verify_trim,
)
from reconstruction_reference_gap import measure_reference_source, verify_reference_gap
from reconstruction_rays import DirectionalRays
from reconstruction_same_support import merge_coincident_support_faces
from reconstruction_stock import write_stock_donor
from reconstruction_window import trim_overlap_from_face


def box(start, end):
    return BRepPrimAPI_MakeBox(gp_Pnt(start, 0, 0), gp_Pnt(end, 1, 1)).Shape()


def rejected(action):
    try:
        action()
    except ValueError:
        return
    raise AssertionError("An unverified directional clearance was accepted.")


def reference_gap_check():
    left, right = box(0, 1), box(1.0001, 2)
    competing = TopoDS_Solid()
    builder = BRep_Builder()
    builder.MakeSolid(competing)
    builder.Add(competing, subshapes(right, TopAbs_SHELL)[0])
    builder.Add(competing, subshapes(box(.9999, 3), TopAbs_SHELL)[0])
    original = [left, competing]
    sample = {"pointMm": [1, .5, .5], "halfLengthMm": .01,
              "sourceCrossingsMm": {"other": 1, "authority": 1.0001, "conflict": .9999}}
    request = {"bodyIndices": [0, 1], "axis": "x", "authorityBodyIndex": 1, "authoritativeFaceIndex": 1,
               "conflictingFaceIndex": 7, "minSeparationMm": .0001, "maxSeparationMm": .0001, "rays": [sample]}
    assert validate({"referenceGaps": [request]}, 2, [1]) == {frozenset((0, 1))}
    rejected(lambda: require_unbroken_gaps(original, original, request))
    reference = measure_reference_source(original, request)
    assert reference.measurements["duplicateSourceRayCount"] == 1
    rejected(lambda: measure_reference_source(original, {**request, "authoritativeFaceIndex": 2}))
    rejected(lambda: measure_reference_source(original, {**request, "rays": [
        {**sample, "sourceCrossingsMm": {**sample["sourceCrossingsMm"], "conflict": .9998}}]}))
    rejected(lambda: verify_reference_gap(original, request, reference))
    rejected(lambda: verify_reference_gap([left, box(1.0002, 2)], request, reference))
    assert verify_reference_gap([left, right], request, reference)["maxCrossingDriftMm"] == 0
    with TemporaryDirectory() as directory:
        step = Path(directory) / "clearance.step"
        write_stock_donor(right, step)
        _, instances, _ = inventory(read_step(str(step)))
        assert len(instances) == 1 and all(valid(instances[0].shape))
        assert verify_reference_gap([left, instances[0].shape], request, reference)["maxCrossingDriftMm"] < 1e-9


def signed_junction_check():
    left = box(0, 1)
    polygon = BRepBuilderAPI_MakePolygon()
    for x, y in ((.9999, 0), (2, 0), (2, 1), (1.0001, 1)):
        polygon.Add(gp_Pnt(x, y, 0))
    polygon.Close()
    wedge = BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(polygon.Wire()).Face(), gp_Vec(0, 0, 1)).Shape()
    competing = TopoDS_Solid()
    builder = BRep_Builder()
    builder.MakeSolid(competing)
    for shape in (wedge, box(.9996, 3)):
        builder.Add(competing, subshapes(shape, TopAbs_SHELL)[0])
    baseline = [left, competing]
    row = {"bodyIndices": [0, 1], "axis": "x", "authorityBodyIndex": 1}
    conflict, authority = DirectionalRays(baseline, row, identify_faces=True).crossings([1, .75, .5], .01)[1]
    row.update(authoritativeFaceIndex=authority.face, conflictingFaceIndex=conflict.face,
               minSeparationMm=.00005, maxSeparationMm=.00005)

    def station(y):
        return {"pointMm": [1, y, .5], "halfLengthMm": .01,
                "sourceCrossingsMm": {"other": 1, "authority": 1 + .0002 * (y - .5), "conflict": .9996}}

    row.update(rays=[station(.75)], junction={"approach": station(.25), "zero": station(.5),
                                              "departure": station(.75), "nearZero": station(.500001)})
    assert validate({"referenceGaps": [row]}, 2, [1])
    proof = measure_reference_source(baseline, row)
    control = verify_reference_gap([left, wedge], row, proof)
    assert control["junctionSourceSeparationsMm"][0] < 0 < control["junctionAfterSeparationsMm"][2]
    assert abs(control["junctionAfterSeparationsMm"][1]) < 1e-12
    assert control["junctionNearZeroClassification"] == "unresolved"
    rejected(lambda: verify_reference_gap([left, wedge], row, proof, approach_cut=True))


def same_support_check():
    source = BRepBuilderAPI_NurbsConvert(BRepPrimAPI_MakeBox(2., 3., 4.).Shape()).Shape()
    face = TopoDS.Face(subshapes(source, TopAbs_FACE)[0])
    lower_u, upper_u, lower_v, upper_v = BRepTools.UVBounds_s(face)
    midpoint_u = (lower_u + upper_u) / 2
    guide = BRepBuilderAPI_MakeEdge(BRep_Tool.Surface_s(face).UIso(midpoint_u), lower_v, upper_v).Edge()
    builder = BRep_Builder()
    builder.UpdateEdge(guide, Geom2d_Line(gp_Ax2d(gp_Pnt2d(midpoint_u, 0.), gp_Dir2d(0., 1.))), face, 0.)
    builder.Range(guide, face, lower_v, upper_v)
    builder.SameRange(guide, True)
    builder.SameParameter(guide, True)
    split = BRepFeat_SplitShape(source)
    split.Add(guide, face)
    split.Build()
    partition = split.Shape()
    face_map = indexed(partition, TopAbs_FACE)
    pair = tuple(face_map.FindIndex(shape) for shape in split.Modified(face))
    assert split.IsDone() and len(pair) == 2 and all(valid(partition))
    rejected(lambda: merge_coincident_support_faces(partition, (pair[0], face_map.Size())))
    merged, details = merge_coincident_support_faces(partition, pair)
    assert details["sourceAreaMm2"] == [6., 6.] and details["mergedAreaMm2"] == 12.
    assert details["faceIndexMap"][pair[0]] == details["faceIndexMap"][pair[1]]
    assert details["originalVertexCount"] == 10 and details["nativeTolerancesPreserved"]
    with TemporaryDirectory() as directory:
        path = Path(directory) / "merged.step"
        write_stock_donor(merged, path)
        _, [after], _ = inventory(read_step(str(path)))
        assert all(valid(after.shape))
        count, _ = verify_selected_exchange(merged, after.shape, metrics(merged), metrics(after.shape), "same support")
        assert count == 30


def main():
    source = [box(0, 1), box(.9999, 2)]
    baseline = [(metrics(shape).fingerprint(), tolerance_limit(shape)) for shape in source]
    sample = {"pointMm": [.99995, .5, .5], "halfLengthMm": .01}
    for retain, trim in ((0, 1), (1, 0)):
        ownership = ["inside" if index == retain else "outside" for index in range(len(source))]
        window = {"bodyIndices": [retain, trim], "rayBodyIndices": [0, 1], "axis": "x", "rays": [sample],
                  "boundsMm": {"min": [.9, -.1, -.1], "max": [1.1, 1.1, 1.1]},
                  "minPenetrationMm": .0001, "maxPenetrationMm": .0001}
        point = {"bodyIndices": [0, 1], "pointMm": sample["pointMm"],
                 "states": ["inside", "inside"], "candidateStates": ownership}
        assert validate({"overlapWindows": [window], "occupancy": [point]}, 2, [0, 1]) == {frozenset((0, 1))}
        assert len(approved_overlap(source, window)) == 1
        assert verify_occupancy(source, source, [point]) == 1
        boolean = LocalBooleans()
        revision = source.copy()
        revision[trim], result = trim_overlap(revision, window, boolean)
        assert all(valid(revision[trim]))
        assert tolerance_limit(revision[trim]) == baseline[trim][1]
        assert verify_occupancy(source, revision, [point]) == 1
        assert verify_trim(source, revision, window, result, boolean)["afterAreaMm2"] == 1.
        assert baseline == [(metrics(shape).fingerprint(), tolerance_limit(shape)) for shape in source]

    partial = {"bodyIndices": [0, 1], "rayBodyIndices": [0, 1], "axis": "x", "rays": [sample],
               "boundsMm": {"min": [.9, .2, .2], "max": [1.1, .8, .8]},
               "minPenetrationMm": .0001, "maxPenetrationMm": .0001}
    boolean = LocalBooleans()
    clipped, details = trim_overlap_from_face(source, partial, boolean)
    assert details["outsideWindowProof"]["matchedExternalFaces"] == 5
    assert details["outsideWindowProof"]["newLocalFaces"] == 5
    revised = verify_trim(source, [source[0], clipped], partial, details, boolean)
    assert abs(revised["afterAreaMm2"] - .36) < 1e-12

    separated = [source[0], box(1.0001, 2)]
    gap = {"bodyIndices": [0, 1], "axis": "x", "rays": [sample],
           "minSeparationMm": .0001, "maxSeparationMm": .0001}
    assert require_unbroken_gaps(separated, separated, gap)["sampleCount"] == 1
    rejected(lambda: require_unbroken_gaps(separated, [source[0], box(1, 2)], gap))
    reference_gap_check()
    signed_junction_check()
    same_support_check()

    print("Native signed ownership, traced tolerances, and ordinary and face-referenced clearances passed.")


if __name__ == "__main__":
    main()
