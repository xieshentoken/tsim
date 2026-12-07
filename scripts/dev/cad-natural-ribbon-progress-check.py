"""Exercise the normal signed-ribbon verification functions with physical CAD."""
from contextlib import redirect_stdout
from io import StringIO
import json

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Precision import Precision
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID
from OCP.gp import gp_Pnt

from assembly_step import subshapes
from reconstruction_natural_fallback import verify_reconstructed_signed_rays
from reconstruction_natural_progress import directional_progress
from reconstruction_natural_rays import measure_source_chart
from reconstruction_natural_ribbon import certify_ribbon_footprint
from reconstruction_rays import DirectionalRays


def box(point, lengths):
    return BRepPrimAPI_MakeBox(gp_Pnt(*point), *lengths).Shape()


def events(buffer):
    return [json.loads(line.split(" ", 1)[1]) for line in buffer.getvalue().splitlines()
            if line.startswith("THERMAL_GEOMETRY_PROGRESS ")]


def check_hard_stages():
    frozen = box((1., 0., 0.), (1., 1., 1.))
    removed = box((1., .25, .25), (.2, .5, .5))
    owner = box((0., .25, .25), (1.2, .5, .5))
    updated, = subshapes(BRepAlgoAPI_Cut(frozen, removed).Shape(), TopAbs_SOLID)
    old, *patches = subshapes(removed, TopAbs_FACE)
    patches = tuple(f.Reversed() for f in patches)
    shape_pair = [owner, frozen]
    chart = {"axis": "x", "rayBodyIndices": [0, 1], "rays": []}
    reader = DirectionalRays(shape_pair, chart, identify_faces=True)
    for y, z in ((.4, .35), (.5, .4), (.55, .5), (.6, .6)):
        point = [1.1, y, z]
        measured = reader.crossings(point, .3)
        chart["rays"].append({"pointMm": point, "halfLengthMm": .3, "sign": "overlap",
                              "sourceCrossingsMm": [1.2, 1.],
                              "sourceFaceIndices": [[event.face for event in group] for group in measured]})
    charts = [{**chart, "rays": chart["rays"][:2]}, {**chart, "rays": chart["rays"][2:]}]
    request = {
        "bodyIndices": [0, 1], "charts": charts,
        "retainedFaceIndices": chart["rays"][0]["sourceFaceIndices"][0],
        "trimmedFaceIndices": chart["rays"][0]["sourceFaceIndices"][1],
    }
    sources = [measure_source_chart(shape_pair, request, part) for part in charts]
    stream = StringIO()
    with redirect_stdout(stream):
        _, volume, ray_proof, anchors = certify_ribbon_footprint(
            (old,), patches, frozen, frozen, updated, request, Precision.Confusion_s())
        candidate = verify_reconstructed_signed_rays([owner, updated], request, sources)
    assert abs(volume - .05) < 1e-10
    assert anchors["preservedFrozenAnchors"] == 8 and ray_proof["sampleCount"] == 4
    assert sum(item["candidate"]["overlap"]["count"] for item in candidate) == 4
    recorded = events(stream)
    assert [step["elapsedMs"] for step in recorded] == sorted(step["elapsedMs"] for step in recorded)
    steps = [step["details"] for step in recorded]
    assert [(s["method"], s.get("status", s.get("completedRays"))) for s in steps] == [
        ("duplicate-shell", "running"), ("duplicate-shell", "complete"),
        ("verify-duplicate-rays", 0), ("verify-duplicate-rays", 4),
        ("anchor-custody", "running"), ("anchor-custody", "complete"),
        ("verify-reconstructed-signed-rays", 0), ("verify-reconstructed-signed-rays", 4),
    ]
    assert all(s.get("totalRays", 4) == 4 for s in steps)
    assert all(s.get("bodyIndices") == [0, 1] for s in steps)

    stream = StringIO()
    with redirect_stdout(stream):
        try:
            certify_ribbon_footprint((old,), patches[:-1], frozen, frozen, updated, request, Precision.Confusion_s())
        except ValueError as error:
            assert "independently close" in str(error)
        else:
            raise AssertionError("The open duplicate shell was accepted.")
    assert [(s["details"]["method"], s["details"]["status"]) for s in events(stream)] == [
        ("duplicate-shell", "running"),
    ]
    return recorded


def check_report_interval():
    elapsed = iter((0., .01, 12., 59.999, 60., 71., 120., 121.))
    stream = StringIO()
    with redirect_stdout(stream):
        report = directional_progress("verify-duplicate-rays", [0, 1], clock=elapsed.__next__)
        for count in range(8):
            report(count, 7)
    completed = [s["details"]["completedRays"] for s in events(stream)]
    assert completed == [0, 4, 6, 7]
    return completed


if __name__ == "__main__":
    certificate = {"stages": check_hard_stages(), "throttledCompletedRays": check_report_interval(),
                   "openDuplicateRejected": True}
    print(json.dumps(certificate))
