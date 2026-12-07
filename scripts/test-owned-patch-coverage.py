"""Replay real staged Measured evidence at the finite-graft/assembly-repair boundary.

This tests receipt semantics and execution order, not another CAD/mesh run.
The native graft boundary is replayed; the actual 29-body repair is forbidden.
"""
import copy
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/engine/cad"))
from cad_two_solid_graft import OwnedPatchGraftError
from owned_patch_coverage import diagnostic_mode, remaining_coverage, stop_before_assembly_repair
from cad_junction_graft import graft

FIXTURE = ROOT / "qa/measured-29-body/source-shell-partition-20261203/five-owned-full-source.json"
FIXTURE_SHA = "e103473d8e60fcc22c2cf5549a28c8fe3fb371cc08e0e7323fa973b977132ce0"


class CoverageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raw = FIXTURE.read_bytes()
        assert hashlib.sha256(raw).hexdigest() == FIXTURE_SHA
        cls.recorded = json.loads(raw)
        hashes = {r["currentSourceContinuousProof"]["sourceBrepSha256"] for r in cls.recorded["patches"]}
        assert len(hashes) == 1
        cls.original_brep_sha = hashes.pop()

    def test_real_open_receipt_is_locatable_and_never_claims_skipped_checks(self):
        original = copy.deepcopy(self.recorded)
        with TemporaryDirectory() as temp:
            progress = []
            with self.assertRaises(OwnedPatchGraftError) as caught:
                stop_before_assembly_repair({}, original["patches"], original["sourceSha256"],
                                            {"brepSha256": self.original_brep_sha},
                                            {r["sourceIndex"]: r["region"] for r in original["bodyBindings"]},
                                            temp, lambda phase, **data: progress.append((phase, data)))
            summary = caught.exception.geometry_details["ownedPatchGraft"]
            self.assertFalse(summary["engineeringAccepted"])
            self.assertEqual(summary["diagnosticStage"], "finite-patch-coverage")
            self.assertEqual(summary["blockedBefore"], "owned-assembly-native-repair")
            self.assertEqual(summary["nativeBrep"]["status"], "not-run")
            self.assertEqual(summary["originalNativeBrep"]["status"], "not-run")
            self.assertTrue(all(r["status"] == "not-run" for r in summary["diagnosticChecks"].values()))
            self.assertNotIn("fullSourceBrep", summary)
            self.assertNotIn("outsideMaterialWitnesses", summary)
            self.assertEqual(summary["patches"], original["patches"])
            self.assertEqual(len(summary["bodyBindings"]), 29)
            locators = summary["remainingOverlapCoverage"]["locators"]
            self.assertEqual(len(locators), 5)
            for locator, record in zip(locators, original["patches"]):
                self.assertEqual(locator["boundsMm"], record["boundsMm"])
                self.assertEqual(locator["sourceBodyIndices"], record["sourceBodyIndices"])
                self.assertEqual(locator["precision"], "box")
                self.assertNotIn("pointMm", locator)
            saved = json.loads(Path(summary["diagnosticFile"]).read_text())
            self.assertEqual(saved, summary)
            self.assertEqual(progress[-1][1]["status"], "blocked-open-components")
            self.assertEqual(progress[-1][1]["diagnosticFile"], summary["diagnosticFile"])
        self.assertEqual(self.recorded, original)

    def test_full_diagnostics_and_enclosed_components_continue(self):
        with TemporaryDirectory() as temp:
            args = (self.recorded["patches"], self.recorded["sourceSha256"], {"brepSha256": "a" * 64}, {}, temp,
                    lambda *a, **k: self.fail("An allowed diagnostic path emitted an early block"))
            self.assertIsNone(stop_before_assembly_repair({"ownedPatchDiagnostics": "full"}, *args))
            enclosed = copy.deepcopy(self.recorded["patches"])
            for report in enclosed:
                report["componentEnclosed"] = True
            self.assertIsNone(stop_before_assembly_repair({}, enclosed, *args[1:]))
            self.assertIsNone(stop_before_assembly_repair({}, [{"contract": "three-regions"}], *args[1:]))
            self.assertEqual(list(Path(temp).iterdir()), [])

    def test_unknown_modes_and_unproved_closure_fail_closed(self):
        for mode in (None, False, "cached", "FULL", {}, []):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "ownedPatchDiagnostics"):
                diagnostic_mode({"ownedPatchDiagnostics": mode})
        report = copy.deepcopy(self.recorded["patches"][0])
        for value in (None, False, 1, "true"):
            report["componentEnclosed"] = value
            self.assertEqual(remaining_coverage([report])["status"], "open-components-remain")
        report.pop("componentEnclosed")
        self.assertEqual(remaining_coverage([report])["status"], "open-components-remain")

    def replay_graft(self, directory, mode=None, changed_receipt=False):
        """Replay only the completed native-staging boundary from the real fixture."""
        records = copy.deepcopy(self.recorded["patches"])
        selections = []
        for i, report in enumerate(records):
            path = directory / f"selection-{i}.json"
            path.write_text(json.dumps({"contract": report["contract"], "scope": {"boundsMm": report["boundsMm"]}}))
            selections.append({"receiptFile": str(path), "receiptSha256": hashlib.sha256(path.read_bytes()).hexdigest()})
        if changed_receipt:
            Path(selections[0]["receiptFile"]).write_text("{}")
        bodies = [{"index": r["sourceIndex"], "region": r["region"]} for r in self.recorded["bodyBindings"]]
        job = {"out": str(directory / "worker.out.json"), "bodies": bodies, "junctionGrafts": selections,
               "cadBoundaryRefinement": {"partitionMethod": "source-shells", "repairNativeSolids": True}}
        if mode is not None:
            job["ownedPatchDiagnostics"] = mode
        sources = [SimpleNamespace(index=r["index"], volume=1.) for r in bodies]
        points = {}
        for report in records:
            for point in report["verificationPoints"]:
                if point["expectedRegions"] is not None:
                    points[tuple(point["pointMm"])] = point["expectedRegions"]
        for row in self.recorded["outsideMaterialWitnesses"]["rows"]:
            points[tuple(row["pointMm"])] = row["sourceRegions"]
        classify = lambda point: {"inside": points.get(tuple(point), []), "boundary": []}
        def replay_classifier(gmsh, entities, snapshot, **kwargs):
            snapshot.write_text("isolated receipt replay, not CAD geometry")
            return classify
        staged = []
        def replay_staged(gmsh, job, volumes, sources, selection, *args):
            report = copy.deepcopy(records[len(staged)])
            report["receiptSha256"] = selection["receiptSha256"]
            staged.append(report)
            return volumes, sources, report
        events = []
        def full_repair(*args):
            events.append("assembly-repair")
            return None
        # Substitutes are restricted to expensive geometry service boundaries.
        # Real orchestration, hashing, scope checks, receipt writing and failure
        # propagation execute unchanged; no native result is claimed here.
        repair_module = SimpleNamespace(repair=full_repair)
        gmsh = SimpleNamespace(model=SimpleNamespace(occ=None), write=lambda path: Path(path).write_text("replay"))
        with patch("local_junction_classification.classifier", replay_classifier), \
                patch("local_junction_identity.gmsh_signature", return_value={"sha256": "replay"}), \
                patch("cad_two_solid_graft.graft", replay_staged), \
                patch("local_junction_repair.native_validity", side_effect=lambda path: events.append("native-validity") or {"status": "passed"}), \
                patch.dict(sys.modules, {"owned_assembly_repair": repair_module}):
            try:
                graft(gmsh, job, list(range(29)), sources, self.recorded["sourceSha256"])
            except (OwnedPatchGraftError, ValueError) as error:
                return error, staged, events
        self.fail("An open ownership component reached engineering partition")

    def test_default_blocks_before_29_body_repair_and_full_checks(self):
        with TemporaryDirectory() as temp:
            error, staged, events = self.replay_graft(Path(temp))
            self.assertIsInstance(error, OwnedPatchGraftError)
            self.assertEqual(len(staged), 5)
            self.assertEqual(events, [])
            self.assertEqual(error.geometry_details["ownedPatchGraft"]["diagnosticStage"], "finite-patch-coverage")
            self.assertFalse((Path(temp) / "owned-patches-full-source.json").exists())

    def test_explicit_full_path_still_runs_diagnostics_and_still_blocks(self):
        with TemporaryDirectory() as temp:
            error, staged, events = self.replay_graft(Path(temp), "full")
            self.assertIsInstance(error, OwnedPatchGraftError)
            self.assertEqual(len(staged), 5)
            self.assertEqual(events, ["assembly-repair", "native-validity", "native-validity"])
            summary = error.geometry_details["ownedPatchGraft"]
            self.assertEqual(summary["diagnosticStage"], "full-source")
            self.assertEqual(summary["remainingOverlapCoverage"]["status"], "open-components-remain")
            self.assertFalse(summary["engineeringAccepted"])
            self.assertTrue((Path(temp) / "owned-patches-full-source.json").is_file())
            self.assertFalse((Path(temp) / "owned-patches-coverage-blocked.json").exists())

    def test_changed_receipt_rejected_before_staging_or_early_receipt(self):
        with TemporaryDirectory() as temp:
            error, staged, events = self.replay_graft(Path(temp), changed_receipt=True)
            self.assertRegex(str(error), "receipt changed")
            self.assertEqual(staged, [])
            self.assertEqual(events, [])
            self.assertFalse((Path(temp) / "owned-patches-coverage-blocked.json").exists())


if __name__ == "__main__":
    unittest.main()
