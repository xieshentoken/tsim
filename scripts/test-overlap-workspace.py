"""Real synthetic Gmsh checks for pair-local overlap models. No meshing/solving."""
import itertools
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import time
from contextlib import contextmanager

sys.path.insert(0, os.environ.get("GMSH_PYTHON_DIR", ""))
import gmsh  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "engine" / "cad"))
from overlap_workspace import OverlapWorkspace  # noqa: E402
from overlap_inspection import inspect_overlaps  # noqa: E402


def capture_overlap_entities(gmsh):
    """Test-only observation; production disposes an entire temporary model."""
    return frozenset((int(dim), int(tag)) for dim, tag in gmsh.model.occ.getEntities())


def box(values):
    return gmsh.model.occ.addBox(*(value * 1e-3 for value in values))


def fresh(name, boxes):
    gmsh.clear()
    gmsh.model.add(name)
    tags = [box(values) for values in boxes]
    gmsh.model.occ.synchronize()
    return tags


def state(tags):
    entities = capture_overlap_entities(gmsh)
    return {
        "model": gmsh.model.getCurrent(), "models": gmsh.model.list(),
        "entities": entities,
        "visibility": {entity: gmsh.model.getVisibility(*entity) for entity in gmsh.model.getEntities()},
        "mass": {entity: gmsh.model.occ.getMass(*entity) for entity in entities if entity[0] > 0},
        "bounds": {entity: gmsh.model.occ.getBoundingBox(*entity) for entity in entities},
        "boundary": {tag: gmsh.model.getBoundary([(3, tag)], oriented=True) for tag in tags},
        "option": gmsh.option.getNumber("Geometry.OCCExportOnlyVisible"),
    }


def assert_state(before, tags):
    assert state(tags) == before, "Source model, CAD topology, geometry, visibility or export option changed"


@contextmanager
def patch(target, name, replacement):
    original = getattr(target, name)
    setattr(target, name, replacement)
    try:
        yield original
    finally:
        setattr(target, name, original)


def check_pairs(name, boxes, pairs, all_orders=False):
    tags = fresh(name, boxes)
    before = state(tags)
    with tempfile.TemporaryDirectory(prefix="thermal-overlap-pairs-", dir="/private/tmp") as directory:
        with OverlapWorkspace(gmsh, directory) as workspace:
            orders = itertools.permutations(range(len(tags))) if all_orders else [tuple(range(len(tags)))]
            for order in orders:
                for left, right, expected in pairs:
                    if all_orders:
                        identity = tuple(sorted((order[left], order[right])))
                        expected = next(volume for a, b, volume in pairs if (a, b) == identity)
                    aa, bb = order[left], order[right]
                    actual = workspace.volume(tags[aa], tags[bb], pair=f"{name}:{aa}/{bb}") * 1e9
                    assert math.isclose(actual, expected, rel_tol=1e-9, abs_tol=1e-8), (name, actual, expected)
                    assert gmsh.model.getCurrent() == before["model"]
                    assert gmsh.model.list() == before["models"]
                    assert capture_overlap_entities(gmsh) == before["entities"]
        assert not list(Path(directory).iterdir()), "Disposable exports should be removed on close"
    assert_state(before, tags)


gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber("General.Terminal", 0)
summary = {"gmshVersion": gmsh.__version__, "groups": []}
try:
    check_pairs("partial", [(0, 0, 0, 10, 10, 10), (5, 5, 5, 10, 10, 10)], [(0, 1, 125), (1, 0, 125)])
    check_pairs("contained-three", [(0, 0, 0, 10, 10, 10), (9, 1, 1, 2, 2, 2), (8, 1, 1, 2, 2, 2)], [(0, 1, 4), (0, 2, 8), (1, 2, 4)], all_orders=True)
    check_pairs("duplicate-third", [(0, 0, 0, 10, 10, 10), (0, 0, 0, 10, 10, 10), (5, 5, 5, 10, 10, 10)], [(0, 1, 1000), (0, 2, 125), (1, 2, 125)], all_orders=True)
    check_pairs("contacts", [(0, 0, 0, 10, 10, 10), (10, 0, 0, 10, 10, 10), (10, 10, 0, 10, 10, 10), (10, 10, 10, 10, 10, 10), (30, 30, 30, 1, 1, 1)], [(0, 1, 0), (0, 2, 0), (0, 3, 0), (0, 4, 0)])
    summary["groups"].append("partial, three-body 4/8/4, duplicate+third in every input order, face/edge/corner/disjoint cases preserve all source dimensions")

    tags = fresh("visibility-and-reuse", [(0, 0, 0, 10, 10, 10), (5, 5, 5, 10, 10, 10), (8, 1, 1, 2, 2, 2)])
    gmsh.model.occ.addDisk(0.1, 0.1, 0.1, 0.01, 0.01)
    gmsh.model.occ.addPoint(0.2, 0.2, 0.2)
    gmsh.model.occ.synchronize()
    all_entities = gmsh.model.getEntities()
    gmsh.model.setVisibility(all_entities[::3], 0, recursive=False)
    gmsh.option.setNumber("Geometry.OCCExportOnlyVisible", 0)
    before = state(tags)
    writes, local_counts = [], []
    original_write = gmsh.write
    original_measure = OverlapWorkspace._measure_disposable

    def writing(path):
        writes.append(path)
        return original_write(path)

    def measuring(workspace, *args, **kwargs):
        local_counts.append(len(gmsh.model.occ.getEntities()))
        assert len(gmsh.model.occ.getEntities(3)) == 2
        assert len(gmsh.model.occ.getEntities()) == 54, "Orphan faces/edges/points from hidden source bodies entered the local model"
        return original_measure(workspace, *args, **kwargs)

    def no_synchronize():
        raise AssertionError("A pair check must not synchronize the complete source model")

    def no_entity_copy_or_remove(*args, **kwargs):
        raise AssertionError("Disposable pair models must not copy or individually remove OCC entities")

    with tempfile.TemporaryDirectory(prefix="thermal-overlap-reuse-", dir="/private/tmp") as directory:
        with patch(gmsh, "write", writing), patch(OverlapWorkspace, "_measure_disposable", measuring), patch(gmsh.model.occ, "synchronize", no_synchronize), patch(gmsh.model.occ, "copy", no_entity_copy_or_remove), patch(gmsh.model.occ, "remove", no_entity_copy_or_remove):
            with OverlapWorkspace(gmsh, directory) as workspace:
                assert math.isclose(workspace.volume(tags[0], tags[1]) * 1e9, 125, abs_tol=1e-8)
                assert math.isclose(workspace.volume(tags[1], tags[0]) * 1e9, 125, abs_tol=1e-8)
                assert math.isclose(workspace.volume(tags[0], tags[2]) * 1e9, 8, abs_tol=1e-8)
                assert len(workspace.exports) == 3
        assert len(writes) == 3
    assert_state(before, tags)
    summary["groups"].append("each candidate body exports once; all visibility dimensions/options restore; orphan lower-dimensional entities are excluded")

    tags = fresh("shared", [(0, 0, 0, 10, 10, 10), (10, 0, 0, 10, 10, 10)])
    _, mapping = gmsh.model.occ.fragment([(3, tags[0])], [(3, tags[1])])
    tags = [next(tag for dim, tag in group if dim == 3) for group in mapping]
    tags.append(box((8, 2, 2, 4, 2, 2)))
    gmsh.model.occ.synchronize()
    assert set(gmsh.model.getBoundary([(3, tags[0])], oriented=False)) & set(gmsh.model.getBoundary([(3, tags[1])], oriented=False))
    before = state(tags)
    with tempfile.TemporaryDirectory(prefix="thermal-overlap-shared-", dir="/private/tmp") as directory:
        with OverlapWorkspace(gmsh, directory) as workspace:
            assert math.isclose(workspace.volume(tags[0], tags[2]) * 1e9, 8, abs_tol=1e-8)
            assert math.isclose(workspace.volume(tags[1], tags[2]) * 1e9, 8, abs_tol=1e-8)
    assert_state(before, tags)
    summary["groups"].append("shared source faces/edges stay intact when each solid is exported separately")

    gmsh.clear(); gmsh.model.add("curved-ring")
    outer = gmsh.model.occ.addCylinder(0, 0, 0, 0, 0, 0.002, 0.005)
    inner = gmsh.model.occ.addCylinder(0, 0, 0, 0, 0, 0.002, 0.003)
    ring, _ = gmsh.model.occ.cut([(3, outer)], [(3, inner)])
    tags = [ring[0][1], box((-6, -6, 1, 12, 12, 3))]
    gmsh.model.occ.synchronize()
    before = state(tags)
    with tempfile.TemporaryDirectory(prefix="thermal-overlap-ring-", dir="/private/tmp") as directory:
        with OverlapWorkspace(gmsh, directory) as workspace:
            assert math.isclose(workspace.volume(*tags) * 1e9, 16 * math.pi, rel_tol=1e-9)
    assert_state(before, tags)
    summary["groups"].append("curved annular solid round-trips with matching mass/bounds and the expected overlap")

    for failing_stage in ("export", "import", "measure"):
        tags = fresh("failure-" + failing_stage, [(0, 0, 0, 10, 10, 10), (1, 1, 1, 2, 2, 2)])
        before = state(tags)
        target, method = {"export": (gmsh, "write"), "import": (gmsh.model.occ, "importShapes"), "measure": (OverlapWorkspace, "_measure_disposable")}[failing_stage]
        original = getattr(target, method)

        def failing(*args, **kwargs):
            if failing_stage != "measure":
                original(*args, **kwargs)
            raise RuntimeError("forced " + failing_stage + " failure")

        with tempfile.TemporaryDirectory(prefix="thermal-overlap-failure-", dir="/private/tmp") as directory:
            try:
                with patch(target, method, failing):
                    with OverlapWorkspace(gmsh, directory) as workspace:
                        workspace.volume(*tags, pair="failure-left/right")
                raise AssertionError("Expected an attributable workspace error")
            except RuntimeError as error:
                assert "failure-left/right" in str(error) and "workspace " + failing_stage in str(error)
                assert "forced " + failing_stage + " failure" in str(error)
            assert not list(Path(directory).iterdir())
        assert_state(before, tags)
    summary["groups"].append("export/import/measurement failures restore source/current/options and remove pair models/private exports")

    for native_stage in ("intersect", "mass", "intersect-and-cleanup"):
        tags = fresh("native-failure-" + native_stage, [(0, 0, 0, 10, 10, 10), (1, 1, 1, 2, 2, 2)])
        before = state(tags)
        original_measure = OverlapWorkspace._measure_disposable
        method = "getMass" if native_stage == "mass" else "intersect"
        original_native = getattr(gmsh.model.occ, method)
        original_remove_model = gmsh.model.remove

        def native_failure(*args, **kwargs):
            original_native(*args, **kwargs)
            raise RuntimeError("forced native " + native_stage + " failure after allocation")

        def failing_measure(workspace, *args):
            with patch(gmsh.model.occ, method, native_failure):
                return original_measure(workspace, *args)

        def model_removal():
            original_remove_model()
            if native_stage == "intersect-and-cleanup":
                raise RuntimeError("forced model disposal failure after removal")

        with tempfile.TemporaryDirectory(prefix="thermal-overlap-native-failure-", dir="/private/tmp") as directory:
            try:
                with patch(OverlapWorkspace, "_measure_disposable", failing_measure), patch(gmsh.model, "remove", model_removal):
                    with OverlapWorkspace(gmsh, directory) as workspace:
                        workspace.volume(*tags, pair="native-left/right")
                raise AssertionError("Expected native failure after temporary geometry allocation")
            except RuntimeError as error:
                assert "forced native " + native_stage in str(error) and "native-left/right" in str(error)
                if native_stage == "intersect-and-cleanup":
                    assert "cleanup also failed" in str(error) and "forced model disposal failure" in str(error)
            assert not list(Path(directory).iterdir())
        assert_state(before, tags)
    summary["groups"].append("native intersection/mass failures after allocation destroy the whole pair model; disposal failure retains the primary cause")

    for trace_stage in ("overlap-export", "overlap-local-model"):
        tags = fresh("trace-failure", [(0, 0, 0, 10, 10, 10), (1, 1, 1, 2, 2, 2)])
        before = state(tags)

        def failing_trace(event):
            if event["stage"] == trace_stage:
                raise RuntimeError("forced " + trace_stage + " trace failure")

        with tempfile.TemporaryDirectory(prefix="thermal-overlap-trace-failure-", dir="/private/tmp") as directory:
            try:
                with OverlapWorkspace(gmsh, directory, trace=failing_trace) as workspace:
                    workspace.volume(*tags)
                raise AssertionError("Expected diagnostic trace failure to be reported")
            except RuntimeError as error:
                assert "forced " + trace_stage + " trace failure" in str(error)
            assert not list(Path(directory).iterdir())
        assert_state(before, tags)
    summary["groups"].append("trace failures remain visible and cannot prevent source/options restoration or pair-model disposal")

    tags = fresh("disposable-model-guards", [(0, 0, 0, 10, 10, 10), (1, 1, 1, 2, 2, 2)])
    before = state(tags)
    with tempfile.TemporaryDirectory(prefix="thermal-overlap-guards-", dir="/private/tmp") as directory:
        with OverlapWorkspace(gmsh, directory) as workspace:
            try:
                workspace._measure_disposable(*tags)
                raise AssertionError("Measurement must never accept the source model")
            except RuntimeError as error:
                assert "workspace-owned disposable model" in str(error)
    assert_state(before, tags)
    for invalid in (float("nan"), float("inf"), -1.0):
        tags = fresh("intersection-mass-guard", [(0, 0, 0, 10, 10, 10), (1, 1, 1, 2, 2, 2)])
        before = state(tags)
        original_measure = OverlapWorkspace._measure_disposable

        def invalid_mass(workspace, *args):
            with patch(gmsh.model.occ, "getMass", lambda *_: invalid):
                return original_measure(workspace, *args)

        with tempfile.TemporaryDirectory(prefix="thermal-overlap-mass-", dir="/private/tmp") as directory:
            try:
                with patch(OverlapWorkspace, "_measure_disposable", invalid_mass):
                    with OverlapWorkspace(gmsh, directory) as workspace:
                        workspace.volume(*tags)
                raise AssertionError("Invalid native intersection mass must be rejected")
            except RuntimeError as error:
                assert "non-finite or negative volume" in str(error)
        assert_state(before, tags)
    summary["groups"].append("raw measurement rejects the source model and non-finite/negative intersection masses, with whole-model cleanup")

    for invalid in (float("nan"), float("inf"), -1.0, "kernel exception"):
        gmsh.clear()
        gmsh.model.add("incomplete-inspection")
        tags = [gmsh.model.occ.addBox(x, 0, 0, 10, 10, 10) for x in (0, 5, 6)]
        gmsh.model.occ.synchronize()
        before = state(tags)
        attempts = []
        bodies = [{"index": i, "cadName": chr(65 + i)} for i in range(len(tags))]
        original_measure = OverlapWorkspace._measure_disposable

        def fail_on_second(workspace, *args):
            attempts.append(args)
            if len(attempts) == 1:
                return original_measure(workspace, *args)
            if isinstance(invalid, str):
                raise RuntimeError(invalid)
            with patch(gmsh.model.occ, "getMass", lambda *_: invalid):
                return original_measure(workspace, *args)

        with tempfile.TemporaryDirectory(prefix="thermal-overlap-incomplete-", dir="/private/tmp") as directory:
            with patch(OverlapWorkspace, "_measure_disposable", fail_on_second):
                overlaps, check = inspect_overlaps(gmsh, tags, bodies, directory, lambda *_args, **_kwargs: None)
            assert not list(Path(directory).iterdir())
        assert_state(before, tags)
        assert len(attempts) == 2 and check["testedPairs"] == 1 and check["candidatePairs"] == 3
        assert not check["complete"] and check["failedPair"]["aName"] == "A" and check["failedPair"]["bName"] == "C", check
        assert len(overlaps) == 1 and overlaps[0]["b"] == "B" and math.isclose(overlaps[0]["volumeMm3"], 500), overlaps
        assert ("kernel exception" if isinstance(invalid, str) else "non-finite or negative volume") in check["reason"]
    summary["groups"].append("inspection preserves positive evidence and failed-pair identity but never clears untested pairs after invalid signed Common or a kernel exception")

    for corrupt in ("multiple", "volume", "bounds"):
        tags = fresh("verify-" + corrupt, [(0, 0, 0, 10, 10, 10), (20, 0, 0, 2 if corrupt == "volume" else 10, 10, 10)])
        before = state(tags)
        original_write = gmsh.write

        def wrong_export(path):
            gmsh.model.setVisibility([(3, tag) for tag in tags], 0, recursive=False)
            gmsh.model.setVisibility([(3, tag) for tag in tags] if corrupt == "multiple" else [(3, tags[1])], 1, recursive=False)
            return original_write(path)

        with tempfile.TemporaryDirectory(prefix="thermal-overlap-verify-", dir="/private/tmp") as directory:
            try:
                with patch(gmsh, "write", wrong_export):
                    with OverlapWorkspace(gmsh, directory) as workspace:
                        workspace.volume(*tags)
                raise AssertionError("Expected exported body identity validation to reject")
            except RuntimeError as error:
                expected = {"multiple": "expected exactly one", "volume": "volume does not match", "bounds": "bounds do not match"}[corrupt]
                assert expected in str(error), str(error)
        assert_state(before, tags)
    summary["groups"].append("wrong/multiple-body BREP exports reject by body count, volume or bounds rather than accepting another source solid")

    tags = fresh("large-registry", [(0, 0, 0, 10, 10, 10), (1, 1, 1, 2, 2, 2)])
    for index in range(1671):
        tags.append(box((20 + index * 3, 0, 0, 1, 1, 1)))
    gmsh.model.occ.synchronize()
    entities = capture_overlap_entities(gmsh)
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="thermal-overlap-large-", dir="/private/tmp") as directory:
        with OverlapWorkspace(gmsh, directory) as workspace:
            entered = time.monotonic()
            assert math.isclose(workspace.volume(tags[0], tags[1]) * 1e9, 8, abs_tol=1e-8)
            first_done = time.monotonic()
            assert math.isclose(workspace.volume(tags[0], tags[1]) * 1e9, 8, abs_tol=1e-8)
            second_done = time.monotonic()
            assert len(workspace.exports) == 2
    assert capture_overlap_entities(gmsh) == entities
    summary["largeRegistry"] = {"solids": len(tags), "entities": len(entities), "enterSeconds": round(entered - started, 4), "firstPairSeconds": round(first_done - entered, 4), "reusedPairSeconds": round(second_done - first_done, 4), "totalSeconds": round(time.monotonic() - started, 4)}
    summary["groups"].append("1673-solid source registry only hosts export selection; reused pairs measure in a two-solid model")
    print(json.dumps(summary, indent=2))
finally:
    gmsh.finalize()
