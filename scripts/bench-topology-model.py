"""Phase-0 timing of the reduced model (docs/topology-optimisation.md §7.3).

A 100 x 80 mm cavity, 3 mm deep, 5 mm aluminium base, 1 L/min water, ports at opposite corners,
200 W on a 30 x 30 mm patch, and a grey pin-array-like design. For each cell size: a cold solve
(Stokes start), a warm solve after a 5 % design change (what an optimiser iteration does), and
the adjoint gradients of two functions (objective and pressure-drop limit).

    THERMAL_NUMERIC_PYTHON_DIR=... python3 -I scripts/bench-topology-model.py [--model stokes|inertial] [--eddy N] [cell sizes in mm]

--model stokes: Stokes-Brinkman flow (no inertia, linear); inertial: full advection with an added
eddy viscosity of N times the molecular one (default 30) as a regularising closure.
"""
import json
import os
import resource
import sys
import time
from pathlib import Path

sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/topology/py"))
import numpy as np  # noqa: E402
from scipy.sparse.linalg import splu  # noqa: E402
from model2d import Model, Problem  # noqa: E402


def plate(h):
    Lx, Ly = 100e-3, 80e-3
    nx, ny = int(round(Lx / h)), int(round(Ly / h))
    X, Y = np.meshgrid((np.arange(nx) + 0.5) * h, (np.arange(ny) + 0.5) * h)
    wall = 4e-3
    cav = (X > wall) & (X < Lx - wall) & (Y > wall) & (Y < Ly - wall)
    inlet = ((X - 10e-3) ** 2 + (Y - 10e-3) ** 2 <= (3e-3) ** 2) & cav
    outlet = ((X - (Lx - 10e-3)) ** 2 + (Y - (Ly - 10e-3)) ** 2 <= (3e-3) ** 2) & cav
    q = np.where((abs(X - Lx / 2) < 15e-3) & (abs(Y - Ly / 2) < 15e-3), 200 / (30e-3) ** 2, 0.0)
    # Grey pins on a 6 mm pitch, 3 mm diameter, smoothed over ~1 mm: a mid-optimisation design.
    d = np.hypot((X % 6e-3) - 3e-3, (Y % 6e-3) - 3e-3)
    rho = 1 / (1 + np.exp(-(d - 1.5e-3) / 0.4e-3))
    rho = 0.1 + 0.85 * rho
    rho[inlet | outlet] = 1.0
    rho[~cav] = 0.0
    pb = Problem(nx=nx, ny=ny, h=h, H=3e-3, Hb=5e-3, k_rib=200, k_base=200, cavity=cav, inlet=inlet, outlet=outlet,
                 flow=1e-3 / 60, t_in=25, q_heat=q)
    return pb, rho, (inlet | outlet | ~cav)


def peak_mb():
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return r / 1024 if sys.platform != "darwin" else r / 1024 / 1024


args = sys.argv[1:]
model, eddy = "stokes", 30.0
if "--model" in args:
    i = args.index("--model"); model = args[i + 1]; del args[i:i + 2]
if "--eddy" in args:
    i = args.index("--eddy"); eddy = float(args[i + 1]); del args[i:i + 2]
rows = []
sizes = [float(a) for a in args] or [1.0, 0.5]
for mm in sizes:
    pb, rho, frozen = plate(mm * 1e-3)
    if model == "stokes":
        pb.inertia = 0.0
    else:
        pb.eddy_viscosity = eddy * pb.fluid.viscosity / pb.fluid.density
    m = Model(pb)
    t = time.perf_counter(); cold = m.evaluate(rho); t_cold = time.perf_counter() - t
    x = cold["flow"]["x"]
    t = time.perf_counter(); J = m.flow_jacobian(x, rho); t_jac = time.perf_counter() - t
    t = time.perf_counter(); splu(J); t_lu = time.perf_counter() - t
    # An optimiser step is smooth (the design is filtered): 5 % of filtered noise, ~2 mm wide.
    rng = np.random.default_rng(0)
    step = rng.standard_normal(rho.shape)
    for _ in range(max(1, int(round(2e-3 / pb.h)))):
        step = 0.2 * (step + np.roll(step, 1, 0) + np.roll(step, -1, 0) + np.roll(step, 1, 1) + np.roll(step, -1, 1))
    step *= 0.05 / np.abs(step).max(); step[frozen] = 0
    rho2 = np.clip(rho + step, 0, 1)
    t = time.perf_counter(); warm = m.evaluate(rho2, x0=x); t_warm = time.perf_counter() - t
    t = time.perf_counter(); m.gradients(warm, ["pnormSurfaceC", "pressureDropPa"]); t_adj = time.perf_counter() - t
    v = warm["values"]
    row = {"model": model if model == "stokes" else f"inertial+{eddy:g}nu", "cellMm": mm, "cells": pb.nx * pb.ny, "flowUnknowns": m.flow_layout["size"],
           "coldS": round(t_cold, 2), "coldNewton": cold["flow"]["newton"], "coldMethod": cold["flow"]["method"],
           "warmS": round(t_warm, 2), "warmNewton": warm["flow"]["newton"], "warmMethod": warm["flow"]["method"],
           "adjointS": round(t_adj, 2), "iterationS": round(t_warm + t_adj, 2),
           "flowJacobianS": round(t_jac, 2), "flowLuS": round(t_lu, 2), "flowJacobianNnz": int(J.nnz),
           "peakMemoryMB": round(peak_mb()), "pressureDropPa": round(v["pressureDropPa"], 2),
           "maxSurfaceC": round(v["maxSurfaceC"], 3), "avgSurfaceC": round(v["avgSurfaceC"], 3)}
    rows.append(row)
    print(json.dumps(row), flush=True)

print(f"\nmodel {rows[0]['model']}\ncell mm | cells | flow unknowns | warm solve s (Newton) | adjoint s | iteration s | Jacobian s | LU s | peak MB | 300 iterations")
for r in rows:
    print(f"{r['cellMm']:7} | {r['cells']:6} | {r['flowUnknowns']:13} | {r['warmS']:8} ({r['warmNewton']})"
          f" | {r['adjointS']:9} | {r['iterationS']:11} | {r['flowJacobianS']:10} | {r['flowLuS']:5} | {r['peakMemoryMB']:7} | {300 * r['iterationS'] / 3600:.1f} h")
