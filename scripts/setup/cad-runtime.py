#!/usr/bin/env python3
"""Install pinned OCP wheels into the app home, without modifying its Python environment."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import tempfile
import urllib.request
import zipfile


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def fetch(wheel, cache, offline):
    target = cache / wheel["filename"]
    if target.exists():
        if target.stat().st_size != wheel["bytes"] or digest(target) != wheel["sha256"]:
            raise ValueError(f"Cached wheel failed its pinned checksum: {target}")
        return target
    if offline:
        raise ValueError(f"Offline CAD setup needs the verified wheel: {target}")
    if not wheel["url"].startswith("https://files.pythonhosted.org/"):
        raise ValueError("CAD wheel URL is not the pinned PyPI distribution host")
    cache.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=cache, prefix="ocp-", suffix=".part", delete=False) as output:
            temporary = Path(output.name)
            count = 0
            with urllib.request.urlopen(wheel["url"], timeout=60) as response:
                if not response.url.startswith("https://files.pythonhosted.org/"):
                    raise ValueError("Unexpected CAD wheel download redirect")
                while True:
                    data = response.read(1024 * 1024)
                    if not data:
                        break
                    count += len(data)
                    if count > wheel["bytes"]:
                        raise ValueError("CAD wheel exceeds its pinned size")
                    output.write(data)
        if count != wheel["bytes"] or digest(temporary) != wheel["sha256"]:
            raise ValueError("Downloaded CAD wheel failed its pinned size or checksum")
        os.replace(temporary, target)
        return target
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def extract(wheel, destination):
    with zipfile.ZipFile(wheel) as archive:
        entries = archive.infolist()
        if len(entries) > 8192 or sum(entry.file_size for entry in entries) > 512 * 1024 * 1024:
            raise ValueError("CAD wheel exceeds extraction limits")
        for entry in entries:
            relative = PurePosixPath(entry.filename)
            mode = entry.external_attr >> 16
            if (relative.is_absolute() or ".." in relative.parts or "\\" in entry.filename
                    or not relative.parts or stat.S_ISLNK(mode)):
                raise ValueError("CAD wheel contains an unsafe member")
            target = destination.joinpath(*relative.parts)
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)
            target.chmod(0o755 if mode & 0o111 else 0o644)


def verify(python, site_packages, expected):
    code = """
import sys, json, importlib.metadata
sys.path.insert(0, sys.argv[1])
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepCheck import BRepCheck_Analyzer
version = importlib.metadata.version('cadquery-ocp-novtk')
proxy = importlib.metadata.version('cadquery-ocp-proxy')
assert version == sys.argv[2] and proxy == version, 'OCP dependency version differs'
assert BRepCheck_Analyzer(BRepPrimAPI_MakeBox(1., 2., 3.).Shape(), True, False, True).IsValid(), 'Native exact geometry check failed'
print(json.dumps({'version':version,'python':list(sys.version_info[:2]),'exactCheck':True}))
"""
    result = subprocess.run([str(python), "-I", "-B", "-c", code, str(site_packages), expected],
                            capture_output=True, text=True, timeout=60, check=True)
    return json.loads(result.stdout)


def install(home, python=None, offline=False, verify_only=False):
    home = Path(home).resolve()
    python = Path(python).resolve() if python else home / "runtime/python/bin/python3"
    lock = json.loads(Path(__file__).with_name("cad-runtime-lock.json").read_text())
    platform_code = "import sys,platform,json; print(json.dumps([list(sys.version_info[:2]),sys.platform,platform.machine()]))"
    py_version, system, machine = json.loads(subprocess.check_output(
        [str(python), "-I", "-B", "-c", platform_code], text=True, timeout=15))
    if py_version != lock["python"]:
        raise ValueError(f"CAD runtime requires Python {lock['python']}; configured worker uses {py_version}")
    key = system + "-" + machine
    if key not in lock["wheels"]:
        raise ValueError(f"No pinned CAD runtime for {key}")
    wheels = [lock["wheels"][key], lock["wheels"]["proxy"]]
    root = home / "runtime/ocp"
    directory = f"{lock['version']}-cp312-{key}"
    manifest = {"schemaVersion": 1, "version": lock["version"], "python": py_version,
                "platform": key, "sitePackages": directory + "/python",
                "wheels": [{"filename": row["filename"], "sha256": row["sha256"]} for row in wheels]}
    target = root / directory
    manifest_path = root / "runtime.json"
    if manifest_path.exists():
        if json.loads(manifest_path.read_text()) != manifest:
            raise ValueError("Existing CAD runtime differs from this release; preserve it and migrate explicitly")
        return {"home": str(home), "installed": False, **verify(python, target / "python", lock["version"])}
    if verify_only:
        raise ValueError("The application CAD runtime has not been installed")
    if target.exists():
        raise ValueError("CAD runtime target exists without its activation manifest; inspect it before retrying")
    downloads = [fetch(row, home / "cache/downloads", offline) for row in wheels]
    root.mkdir(parents=True, exist_ok=True)
    lock_dir = root / ".install-lock"
    try:
        lock_dir.mkdir()
    except FileExistsError:
        raise ValueError("Another CAD runtime installation is active; inspect its lock before retrying") from None
    stage = Path(tempfile.mkdtemp(prefix=".stage-", dir=root))
    published = False
    try:
        site_packages = stage / "python"
        site_packages.mkdir()
        for wheel in downloads:
            extract(wheel, site_packages)
        check = verify(python, site_packages, lock["version"])
        if target.exists() or manifest_path.exists():
            raise ValueError("CAD runtime changed during installation")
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
    parser.add_argument("--python", help="Compatible CAD worker Python for an isolated installation")
    parser.add_argument("--offline", action="store_true", help="Only use hash-verified cached wheels")
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    print(json.dumps(install(args.home, args.python, args.offline, args.verify_only)))
