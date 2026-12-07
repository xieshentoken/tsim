"""Calibration of the reduced model against the verified 3D baseline (docs/topology-optimisation.md §6).

- Stokes-Brinkman stage: a pressure-drop ratio r = dp_3D / dp_model (applied to limits; the flow
  pattern stays physical) and the floor heat-transfer factor c_h, fitted to the 3D temperature
  quantity (avgSurfaceC or maxSurfaceC).
- Inertial stage: the eddy viscosity nu_t, fitted to the 3D pressure drop, then c_h.

The quantities not fitted are predicted and compared with 3D, as a check of the model's fidelity.
Factors outside [0.5, 2] are flagged: the reduced model is then a poor picture of this plate.
"""
import copy
import math

import numpy as np
from scipy.optimize import brentq

from model2d import Model

TEMPERATURES = ("avgSurfaceC", "maxSurfaceC", "coolantOutC")


def _evaluate(pb, rho, c_h=None, eddy=None, inertia=None):
    p = copy.copy(pb)
    if c_h is not None:
        p.c_h = c_h
    if eddy is not None:
        p.eddy_viscosity = eddy
    if inertia is not None:
        p.inertia = inertia
    return Model(p).evaluate(rho)["values"]


def _fit_c_h(pb, rho, quantity, target, **kw):
    f = lambda c: _evaluate(pb, rho, c_h=c, **kw)[quantity] - target
    lo, hi = 0.05, 20.0
    flo, fhi = f(lo), f(hi)
    if flo * fhi > 0:
        return None, (lo if abs(flo) < abs(fhi) else hi)
    return brentq(f, lo, hi, xtol=1e-10, rtol=1e-10), None


def calibrate(pb, rho, targets, stage="stokes", fit="avgSurfaceC"):
    """targets: 3D values, e.g. {"pressureDropPa", "avgSurfaceC", "maxSurfaceC", "coolantOutC"}."""
    if "pressureDropPa" not in targets or fit not in targets:
        raise ValueError(f"the 3D baseline must give pressureDropPa and {fit}")
    out = {"stage": stage, "fit": fit, "warnings": []}
    if stage == "stokes":
        base = _evaluate(pb, rho, inertia=0.0)
        out["dpRatio"] = targets["pressureDropPa"] / base["pressureDropPa"]
        c_h, edge = _fit_c_h(pb, rho, fit, targets[fit], inertia=0.0)
        kw = {"inertia": 0.0}
        out["eddyViscosity"] = 0.0
    elif stage == "inertial":
        nu = pb.fluid.viscosity / pb.fluid.density
        f = lambda log_m: _evaluate(pb, rho, eddy=math.exp(log_m) * nu, inertia=1.0)["pressureDropPa"] - targets["pressureDropPa"]
        grid = [math.log(m) for m in (1, 3, 10, 30, 100, 300, 1000)]
        vals = [f(g) for g in grid]
        bracket = next(((a, b) for a, b, fa, fb in zip(grid, grid[1:], vals, vals[1:]) if fa * fb <= 0), None)
        if bracket is None:
            best = grid[int(np.argmin(np.abs(vals)))]
            out["warnings"].append(f"no eddy viscosity in 1-1000 x molecular reproduces the 3D pressure drop; closest {math.exp(best):.0f} x")
            log_m = best
        else:
            log_m = brentq(f, *bracket, xtol=1e-8)
        out["eddyViscosity"] = math.exp(log_m) * nu
        out["eddyViscosityRatio"] = math.exp(log_m)
        out["dpRatio"] = 1.0
        kw = {"inertia": 1.0, "eddy": out["eddyViscosity"]}
        c_h, edge = _fit_c_h(pb, rho, fit, targets[fit], **kw)
    else:
        raise ValueError("stage must be stokes or inertial")
    if c_h is None:
        out["warnings"].append(f"no floor heat-transfer factor in 0.05-20 reproduces the 3D {fit}; closest {edge:g}")
        c_h = edge
    out["c_h"] = c_h
    model = _evaluate(pb, rho, c_h=c_h, **kw)
    out["model"] = model
    out["compare"] = {}
    for q, v3d in targets.items():
        if q not in model:
            continue
        mv = model[q] * (out["dpRatio"] if q == "pressureDropPa" else 1.0)
        rise = v3d - pb.t_in if q in TEMPERATURES else v3d
        err = (mv - v3d) / rise if rise else float("nan")
        out["compare"][q] = {"threeD": v3d, "reduced": mv, "relativeError": err, "fitted": q in (fit, "pressureDropPa")}
    if not 0.5 <= c_h <= 2.0:
        out["warnings"].append(f"floor heat-transfer factor {c_h:.2f} is outside 0.5-2: the reduced model is a poor fit for this plate")
    if stage == "stokes" and not 0.5 <= out["dpRatio"] <= 20:
        out["warnings"].append(f"pressure-drop ratio {out['dpRatio']:.2f}: inertia or port losses dominate; consider the inertial stage")
    return out
