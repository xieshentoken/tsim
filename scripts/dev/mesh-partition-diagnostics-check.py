"""Verify one-pass partition evidence with real Gmsh OCC models and optional archived reference BREP."""
import argparse
from collections import Counter
from dataclasses import replace
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/engine/cad"))
import gmsh
from gmsh_failure import generate_volume_mesh
from mesh_interfaces import assign_volume_fragments, volume_source
from mesh_partition_diagnostics import MeshPartitionError


def new_model():
    gmsh.clear()
    gmsh.model.add("partition-evidence")


def capture(sources, mapping):
    try:
        assign_volume_fragments(gmsh.model, sources, mapping, volume_to_mm3=1)
    except ValueError as error:
        assert isinstance(error, MeshPartitionError)
        report = error.geometry_details["meshPartition"]
        assert report["primaryMessage"] == str(error)
        assert report["issueCount"] == sum(report["categoryCounts"].values())
        assert report["issueCount"] == len(report["issues"]) + report["omittedIssueCount"]
        assert Counter(row["kind"] for row in report["issues"]) == report["categoryCounts"] or report["omittedIssueCount"]
        json.dumps(report, allow_nan=False)
        return report
    raise AssertionError("Expected the old ValueError veto")


def partition(xs):
    new_model()
    occ = gmsh.model.occ
    tags = [occ.addBox(x, 0, 0, 10, 10, 10) for x in xs]
    occ.synchronize()
    sources = [
        volume_source(gmsh.model, tag, f"s_E{index}", f"materialRegion{index}", index=index)
        for index, tag in enumerate(tags)
    ]
    _, mapping = occ.fragment([(3, tag) for tag in tags], [])
    occ.synchronize()
    return sources, mapping


def cuboid_checks():
    sources, mapping = partition([0, 10, 40])
    regions = assign_volume_fragments(gmsh.model, sources, mapping, volume_to_mm3=1)
    assert tuple(regions.values()) == ("materialRegion0", "materialRegion1", "materialRegion2")

    sources, mapping = partition([0, 8, 40, 80])
    ambiguous = capture(sources, mapping)
    assert ambiguous["categoryCounts"] == {"ambiguous-ownership": 1}
    overlap, = ambiguous["issues"]
    assert overlap["ownerRegions"] == ["materialRegion0", "materialRegion1"]
    assert [owner["sourceIndex"] for owner in overlap["owners"]] == [0, 1]
    assert math.isclose(overlap["fragmentVolumeMm3"], 200)

    # Mix genuine overlapping fragments with a deliberately missing map row, and an
    # independently measured smaller replacement for a disconnected source solid.
    replaced_tag, = [tag for dim, tag in mapping[3] if dim == 3]
    occ = gmsh.model.occ
    occ.remove([(3, replaced_tag)], recursive=True)
    smaller = occ.addBox(80, 0, 0, 9, 10, 10)
    occ.synchronize()
    altered = [*mapping[:2], [], [(3, smaller)]]
    mixed = capture(sources, altered)
    assert mixed["categoryCounts"] == {"source-lost": 1, "ambiguous-ownership": 1, "source-volume-changed": 1}
    assert mixed["primaryMessage"] == "Mesh partition lost source 's_E2' in region 'materialRegion2'."
    volume = next(row for row in mixed["issues"] if row["kind"] == "source-volume-changed")
    assert volume["sourceIndex"] == 3 and math.isclose(volume["sourceVolumeMm3"], 1000)
    assert math.isclose(volume["partitionVolumeMm3"], 900) and math.isclose(volume["relativeDifference"], 0.1)
    skipped = {(row["check"], row["reason"]) for row in mixed["unmeasured"]}
    assert ("source-volume-changed", "source-lineage-incomplete") in skipped
    assert ("fragment-ownership", "source-lineage-incomplete") in skipped

    malformed = capture(sources, altered[:-1])
    assert malformed["categoryCounts"] == {"mapping-incomplete": 1}
    assert malformed["primaryMessage"] == "Mesh partition: OCC returned an incomplete source-to-fragment mapping."
    assert {row["check"] for row in malformed["unmeasured"]} == {
        "source-volume-changed", "fragment-ownership", "region-representation",
    }

    # Unowned fragments are certifiable only with a complete native source map.
    for i in range(70):
        occ.addBox(500 + i, 0, 0, 0.5, 0.5, 0.5)
    occ.synchronize()
    # A repeat of the extra solid's valid mapping displaces its source row; because
    # all four rows are complete, the now omitted real solid also counts as unowned.
    unowned = capture(sources, [*mapping[:2], [(3, smaller)], [(3, smaller)]])
    assert unowned["categoryCounts"] == {"unowned-fragment": 71, "ambiguous-ownership": 2, "source-volume-changed": 2}
    assert len(unowned["issues"]) == 64 and unowned["omittedIssueCount"] == 11
    assert unowned["primaryMessage"].startswith("Mesh partition produced 71 volumes without a source")

    # An explicit source wins over an enclosing region; losing the fluid is still a veto.
    sources, mapping = partition([0, 0])
    result = capture([replace(sources[0], enclosure=True), sources[1]], mapping)
    assert result["categoryCounts"] == {"region-unrepresented": 1}
    assert result["primaryMessage"] == "Mesh partition left no volume for region(s) materialRegion0."

    # Exercise invalid numerical input using the real valid OCC mapping. The
    # other source is still measured and ownership remains independently known.
    sources, mapping = partition([0, 10])
    invalid = capture([replace(sources[0], volume=float("nan")), sources[1]], mapping)
    assert invalid["categoryCounts"] == {"source-invalid-volume": 1}
    assert invalid["issues"][0]["sourceVolumeMm3"] is None
    assert invalid["unmeasured"][0]["reason"] == "invalid-source-volume"
    assert invalid["unmeasured"][0]["count"] == 1


def write_invalid_volume_step(path):
    # OCCT stock STEP import retains both zero and negative signed volumes in
    # these solids with invalid void shells. The middle box is an ordinary solid.
    if os.environ.get("THERMAL_OCP_PYTHON_DIR"):
        sys.path.insert(0, os.environ["THERMAL_OCP_PYTHON_DIR"])
    from OCP.BRep import BRep_Builder
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.gp import gp_Pnt
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
    from OCP.TopoDS import TopoDS_Compound, TopoDS_Solid

    builder = BRep_Builder()
    compound = TopoDS_Compound()
    builder.MakeCompound(compound)
    for x, offset in ((0, 0), (20, None), (100, 0.0001)):
        box = BRepPrimAPI_MakeBox(gp_Pnt(x, 0, 0), 10, 10, 10)
        if offset is None:
            solid = box.Solid()
        else:
            solid = TopoDS_Solid()
            builder.MakeSolid(solid)
            builder.Add(solid, box.Shell())
            void = BRepPrimAPI_MakeBox(gp_Pnt(x + offset, offset, offset), 10 + offset, 10 + offset, 10 + offset)
            builder.Add(solid, void.Shell().Reversed())
        builder.Add(compound, solid)
    writer = STEPControl_Writer()
    assert writer.Transfer(compound, STEPControl_AsIs) == IFSelect_RetDone
    assert writer.Write(str(path)) == IFSelect_RetDone


def worker_checks():
    worker = Path(__file__).resolve().parents[2] / "src/engine/cad/worker.py"
    with tempfile.TemporaryDirectory(prefix="thermal-partition-worker-") as directory:
        base = Path(directory)
        step = base / "overlap.step"
        new_model()
        gmsh.model.occ.addBox(0, 0, 0, 10, 10, 10)
        gmsh.model.occ.addBox(8, 0, 0, 10, 10, 10)
        gmsh.model.occ.synchronize()
        gmsh.write(str(step))
        with step.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()

        def run(bodies, result, use_cache=True, file=step, partitions=1):
            input_path = base / "mesh.job.json"
            result_path = base / "mesh.out.json"
            job = {
                "file": str(file), "out": str(result_path), "msh": str(base / (result + ".msh")),
                "requestId": result, "bodies": [{"index": index, "region": region} for index, region in bodies],
                "patches": [], "sizes": {"left": 0.004, "middle": 0.004, "right": 0.004}, "curvatureElements": 0,
            }
            if use_cache:
                job["cacheDir"] = str(base / "cache")
            input_path.write_text(json.dumps(job))
            proc = subprocess.run([sys.executable, "-I", "-B", str(worker), "mesh", str(input_path)],
                                  capture_output=True, text=True, check=True, timeout=45)
            phases = [
                json.loads(line.split(" ", 1)[1])["phase"]
                for line in proc.stdout.splitlines() if line.startswith("THERMAL_GEOMETRY_PROGRESS ")
            ]
            output = json.loads(result_path.read_text())
            assert output["requestId"] == result and phases.count("mesh-partition") == partitions
            return output, phases

        for result, use_cache in [("uncached", False), ("cold-cache", True), ("warm-cache", True)]:
            output, phases = run([(0, "left"), (1, "right")], result, use_cache)
            assert output["ok"] is False and not (base / (result + ".msh")).exists()
            assert output["error"].startswith("ValueError: Mesh partition has ambiguous ownership")
            assert output["failure"]["phase"] == "mesh-region-mapping"
            assert "mesh-generate" not in phases
            receipt = output["failure"]["meshPartition"]
            assert receipt["inputSha256"] == digest and receipt["inputSizeBytes"] == step.stat().st_size
            assert receipt["sourceCount"] == 2 and receipt["fragmentCount"] == 3
            assert receipt["issueCount"] == 1 and receipt["issues"][0]["ownerRegions"] == ["left", "right"]
        output, _ = run([(0, "left"), (1, "left")], "same-region")
        assert output["ok"] is True and (base / "same-region.msh").is_file()
        assert list(output["result"]["cells"]) == ["left"]

        bad_step = base / "invalid-source-volumes.step"
        write_invalid_volume_step(bad_step)
        output, phases = run([(0, "left"), (1, "middle"), (2, "right")], "two-invalid-sources",
                             file=bad_step, partitions=0)
        assert output["ok"] is False and not (base / "two-invalid-sources.msh").exists()
        assert "mesh-region-mapping" not in phases and "mesh-generate" not in phases
        report = output["failure"]["meshPartition"]
        assert report["stage"] == "source-volume" and report["sourceCount"] == 3 and report["fragmentCount"] is None
        assert report["categoryCounts"] == {"source-invalid-volume": 2}
        assert [item["sourceIndex"] for item in report["issues"]] == [0, 2]
        assert [item["region"] for item in report["issues"]] == ["left", "right"]
        assert report["issues"][0]["sourceVolumeMm3"] == 0
        assert math.isclose(report["issues"][1]["sourceVolumeMm3"], -0.030000300001177038, rel_tol=1e-9)
        assert [(item["check"], item["reason"]) for item in report["unmeasured"]] == [("fragment-lineage", "invalid-source-volume")]
        with bad_step.open("rb") as source:
            assert report["inputSha256"] == hashlib.file_digest(source, "sha256").hexdigest()

        new_model()
        gmsh.option.setString("Geometry.OCCTargetUnit", "MM")
        gmsh.model.occ.importShapes(str(bad_step))
        gmsh.model.occ.synchronize()
        (_, bad_tag), (_, good_tag), _ = gmsh.model.getEntities(3)
        assert math.isclose(gmsh.model.occ.getMass(3, good_tag), 1000)
        try:
            volume_source(gmsh.model, bad_tag, report["issues"][0]["sourceName"], "left", volume_to_mm3=1)
        except ValueError as error:
            assert output["error"] == f"ValueError: {error}"
        else:
            raise AssertionError("Expected the unchanged single-source ValueError")

        output, _ = run([(0, "left")], "invalid-load", file=base / "absent.step", partitions=0)
        assert output["ok"] is False and "meshPartition" not in output["failure"]


def replay_snapshots(inventory, control):
    archived = json.loads(inventory.read_text())
    all_248 = json.loads(control.read_text())
    assert archived["sourceSha256"] == all_248["sourceSha256"]
    assert archived["sourceBodies"] == all_248["sourceBodies"] == 248
    assert archived["mappedOccurrences"] == all_248["mappedOccurrences"] == 248
    assert archived["remainingVolumes"] == all_248["remainingVolumes"] == 248
    assert not archived["overlappingFragmentOwners"] and not all_248["overlappingFragmentOwners"]
    assert archived["volumeDrifts"] == all_248["volumeDrifts"]
    assert len(archived["volumeDrifts"]) == 24
    rows = {str(row["index"]): row for row in archived["volumeDrifts"]}
    assert set(rows) == set(archived["snapshots"]["source"]) == set(archived["snapshots"]["fragment"])
    file_reads = []

    def import_records(records):
        tags = []
        for record in records:
            path = inventory.parent / record["file"]
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            assert digest == record["sha256"]
            entity, = gmsh.model.occ.importShapes(str(path))
            assert entity[0] == 3
            tags.append((entity[1], record))
            file_reads.append(record["file"])
        gmsh.model.occ.synchronize()
        return tags

    new_model()
    sources = []
    for index, row in rows.items():
        (tag, archived_source), = import_records(archived["snapshots"]["source"][index])
        source = volume_source(gmsh.model, tag, row["name"], row["name"], volume_to_mm3=1, index=int(index))
        assert math.isclose(source.volume, archived_source["gmshVolumeMm3"], rel_tol=1e-11)
        sources.append(source)
    assert len(gmsh.model.getEntities(3)) == 24

    new_model()
    mapping = []
    for index in rows:
        group = import_records(archived["snapshots"]["fragment"][index])
        prior = rows[index]
        assert math.isclose(math.fsum(record["gmshVolumeMm3"] for _, record in group), prior["partitionedMm3"], rel_tol=1e-13)
        mapping.append([(3, tag) for tag, _ in group])
    assert len(gmsh.model.getEntities(3)) == 24
    report = capture(sources, mapping)
    assert report["categoryCounts"] == {"source-volume-changed": 24}
    assert report["primaryMessage"] == archived["reason"] == all_248["reason"]
    readback_differences = []
    for issue, baseline in zip(report["issues"], rows.values(), strict=True):
        assert issue["sourceIndex"] == baseline["index"] and issue["sourceName"] == baseline["name"]
        assert math.isclose(issue["sourceVolumeMm3"], baseline["originalMm3"], rel_tol=1e-11)
        readback_differences.append({
            "sourceIndex": baseline["index"],
            "archivedFragmentTags": baseline["tags"],
            "readbackFragmentTags": issue["fragmentTags"],
            "archivedSourceVolumeMm3": baseline["originalMm3"],
            "archivedPartitionVolumeMm3": baseline["partitionedMm3"],
            "sourceReadbackDifferenceMm3": issue["sourceVolumeMm3"] - baseline["originalMm3"],
            "partitionReadbackDifferenceMm3": issue["partitionVolumeMm3"] - baseline["partitionedMm3"],
        })
    return {
        "method": "One diagnostic pass on 24 source/fragment pairs reimported from 48 hashed Gmsh OCC BREP snapshots",
        "sourceSha256": archived["sourceSha256"],
        "historicalPartitionSourceCount": 248,
        "historicalPartitionVolumeVetoCount": 24,
        "snapshotSourceCount": 24,
        "snapshotFileCount": len(file_reads),
        "snapshotReadbackDifferences": readback_differences,
        "snapshotInventory": str(inventory.resolve()),
        "historicalControl": str(control.resolve()),
        "newOccFragments": 0,
        "wholeAssemblyMeshed": False,
        "meshPartition": report,
    }


def overlapping_facet_evidence():
    # Replay the native exception on real shared CAD faces with known owners.
    new_model()
    occ = gmsh.model.occ
    boxes = [(3, occ.addBox(x, 0, 0, 1, 1, 1)) for x in (0, 1, 2)]
    _, mapping = occ.fragment(boxes[:1], boxes[1:])
    occ.synchronize()
    owners = {parts[0][1]: name for parts, name in zip(mapping, ("housing", "air", "cover"), strict=True)}
    faces = {tag: sorted(owners[int(v)] for v in gmsh.model.getAdjacencies(2, tag)[0])
             for _, tag in gmsh.model.getEntities(2)}
    shared = [tag for tag, names in faces.items() if len(names) == 2]
    assert len(shared) == 2
    message = f"Invalid boundary mesh (overlapping facets) on surface {shared[0]} surface {shared[1]}"
    error = RuntimeError(message)
    with tempfile.TemporaryDirectory() as folder, patch.object(gmsh.model.mesh, "generate", side_effect=error):
        try:
            generate_volume_mesh(gmsh, {"out": str(Path(folder) / "mesh.out.json")}, "a" * 64, volume_regions=owners)
        except RuntimeError as failure:
            assert failure is error
            evidence = failure.geometry_details["gmshFailure"]
            assert "captureError" not in evidence, evidence
            rows = evidence["surfaces"]
            assert [row["tag"] for row in rows[:2]] == shared
            assert all(row["adjacentRegions"] == faces[row["tag"]] for row in rows)
        else:
            raise AssertionError("An invalid mesh must still fail.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot-inventory", type=Path)
    parser.add_argument("--control", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if any((args.snapshot_inventory, args.control, args.output)) and not all((args.snapshot_inventory, args.control, args.output)):
        parser.error("snapshot replay requires --snapshot-inventory, --control and --output")
    gmsh.initialize(readConfigFiles=False)
    try:
        gmsh.option.setNumber("General.Terminal", 0)
        cuboid_checks()
        overlapping_facet_evidence()
        worker_checks()
        print("PASS actual OCC ordinary, cross-region, unowned, lost lineage and numerical volume checks. PASS isolated cold and cached STEP worker, including two invalid imported sources without partition.")
        if args.snapshot_inventory:
            result = replay_snapshots(args.snapshot_inventory, args.control)
            args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")
            print("PASS 24/24 archived partition volume vetoes in one readback pass; no OCC fragment rerun and no assembly mesh.")
    finally:
        gmsh.finalize()


if __name__ == "__main__":
    main()
