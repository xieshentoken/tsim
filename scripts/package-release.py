#!/usr/bin/env python3
"""Package a reviewed inventory of source and native macOS desktop files.

The inventory uses sha256sum format with paths relative to the application.
Build with npm run build:app and save the release acceptance record first.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tarfile
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
ROOT_FILES = {
    "README.md", "requirements.md", "package.json", "package-lock.json", ".npmrc", ".gitignore",
    "tsconfig.json", "tsconfig.registry-integration.json", "启动应用.command", "终止应用.command", "重启应用.command",
}
DIRECTORIES = {"src", "scripts", "skills", "examples", "tutorials", "docs", "schemas", "dist"}
REQUIRED = {
    "dist/app/main.mjs", "dist/app/renderer/app.js", "dist/app/renderer/app-icon.icns", "dist/app/preload.cjs",
    "dist/app/computer-use/assets.json", "dist/app/computer-use/pi-computer-use.app/Contents/MacOS/bridge",
    "dist/app/cad-runtime/contact_facet_probe.py", "dist/app/cad-runtime/contact_void_segments.py",
    "dist/app/cad-runtime/native_material_points.cpp", "dist/app/cad-runtime/native_material_ownership.py",
    "dist/app/cad-runtime/local_junction_repair.py", "dist/app/cad-runtime/local_junction_transfinite.py",
    "dist/app/cad-runtime/cad_junction_graft.py", "dist/app/cad-runtime/local_junction_approximation.py",
    "dist/app/cad-runtime/source_shell_identity.py", "dist/app/cad-runtime/source_shell_partition.py",
    "dist/app/cad-runtime/source_shell_witnesses.py", "dist/app/cad-runtime/local_junction_pcurves.py",
    "dist/app/cad-runtime/two_solid_ownership.py",
    "dist/app/cad-runtime/owned_patch_proof.py", "dist/app/cad-runtime/owned_patch_native.py", "dist/app/cad-runtime/owned_box_enclosure.py", "dist/app/cad-runtime/cad_two_solid_graft.py",
    "dist/app/cad-runtime/analytic_support_evidence.py",
    "dist/app/cad-runtime/reconstruction_ruled_cylinder.py",
    "dist/app/cad-runtime/reconstruction_terminal_isocurve.py",
    "dist/app/cad-runtime/reconstruction_plane_boundary.py",
    "dist/app/cad-runtime/contact_planar_map.py", "dist/app/cad-runtime/contact_native_faces.cpp",
    "dist/app/cad-runtime/contact_curved_map.py", "dist/app/cad-runtime/contact_curved_patch.py",
    "dist/app/cad-runtime/contact_bernstein.py", "dist/app/cad-runtime/contact_graph_trim.py",
    "dist/app/cad-runtime/contact_graph_void.py", "dist/app/cad-runtime/contact_polygon.py",
    "dist/app/cad-runtime/contact_source_surface.py",
    "dist/app/cad-runtime/contact_coaxial.py",
    *("dist/app/spreader-runtime/spreader/py/" + name + ".py" for name in ("acceptance", "conduction", "designs", "law", "setup", "spreader")),
    "dist/app/spreader-runtime/topology/py/mma.py",
    *("dist/app/spreader-runtime/examples/" + name + ".json" for name in
      ("gan-welded-insert", "compact-welded-inserts", "single-die-layers", "single-die-layered-insert")),
    "docs/data-contracts.md", "qa/acceptance.json", "package.json", "package-lock.json", "启动应用.command",
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def input_files(inventory):
    files = {}
    for line in inventory.read_text().splitlines():
        match = re.fullmatch(r"([a-f0-9]{64})  (.+)", line)
        if not match:
            raise ValueError("Invalid sha256sum inventory line")
        expected, name = match.groups()
        path = Path(name)
        if name in files or path.is_absolute() or name != path.as_posix() or ".." in path.parts:
            raise ValueError(f"Invalid or repeated release path: {name}")
        if name not in ROOT_FILES and name != "qa/acceptance.json":
            if path.parts[0] not in DIRECTORIES or any(part.startswith(".") or part in ("node_modules", "__pycache__") for part in path.parts):
                raise ValueError(f"Unexpected release path: {name}")
        source = ROOT / name
        if source.resolve() != source or not source.is_file() or sha(source.read_bytes()) != expected:
            raise ValueError(f"Release file differs from reviewed inventory: {name}")
        files[name] = expected
    if missing := REQUIRED.difference(files):
        raise ValueError(f"Incomplete desktop release: {sorted(missing)}")
    return files


def add_bytes(archive, name, data, mode=0o644):
    item = tarfile.TarInfo(f"thermal-sim-app/{name}")
    item.size, item.mode, item.mtime = len(data), mode, 0
    archive.addfile(item, io.BytesIO(data))


def package(inventory, destination):
    files = input_files(inventory)
    version = json.loads((ROOT / "package.json").read_text())["version"]
    lock = json.loads((ROOT / "package-lock.json").read_text())
    acceptance = json.loads((ROOT / "qa/acceptance.json").read_text())
    if version != lock["version"] or version != lock["packages"][""]["version"] or version != acceptance["version"]:
        raise ValueError("Release, dependency lock and acceptance versions differ")
    release = (json.dumps({"name": "thermal-sim-app", "version": version, "platform": "darwin",
                           "arch": acceptance["arch"], "acceptance": "qa/acceptance.json",
                           "runtimeIncluded": False, "dependenciesIncluded": False}, indent=2) + "\n").encode()
    hashes = {**files, "RELEASE.json": sha(release)}
    manifest = "".join(f"{value}  {name}\n" for name, value in sorted(hashes.items())).encode()
    destination = destination.resolve()
    checksum = destination.with_name(destination.name + ".sha256")
    if destination.exists() or checksum.exists():
        raise FileExistsError("Choose a new release filename")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as temp:
        bundle = Path(temp) / "release.tar.gz"
        with tarfile.open(bundle, "w:gz", compresslevel=6) as archive:
            for name, expected in sorted(files.items()):
                source = ROOT / name
                data = source.read_bytes()
                if sha(data) != expected:
                    raise ValueError(f"Input changed during packaging: {name}")
                add_bytes(archive, name, data, 0o755 if source.stat().st_mode & 0o111 else 0o644)
            add_bytes(archive, "RELEASE.json", release)
            add_bytes(archive, "MANIFEST.sha256", manifest)
        with tarfile.open(bundle) as archive:
            expected = {**hashes, "MANIFEST.sha256": sha(manifest)}
            for item in archive:
                name = item.name.removeprefix("thermal-sim-app/")
                if not item.isfile() or sha(archive.extractfile(item).read()) != expected.pop(name):
                    raise ValueError(f"Archive verification failed: {name}")
            if expected:
                raise ValueError("Archive verification found missing files")
        value = sha(bundle.read_bytes())
        digest_file = Path(temp) / "checksum"
        digest_file.write_text(f"{value}  {destination.name}\n")
        os.link(bundle, destination)
        try:
            os.link(digest_file, checksum)
        except OSError:
            destination.unlink()
            raise
    print(f"{version}  {value}  {destination}")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--inventory", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    args = cli.parse_args()
    package(args.inventory, args.output)
