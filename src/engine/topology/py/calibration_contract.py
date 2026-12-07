"""Versioned, source-bound 3D calibration carried through every reduced-model scoring stage."""
import hashlib
import json
import math
from pathlib import Path

from calibrate import calibrate


def prepare(problem, baseline, reference, source_file):
    if reference is None:
        return {"schemaVersion": 1, "mode": "uncalibrated", "dpRatio": 1.0,
                "modelSettings": {"inertia": 0.0}, "reference": None}
    if not isinstance(reference, dict) or reference.get("schemaVersion") != 1:
        raise ValueError("Unsupported 3D calibration reference version")
    source_hash = hashlib.sha256(Path(source_file).read_bytes()).hexdigest()
    if reference.get("sourceStepSha256") != source_hash:
        raise ValueError("3D calibration belongs to another source STEP")
    for field in ("inputsSha256", "specSha256", "sourceBindingSha256"):
        if len(reference.get(field, "")) != 64 or any(c not in "0123456789abcdef" for c in reference[field]):
            raise ValueError("Missing verified calibration provenance: " + field)
    if not reference.get("validationId") or not reference.get("runId"):
        raise ValueError("3D calibration needs an attributable validation run")
    targets = {name: float(reference[name]) for name in ("pressureDropPa", "maxSurfaceC")}
    if not all(math.isfinite(v) for v in targets.values()) or targets["pressureDropPa"] <= 0 or targets["maxSurfaceC"] <= problem.t_in:
        raise ValueError("3D calibration requires positive pressure loss and temperature rise")
    fitted = calibrate(problem, baseline, targets, stage="stokes", fit="maxSurfaceC")
    if fitted["warnings"] or not 0.5 <= fitted["c_h"] <= 2 or not 0.5 <= fitted["dpRatio"] <= 20:
        raise ValueError("3D calibration is outside the supported local range: " + "; ".join(fitted["warnings"]))
    result = {"schemaVersion": 1, "mode": "verified-3d-baseline", "reference": reference,
              "dpRatio": fitted["dpRatio"], "modelSettings": {"inertia": 0.0, "c_h": fitted["c_h"]},
              "fit": fitted["compare"], "scope": "same source plate and operating point; candidate geometries require independent 3D validation"}
    result["sha256"] = hashlib.sha256(json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    return result


def apply(problem, calibration):
    for key, value in calibration["modelSettings"].items():
        setattr(problem, key, value)


def corrected(values, calibration):
    return {**values, "rawPressureDropPa": values["pressureDropPa"],
            "pressureDropPa": values["pressureDropPa"] * calibration["dpRatio"]}
