"""Real small STEP cache tests. No user model, provider or solver is touched.

Run with the application's GMSH_PYTHON/GMSH_PYTHON_DIR environment.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

if os.environ.get("GMSH_PYTHON_DIR"):
    sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src" / "engine" / "cad"))
import gmsh
from model_cache import ENTRY_DIRECTORY, ModelCacheError, load_model


def reset_model():
    gmsh.model.remove()
    gmsh.model.add("cache-test")


def cad_names(volumes):
    names, seen = [], {}
    for index, tag in enumerate(volumes):
        label = gmsh.model.getEntityName(3, tag).split("/")[-1].strip()
        if not label or "STEP translator" in label:
            label = f"body{index + 1}"
        seen[label] = seen.get(label, 0) + 1
        names.append(label if seen[label] == 1 else f"{label}_{seen[label]}")
    return names


def display_name(tag, index):
    label = gmsh.model.getEntityName(3, tag).split("/")[-1].strip()
    return label if label and "STEP translator" not in label else f"Body {index + 1}"


def run_load(source, cache, callback=None):
    events, display = [], {}
    def progress(phase, **details):
        events.append({"phase": phase, **details})
        if callback:
            callback(phase, details)
    volumes, names = load_model(gmsh, str(source), str(cache), display_names=display,
                                body_names_fn=cad_names, display_name_fn=display_name, progress_fn=progress)
    return {"bodies": len(volumes), "names": names, "display": list(display.values()),
            "volume": sum(gmsh.model.occ.getMass(3, tag) for tag in volumes),
            "cacheHit": events[-1]["cacheHit"], "events": events}


def child():
    source, cache, mode = sys.argv[2:5]
    gmsh.initialize(readConfigFiles=False)
    gmsh.option.setNumber("General.Terminal", 0)
    try:
        if mode == "cancelled-writer":
            original = gmsh.write
            def partial_write(path):
                if str(path).endswith("model.brep"):
                    Path(path).write_bytes(b"INTENTIONALLY INCOMPLETE BREP")
                    Path(cache, "cancelled-writer-ready").write_text(str(path))
                    time.sleep(120)
                return original(path)
            gmsh.write = partial_write
        result = run_load(source, cache)
        print("CACHE-TEST-RESULT " + json.dumps(result), flush=True)
    finally:
        gmsh.finalize()


class ModelCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.evidence = Path(tempfile.mkdtemp(prefix="thermal-model-cache-tests-", dir="/private/tmp" if sys.platform == "darwin" else None))
        gmsh.initialize(readConfigFiles=False)
        gmsh.option.setNumber("General.Terminal", 0)

    @classmethod
    def tearDownClass(cls):
        gmsh.finalize()
        print(f"model-cache evidence: {cls.evidence}", flush=True)

    def setUp(self):
        self.root = self.evidence / self._testMethodName
        self.root.mkdir()
        self.source = self.root / "assembly.step"
        self.other = self.root / "changed.step"
        self.cache = self.root / "cache"
        self.create_step(self.source, 1)
        self.create_step(self.other, 2)
        reset_model()

    def tearDown(self):
        reset_model()

    def create_step(self, destination, variant):
        reset_model()
        first = gmsh.model.occ.addBox(0, 0, 0, 0.01 * variant, 0.02, 0.03)
        second = gmsh.model.occ.addBox(0.04, 0, 0, 0.005, 0.01, 0.02)
        gmsh.model.occ.synchronize()
        gmsh.model.setEntityName(3, first, "FIXTURE_MAIN")
        gmsh.model.setEntityName(3, second, "FIXTURE_SECOND")
        gmsh.write(str(destination))

    def entries(self):
        folder = self.cache / ENTRY_DIRECTORY
        return [path for path in folder.iterdir() if path.is_dir() and len(path.name) == 64 and all(char in "0123456789abcdef" for char in path.name)]

    def spawn(self, mode="normal"):
        return subprocess.Popen([sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--child", str(self.source), str(self.cache), mode],
                                env=os.environ.copy(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def result(self, process):
        output, errors = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 0, errors + output)
        lines = [line[len("CACHE-TEST-RESULT "):] for line in output.splitlines() if line.startswith("CACHE-TEST-RESULT ")]
        self.assertEqual(len(lines), 1, output)
        return json.loads(lines[0])

    def test_cold_warm_names_units_and_atomic_pair(self):
        source_hash = hashlib.sha256(self.source.read_bytes()).hexdigest()
        cold = run_load(self.source, self.cache)
        self.assertFalse(cold["cacheHit"])
        self.assertEqual(cold["bodies"], 2)
        reset_model()
        warm = run_load(self.source, self.cache)
        self.assertTrue(warm["cacheHit"])
        self.assertEqual(warm["names"], cold["names"])
        self.assertEqual(warm["display"], cold["display"])
        self.assertAlmostEqual(warm["volume"], cold["volume"], places=15)
        entry, = self.entries()
        self.assertEqual({path.name for path in entry.iterdir()}, {"model.brep", "names.json", "manifest.json"})
        manifest = json.loads((entry / "manifest.json").read_text())
        for name, expected in manifest["files"].items():
            self.assertEqual(hashlib.sha256((entry / name).read_bytes()).hexdigest(), expected["sha256"])
        self.assertEqual(source_hash, hashlib.sha256(self.source.read_bytes()).hexdigest())
        reset_model()
        events = []
        scaled, _ = load_model(gmsh, str(self.source), str(self.cache), target_unit="MM",
                               progress_fn=lambda phase, **details: events.append({"phase": phase, **details}))
        scaled_volume = sum(gmsh.model.occ.getMass(3, tag) for tag in scaled)
        self.assertAlmostEqual(scaled_volume / cold["volume"], 1e9, delta=1e-3)
        self.assertFalse(events[-1]["cacheHit"], "A cache in metres must not be reused as millimetres.")
        self.assertEqual(len(self.entries()), 2)

    def test_concurrent_jobs_publish_once_and_reuse(self):
        first, second = self.spawn(), self.spawn()
        results = [self.result(first), self.result(second)]
        self.assertEqual(sorted(result["cacheHit"] for result in results), [False, True])
        self.assertEqual(results[0]["names"], results[1]["names"])
        self.assertEqual(len(self.entries()), 1)
        self.assertFalse(any(path.name.startswith(".tmp-") for path in (self.cache / ENTRY_DIRECTORY).iterdir()))

    def test_source_changes_invalidate_and_changes_during_read_are_rejected(self):
        first = run_load(self.source, self.cache)
        reset_model()
        shutil.copyfile(self.other, self.source)
        changed = run_load(self.source, self.cache)
        self.assertFalse(changed["cacheHit"])
        self.assertNotEqual(changed["volume"], first["volume"])
        self.assertEqual(len(self.entries()), 2)
        reset_model()
        def mutate_warm(phase, _details):
            if phase == "cache-read":
                stamp = self.source.stat().st_mtime_ns
                os.utime(self.source, ns=(stamp, stamp + 1_000_000))
        with self.assertRaisesRegex(ModelCacheError, "source STEP changed"):
            run_load(self.source, self.cache, mutate_warm)
        reset_model()
        source = self.root / "during-cold.step"
        shutil.copyfile(self.other, source)
        before = len(self.entries())
        def mutate_cold(phase, _details):
            if phase == "step-read":
                stamp = source.stat().st_mtime_ns
                os.utime(source, ns=(stamp, stamp + 1_000_000))
        with self.assertRaisesRegex(ModelCacheError, "source STEP changed"):
            run_load(source, self.cache, mutate_cold)
        self.assertEqual(len(self.entries()), before)

    def test_corrupt_pair_reparses_once_and_replaces_atomically(self):
        original = run_load(self.source, self.cache)
        entry, = self.entries()
        (entry / "model.brep").write_bytes(b"NOT A BREP")
        reset_model()
        repaired = run_load(self.source, self.cache)
        self.assertFalse(repaired["cacheHit"])
        self.assertEqual(repaired["names"], original["names"])
        self.assertEqual(sum(event["phase"] == "step-read" for event in repaired["events"]), 1)
        self.assertTrue(any(event["phase"] == "cache-read" and event.get("status") == "rejected" for event in repaired["events"]))
        reset_model()
        self.assertTrue(run_load(self.source, self.cache)["cacheHit"])

    def test_cancelled_writer_releases_lock_and_never_publishes_half_pair(self):
        process = self.spawn("cancelled-writer")
        marker = self.cache / "cancelled-writer-ready"
        try:
            deadline = time.monotonic() + 15
            while not marker.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(marker.exists(), "Cancelled-writer fixture did not reach its partial BREP write.")
            self.assertEqual(self.entries(), [])
            process.terminate()
            process.communicate(timeout=5)
            self.assertNotEqual(process.returncode, 0)
            recovered = self.result(self.spawn())
            self.assertFalse(recovered["cacheHit"])
            self.assertEqual(recovered["bodies"], 2)
            self.assertEqual(len(self.entries()), 1)
            self.assertFalse(any(path.name.startswith(".tmp-") for path in (self.cache / ENTRY_DIRECTORY).iterdir()))
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate(timeout=5)

    def test_symlinks_are_not_followed_and_legacy_pair_is_retained(self):
        outside = self.root / "outside"
        outside.mkdir()
        linked_root = self.root / "linked-cache"
        linked_root.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ModelCacheError, "symbolic link"):
            run_load(self.source, linked_root)
        self.assertEqual(list(outside.iterdir()), [])
        linked_source = self.root / "linked.step"
        linked_source.symlink_to(self.source)
        with self.assertRaisesRegex((ValueError, ModelCacheError), "regular"):
            run_load(linked_source, self.cache)
        self.cache.mkdir()
        stamp = self.source.stat()
        legacy = hashlib.sha1(f"{os.path.abspath(self.source)}|{stamp.st_size}|{stamp.st_mtime_ns}|2".encode()).hexdigest()[:16]
        legacy_brep = self.cache / f"{legacy}.brep"
        legacy_names = self.cache / f"{legacy}.names.json"
        legacy_brep.write_bytes(b"Unverified old geometry")
        legacy_names.write_text('{"names":["old"],"displayNames":["old"]}')
        cold = run_load(self.source, self.cache)
        self.assertFalse(cold["cacheHit"])
        self.assertTrue(any(event.get("status") == "legacy-unverified" for event in cold["events"]))
        self.assertEqual(legacy_brep.read_bytes(), b"Unverified old geometry")
        self.assertEqual(legacy_names.read_text(), '{"names":["old"],"displayNames":["old"]}')
        reset_model()
        entry, = self.entries()
        sentinel = outside / "sentinel.brep"
        sentinel.write_bytes(b"Do not overwrite or load this file")
        (entry / "model.brep").unlink()
        (entry / "model.brep").symlink_to(sentinel)
        repaired = run_load(self.source, self.cache)
        self.assertFalse(repaired["cacheHit"])
        self.assertEqual(sentinel.read_bytes(), b"Do not overwrite or load this file")


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--child":
        child()
    else:
        unittest.main(verbosity=2)
