"""Write a source-bound paired CAD revision into an exchange copy of its assembly."""
from contextlib import ExitStack
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform

from assembly_repair import valid
from assembly_step import inventory, read_step
from local_junction_identity import native_signature
from local_overlap_partition import _state
from owned_patch_native import read, solids
from paired_replacement import sha
from reconstruction_step import StepProducts
from reconstruction_stock import write_stock_donor
from worker_progress import progress


def occurrences(file):
    _, items, _ = inventory(read_step(str(file)))
    named = {row.path[-1].split(": ", 1)[1]: row for row in items}
    if len(named) != len(items):
        raise ValueError("STEP product names are ambiguous. Export the native candidate BREP.")
    return named


def product_ids(model):
    return [(p.root, p.representation, p.solid, p.name) for p in model.products]


def write_assembly(source, output, selected):
    with TemporaryDirectory(dir=output.parent) as work, ExitStack() as stack:
        def step(path, assembly=False):
            return StepProducts(stack.enter_context(path.open("rb")), stack, allow_placement_assemblies=assembly)

        original = step(source, True)
        replacements = []
        for product in original.products:
            if product.name not in selected:
                continue
            shape, occurrence = selected[product.name]
            location = occurrence.location.Inverted()
            local = BRepBuilderAPI_Transform(shape, location.Transformation(), True).Shape() if not location.IsIdentity() else shape
            if not all(valid(local)):
                raise ValueError("The repaired body could not be placed in its original STEP definition.")
            path = Path(work) / f"part-{len(replacements)}.step"
            write_stock_donor(local, path)
            donor = step(path)
            revision, = donor.products
            replacements.append((product, (donor, revision)))
        if len(replacements) != len(selected):
            raise ValueError("The STEP assembly does not uniquely identify both repaired products.")
        with output.open("xb") as stream:
            report = original.write(stream, replacements)
        exchanged = step(output, True)
        roots = {p.root for p, _ in replacements}
        protected = exchanged.protected_bytes(roots)
        if (original.protected_bytes(roots) != protected
                or protected != (report["protectedBytesSha256"], report["protectedRecordCount"])
                or product_ids(original) != product_ids(exchanged)):
            raise ValueError("STEP export changed records outside the repaired products.")


def export(job, _gmsh, _load, length_unit):
    source, output = Path(job["file"]), Path(job["output"])
    brep, mapping = [Path(job[key]) for key in ("brep", "regionMap")]
    for path, key in ((source, "sourceSha256"), (brep, "brepSha256"), (mapping, "regionMapSha256")):
        if sha(path) != job[key]:
            raise ValueError("A CAD export input changed before the native exchange.")
    if length_unit(str(source)) != "mm":
        raise ValueError("Assembly STEP export requires a millimetre source. Export the native candidate BREP.")
    index = json.loads(mapping.read_text())
    rows = sorted(index["bodies"], key=lambda row: row["candidateOrdinal"])
    pair = solids(read(brep))
    scope = job["scope"]
    if (index["units"] != "mm" or index["sourceSha256"] != job["sourceSha256"]
            or len(pair) != 2 or [r["candidateOrdinal"] for r in rows] != [0, 1]
            or [r["sourceBodyIndex"] for r in rows] != scope["bodyIndices"]
            or [r["region"] for r in rows] != scope["regionNames"]):
        raise ValueError("The native export map does not match the selected repair.")
    progress("cad-export-source-readback")
    original = occurrences(source)
    if len(original) != index["sourceBodyCount"]:
        raise ValueError("The source STEP occurrence count changed.")
    selected = {}
    for shape, row in zip(pair, rows, strict=True):
        name = row["sourceCadName"]
        occurrence = original.get(name)
        if (name in selected or occurrence is None or native_signature(occurrence.shape) != row["sourceSignature"]
                or native_signature(shape) != row["candidateSignature"] or not all(valid(shape))):
            raise ValueError(f"The exact native replacement could not be matched to STEP product '{name}'.")
        selected[name] = (shape, occurrence)
    progress("cad-export-writing-step")
    write_assembly(source, output, selected)
    progress("cad-export-step-readback")
    exchanged = occurrences(output)
    if original.keys() != exchanged.keys() or any((old.path, old.placement) != (exchanged[name].path, exchanged[name].placement)
                                                  for name, old in original.items()):
        raise ValueError("A STEP assembly occurrence or placement changed after export.")
    converted = [exchanged[name].shape for name in selected]
    checks = [valid(shape) for shape in converted]
    if not all(standard for standard, _ in checks):
        raise ValueError("A repaired STEP solid failed standard readback. Export the native candidate BREP.")
    points = job.get("positiveGapPointsMm", [])
    if len(points) > 256 or any(len(p) != 3 or not all(map(math.isfinite, p)) for p in points):
        raise ValueError("Invalid positive-gap witnesses for CAD export.")
    if any(_state(shape, point) != "TopAbs_OUT" for point in points for shape in [*pair, *converted]):
        raise ValueError("The STEP export did not preserve a recorded positive gap. Review the native candidate BREP.")
    return {"sha256": sha(output), "bodies": len(exchanged), "exact": all(exact for _, exact in checks),
            "positiveGapWitnesses": len(points)}
