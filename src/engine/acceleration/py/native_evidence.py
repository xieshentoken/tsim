"""Recheck sealed native Cases before accepting external training manifests."""
from pathlib import Path
import hashlib
import json
import re


def physical_parameters(spec):
    values = {}
    def visit(value, path):
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            values[path] = value
        elif isinstance(value, (dict, list)):
            items = value.items() if isinstance(value, dict) else enumerate(value)
            for key, item in items:
                visit(item, path + "/" + str(key).replace("~", "~0").replace("/", "~1"))
    visit(spec.get("heatSources", []), "/heatSources")
    for index, boundary in enumerate(spec.get("boundaries", [])):
        visit(boundary["condition"], f"/boundaries/{index}/condition")
    return values


def native_field(text, name, count):
    plain = re.sub(r"/\*[\s\S]*?\*/|//[^\n]*", " ", text)
    header = re.search(r"\bFoamFile\s*\{([^}]+)\}", plain)
    components = 3 if name == "U" else 1
    kind = "Vector" if components == 3 else "Scalar"
    if (not header or not re.search(r"\bformat\s+ascii\s*;", header[1])
            or not re.search(rf'\bobject\s+"?{name}"?\s*;', header[1])
            or not re.search(rf"\bclass\s+vol{kind}Field\s*;", header[1])):
        raise ValueError("Native training fields require matching ASCII headers.")
    spans = re.findall(r"\binternalField\s+([^;]+);", plain)
    dimensions = re.search(r"\bdimensions\s+(\[[^]]+\])\s*;", plain)
    if len(spans) != 1 or not dimensions:
        raise ValueError("Incomplete native training field.")
    definition = spans[0].strip()
    uniform = re.fullmatch(r"uniform\s+([\s\S]+)", definition)
    if uniform:
        tokens = re.sub(r"[()]", " ", uniform[1]).split()
        if len(tokens) != components:
            raise ValueError("Invalid uniform native training field.")
        values = [float(x) for x in tokens] * count
    else:
        match = re.fullmatch(r"nonuniform\s+List<(scalar|vector)>\s+(\d+)\s*\(([\s\S]*)\)", definition)
        if not match or match[1] != ("vector" if components == 3 else "scalar") or int(match[2]) != count:
            raise ValueError("Invalid native training field cell count/type.")
        values = [float(x) for x in re.sub(r"[()]", " ", match[3]).split()]
        if len(values) != count * components:
            raise ValueError("Incomplete native training field values.")
    return {"components": components, "dimensions": " ".join(dimensions[1].split()), "values": values}


def verify_native(sample, root, max_bytes):
    """No annotation is allowed to replace the input seal, run, or actual labels."""
    root = Path(root).absolute()
    if root.resolve(strict=True) != root or not root.is_dir():
        raise ValueError("Native Case evidence must be an unlinked directory.")
    total, counted = 0, set()
    def raw(relative):
        nonlocal total
        file = root / relative
        if file.resolve(strict=True) != file or not file.is_file():
            raise ValueError("Native Case evidence contains a linked or missing file.")
        if file not in counted:
            total += file.stat().st_size
            counted.add(file)
        if total > max_bytes:
            raise ValueError("Training native evidence exceeds maxDatasetBytes.")
        return file.read_bytes()
    def record(relative):
        return json.loads(raw(relative))
    provenance = sample["provenance"]
    meta = record(".thermal/case.json")
    if sample["parameters"] != physical_parameters(meta["spec"]):
        raise ValueError("Snapshot parameters differ from the sealed native Case physical parameters.")
    seal, run = record(".thermal/run-inputs.json"), record(".thermal/run.json")
    if (seal.get("schemaVersion") != 1 or seal.get("runId") != provenance.get("runId")
            or seal.get("inputsHash") != provenance.get("caseInputsHash")
            or run.get("runId") != provenance.get("runId") or run.get("iterations") != provenance.get("iteration")
            or run.get("state") != "converged"):
        raise ValueError("Native launch seal/run differs from snapshot provenance.")
    digest = hashlib.sha256()
    def update(value):
        digest.update(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())
    def walk(base):
        for file in sorted(base.iterdir()):
            if file.is_symlink():
                raise ValueError("Native evidence cannot contain links.")
            if file.is_dir():
                yield from walk(file)
            else:
                yield file
    for folder in ("system", "constant", "0", "0.orig"):
        base = root / folder
        if not base.is_dir() or base.resolve(strict=True) != base:
            raise ValueError("Native sealed input directory is absent or linked.")
        for file in walk(base):
            if file.is_symlink():
                raise ValueError("Native evidence cannot contain links.")
            if file.is_file():
                relative = file.relative_to(root).as_posix()
                data = raw(relative)
                update([relative, len(data), hashlib.sha256(data).hexdigest()])
    for name in ("case.json", "mesh.json", "initialization.json", "dataset-context.json", "cad-source.json"):
        file = root / ".thermal" / name
        if file.exists() or name in ("case.json", "mesh.json"):
            update([name, hashlib.sha256(raw(f".thermal/{name}")).hexdigest()])
    if digest.hexdigest() != seal["inputsHash"]:
        raise ValueError("Native Case inputs differ from their pre-launch seal.")
    mesh = hashlib.sha256()
    names = ["", *[r["name"] for r in sample["regions"]]]
    files = []
    for name in names:
        base = root / "constant" / name / "polyMesh"
        if not base.exists() and not name:
            continue
        files.extend(file for file in base.iterdir() if file.is_file())
    for file in sorted(files):
        relative = file.relative_to(root).as_posix()
        mesh.update(relative.encode()); mesh.update(raw(relative))
    if mesh.hexdigest() != provenance["meshHash"]:
        raise ValueError("Native mesh differs from snapshot provenance.")
    final_times = [file.name for file in root.iterdir() if file.is_dir() and re.fullmatch(r"\d+(?:\.\d*)?(?:e[+-]?\d+)?", file.name, re.I) and float(file.name) == provenance["iteration"]]
    if len(final_times) != 1:
        raise ValueError("Native final field directory is absent or ambiguous.")
    iteration = final_times[0]
    native_regions = []
    known_fields = {"T", "U", "p", "p_rgh", "h", "rho", "k", "omega", "nut", "alphat"}
    for region in sorted(sample["regions"], key=lambda region: region["name"]):
        native_region = {"name": region["name"], "fields": {}}
        present = {file.name for file in (root / iteration / region["name"]).iterdir() if file.name in known_fields}
        if present != set(region["fields"]):
            raise ValueError("Snapshot field contract differs from the native numerical fields.")
        for name, field in sorted(region["fields"].items()):
            actual = native_field(raw(f"{iteration}/{region['name']}/{name}").decode(), name, region["cellCount"])
            native_region["fields"][name] = actual
            if actual != field:
                raise ValueError("Snapshot labels differ from the native numerical fields.")
        native_regions.append(native_region)
    content = {"meshHash": provenance["meshHash"], "regions": native_regions}
    fingerprint = hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    return total, fingerprint
