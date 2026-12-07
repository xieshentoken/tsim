"""Read-only native validity control using an independently reopened, unedited exchange."""

import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.Standard import Standard_Failure

from assembly_step import inventory, read_step
from cad_validity import MAX_FACES, MAX_ISSUES, MAX_RELATIONS, inspect_body
from worker_progress import progress


METHOD = "independent-default-ap214-no-edit"
REFERENCE = "independent-step-occurrence-face-edge-1-based"
MAX_REPORTED_FACES = 32
MAX_WORST_RELATIONS = 8
_ERRORS = (ImportError, OSError, RuntimeError, ValueError, TypeError, Standard_Failure)


def _summary(details):
    return {
        **{key: details[key] for key in ("standard", "exact", "faceCount", "edgeCount", "failedFacesObserved",
                                         "relationsScanned", "coverage")},
        "failedFaceIndices": [row["faceIndex"] for row in details["faces"][:MAX_REPORTED_FACES]],
    }


def _worst(details, prefix):
    measured = [
        {f"{prefix}FaceIndex": face["faceIndex"], f"{prefix}EdgeIndex": edge["edgeIndex"],
         "toleranceMm": edge["toleranceMm"],
         **{key: edge["deviation"][key] for key in ("maxDeviationMm", "parameter", "pointMm")}}
        for face in details["faces"] for edge in face["edges"] if "deviation" in edge
    ]
    return sorted(measured, key=lambda row: (-row["maxDeviationMm"], row[f"{prefix}FaceIndex"],
                                             row[f"{prefix}EdgeIndex"]))[:MAX_WORST_RELATIONS]


def _readback(shape, path, row, budget):
    # Match production's ordinary AP214 publication representation without
    # reconstruction, tolerance adjustment or sharing the original TShapes.
    from reconstruction_stock import write_stock_donor

    index = row["bodyIndex"]
    progress("cad-validity-default-step-write", bodyIndex=index)
    copy = BRepBuilderAPI_Copy(shape, True, False)
    if not copy.IsDone() or copy.Shape().IsNull():
        raise ValueError("Could not isolate an unedited copy of the source occurrence.")
    write_stock_donor(copy.Shape(), path)
    with path.open("rb") as donor:
        checksum = hashlib.file_digest(donor, "sha256").hexdigest()
    row.update(stepSha256=checksum, stepSizeBytes=path.stat().st_size)
    progress("cad-validity-default-step-readback", bodyIndex=index)
    _, received, _ = inventory(read_step(str(path)))
    if len(received) != 1:
        raise ValueError("The independent default STEP reader did not return exactly one solid.")
    progress("cad-validity-default-step-detail", bodyIndex=index)
    details = inspect_body(received[0].shape, "geometry", budget)
    return _summary(details), _worst(details, "readback")


def compare_default_step(result, instances, selected, directory):
    """Return a bounded occurrence-level report, without asserting source edge correspondence."""
    destination = Path(directory) if isinstance(directory, str) and directory else None
    rows = []
    budget = {"faces": MAX_FACES, "relations": MAX_RELATIONS, "issues": MAX_ISSUES}
    for original, (position, _) in zip(result["bodies"], selected, strict=True):
        row = {"bodyIndex": original["bodyIndex"], "status": "not-verified",
               "original": _summary(original), "worstOriginalEdges": _worst(original, "source")}
        try:
            if destination is None or not destination.is_absolute() or destination.is_symlink() or not destination.is_dir():
                raise ValueError("The worker does not have a private temporary STEP comparison directory.")
            with TemporaryDirectory(prefix="occurrence-", dir=destination) as folder:
                compared, worst = _readback(instances[position].shape, Path(folder) / "baseline.step", row, budget)
            row.update(status="compared", readback=compared, worstReadbackEdges=worst)
        except _ERRORS as error:
            row["reason"] = (str(error).strip() or type(error).__name__)[:512]
        rows.append(row)
    return {"method": METHOD, "readbackReference": REFERENCE, "bodies": rows}
