#!/usr/bin/env python3
"""Install the pinned NumPy and SciPy wheels for the topology optimiser into the app home.

Separate from the OCP runtime (runtime/ocp), whose activation manifest must not change: this one
lives in runtime/numeric/<numpy>-<scipy>-cp312-<platform>/python with its own runtime.json. The
download, checksum and extraction rules are the CAD installer's (cad-runtime.py).
"""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

_spec = importlib.util.spec_from_file_location("cad_runtime", Path(__file__).with_name("cad-runtime.py"))
cad_runtime = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cad_runtime)

PACKAGES = ("numpy", "scipy")


def verify(python, site_packages, versions):
    code = """
import sys, json, importlib.metadata
sys.path.insert(0, sys.argv[1])
import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import splu
expected = json.loads(sys.argv[2])
for name, version in expected.items():
    assert importlib.metadata.version(name) == version, name + ' version differs'
    module = __import__(name)
    assert module.__file__.startswith(sys.argv[1]), name + ' was not loaded from the pinned runtime'
a = sp.csc_matrix(np.array([[4.0, 1.0], [2.0, 3.0]]))
lu = splu(a)
x, xt = lu.solve(np.array([1.0, 2.0])), lu.solve(np.array([1.0, 2.0]), trans='T')
assert np.allclose(a @ x, [1, 2]) and np.allclose(a.T @ xt, [1, 2]), 'sparse LU check failed'
print(json.dumps({'versions': expected, 'python': list(sys.version_info[:2]), 'sparseCheck': True}))
"""
    result = subprocess.run([str(python), "-I", "-B", "-c", code, str(site_packages), json.dumps(versions)],
                            capture_output=True, text=True, timeout=120, check=True)
    return json.loads(result.stdout)


def install(home, python=None, offline=False, verify_only=False):
    home = Path(home).resolve()
    python = Path(python).resolve() if python else home / "runtime/python/bin/python3"
    lock = json.loads(Path(__file__).with_name("numeric-runtime-lock.json").read_text())
    platform_code = "import sys,platform,json; print(json.dumps([list(sys.version_info[:2]),sys.platform,platform.machine()]))"
    py_version, system, machine = json.loads(subprocess.check_output(
        [str(python), "-I", "-B", "-c", platform_code], text=True, timeout=15))
    if py_version != lock["python"]:
        raise ValueError(f"Numeric runtime requires Python {lock['python']}; configured worker uses {py_version}")
    key = system + "-" + machine
    versions = {name: lock["packages"][name]["version"] for name in PACKAGES}
    if any(key not in lock["packages"][name]["wheels"] for name in PACKAGES):
        raise ValueError(f"No pinned numeric runtime for {key}")
    wheels = [lock["packages"][name]["wheels"][key] for name in PACKAGES]
    root = home / "runtime/numeric"
    directory = f"numpy-{versions['numpy']}-scipy-{versions['scipy']}-cp312-{key}"
    manifest = {"schemaVersion": 1, "versions": versions, "python": py_version, "platform": key,
                "sitePackages": directory + "/python",
                "wheels": [{"filename": row["filename"], "sha256": row["sha256"]} for row in wheels]}
    target = root / directory
    manifest_path = root / "runtime.json"
    if manifest_path.exists():
        if json.loads(manifest_path.read_text()) != manifest:
            raise ValueError("Existing numeric runtime differs from this release; preserve it and migrate explicitly")
        return {"home": str(home), "installed": False, **verify(python, target / "python", versions)}
    if verify_only:
        raise ValueError("The application numeric runtime has not been installed")
    if target.exists():
        raise ValueError("Numeric runtime target exists without its activation manifest; inspect it before retrying")
    downloads = [cad_runtime.fetch(row, home / "cache/downloads", offline) for row in wheels]
    root.mkdir(parents=True, exist_ok=True)
    lock_dir = root / ".install-lock"
    try:
        lock_dir.mkdir()
    except FileExistsError:
        raise ValueError("Another numeric runtime installation is active; inspect its lock before retrying") from None
    stage = Path(tempfile.mkdtemp(prefix=".stage-", dir=root))
    published = False
    try:
        site_packages = stage / "python"
        site_packages.mkdir()
        for wheel in downloads:
            cad_runtime.extract(wheel, site_packages)
        check = verify(python, site_packages, versions)
        if target.exists() or manifest_path.exists():
            raise ValueError("Numeric runtime changed during installation")
        stage.rename(target)
        published = True
        temporary_manifest = root / ".runtime.json.part"
        with temporary_manifest.open("x") as output:
            json.dump(manifest, output, indent=2)
            output.write("\n")
        temporary_manifest.replace(manifest_path)
        return {"home": str(home), "installed": True, **check}
    finally:
        if not published:
            shutil.rmtree(stage)
        lock_dir.rmdir()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("home", help="ThermalSim application home")
    parser.add_argument("--python", help="Compatible worker Python for an isolated installation")
    parser.add_argument("--offline", action="store_true", help="Only use hash-verified cached wheels")
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    print(json.dumps(install(args.home, args.python, args.offline, args.verify_only)))
