"""Volume-weighted multi-field POD with affine lifting and parametric coefficients."""
import numpy as np
from common import (applicability, base_model, grid_fingerprint, identity, layout_for,
                    pack_prediction, parameters, vector, event)


def features(p, degree):
    p = np.atleast_2d(p)
    result = [np.ones((p.shape[0], 1)), p]
    if degree == 2:
        result += [(p[:, i] * p[:, j])[:, None] for i in range(p.shape[1]) for j in range(i, p.shape[1])]
    return np.concatenate(result, axis=1)


def train(manifest, samples):
    model = base_model(manifest, samples)
    grid = grid_fingerprint(samples[0])
    if any(grid_fingerprint(s) != grid or identity(s, "meshHash") != identity(samples[0], "meshHash") for s in samples):
        raise ValueError("POD requires identical mesh identity, regions, cell ordering, centers and volumes.")
    model.update({"layout": layout_for(samples[0], manifest["fieldNames"]), "meshHash": identity(samples[0], "meshHash"),
                  "gridFingerprint": grid, "architecture": "volume-weighted-pod-parametric-v1"})
    options = manifest.get("options", {})
    working_bytes = int(options.get("maxWorkingBytes", 2 * 1024 ** 3))
    if working_bytes < 1024 or len(samples) * model["layout"][-1]["stop"] * 8 * 6 > working_bytes:
        raise ValueError("POD matrix estimate exceeds maxWorkingBytes; reduce snapshot fields/count or explicitly raise the numeric budget.")
    degree = int(options.get("regressionDegree", 1))
    if degree not in (1, 2):
        raise ValueError("POD regressionDegree must be 1 or 2.")
    retention = float(options.get("energyRetention", 0.9999))
    if not 0 < retention <= 1:
        raise ValueError("energyRetention must be in (0,1].")
    x = np.stack([vector(s, model["layout"], model["reference"]) for s in samples])
    mean = np.mean(x, axis=0)
    weights = np.empty(x.shape[1])
    regions = {r["name"]: r for r in samples[0]["regions"]}
    field_scales = {}
    for block in model["layout"]:
        a, b = block["start"], block["stop"]
        scale = float(options.get("fieldScales", {}).get(block["field"], max(float(np.std(x[:, a:b])), 1e-6)))
        if not np.isfinite(scale) or scale <= 0:
            raise ValueError("Field scales must be finite and positive.")
        volume = np.repeat(regions[block["region"]]["volumesM3"], block["components"])
        weights[a:b] = np.sqrt(volume / np.sum(volume)) / scale
        field_scales[block["region"] + "/" + block["field"]] = scale
    event("pod-svd", samples=len(samples), unknowns=x.shape[1])
    # Tall matrices use the method of snapshots, avoiding an N-by-N covariance.
    weighted = ((x - mean) * weights).T
    u, singular, _ = np.linalg.svd(weighted, full_matrices=False)
    energy = singular ** 2
    significant = int(np.sum(singular > (singular[0] * 1e-11 if len(singular) and singular[0] else 0)))
    required = 0 if energy.sum() == 0 else int(np.searchsorted(np.cumsum(energy) / energy.sum(), retention) + 1)
    maximum = int(options.get("maxModes", min(len(samples) - 1, 128)))
    if maximum < 0 or maximum > 4096:
        raise ValueError("maxModes must be between 0 and 4096.")
    modes = min(required, maximum, significant)
    basis = u[:, :modes] / weights[:, None]
    coefficients = ((x - mean) * weights) @ u[:, :modes]
    p = np.stack([parameters(s, model["parameterNames"]) for s in samples])
    p_mean, p_scale = p.mean(axis=0), p.std(axis=0)
    p_scale[p_scale < 1e-12] = 1
    design = features((p - p_mean) / p_scale, degree)
    ridge = float(options.get("ridge", 1e-10))
    if not np.isfinite(ridge) or ridge < 0:
        raise ValueError("ridge must be finite and nonnegative.")
    regularizer = np.eye(design.shape[1]) * ridge
    regularizer[0, 0] = 0
    regression = np.linalg.lstsq(np.vstack([design, np.sqrt(regularizer)]),
                                 np.vstack([coefficients, np.zeros((design.shape[1], modes))]), rcond=None)[0]
    model.update({"modes": modes, "regressionDegree": degree, "retainedEnergy": float(energy[:modes].sum() / energy.sum()) if energy.sum() else 1,
                  "requestedEnergyRetention": retention, "fieldScales": field_scales,
                  "limitations": ["Same mesh and cell ordering only.", "Field prediction is an initial guess; complete CFD verification is required.",
                                  "Coefficient regression is nonintrusive; this is not a projected coupled Navier-Stokes solver."]})
    return model, {"mean": mean, "basis": basis, "regression": regression, "parameterMean": p_mean, "parameterScale": p_scale,
                   "volumeWeights": weights, "singularValues": singular}


def reasons(sample, model):
    result = applicability(sample, model)
    if identity(sample, "meshHash") != model["meshHash"] or grid_fingerprint(sample) != model["gridFingerprint"]:
        result.append("POD mesh identity or cell ordering differs; no implicit cross-mesh projection is allowed.")
    return result


def infer(sample, model, arrays, sha):
    p = (parameters(sample, model["parameterNames"]) - arrays["parameterMean"]) / arrays["parameterScale"]
    coefficients = features(p, model["regressionDegree"]) @ arrays["regression"]
    values = arrays["mean"] + arrays["basis"] @ coefficients[0]
    return pack_prediction(sample, model, values, sha)
