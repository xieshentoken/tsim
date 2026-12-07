"""Offline checks of the topology optimiser (src/engine/topology/py: mma, filters, optimize, manufacturing).

    THERMAL_NUMERIC_PYTHON_DIR=<site-packages> python3 -I scripts/test-topology-optimiser.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

site = os.environ.get("THERMAL_NUMERIC_PYTHON_DIR")
if not site:
    print("SKIP: set THERMAL_NUMERIC_PYTHON_DIR to the numeric runtime's site-packages")
    sys.exit(0)
sys.path.insert(0, site)
PY = Path(__file__).resolve().parents[1] / "src/engine/topology/py"
sys.path.insert(0, str(PY))

import numpy as np  # noqa: E402
from scipy.optimize import minimize  # noqa: E402
from filters import Design  # noqa: E402
from manufacturing import cnc_limits, grid_for, CHANNEL_WIDTH_PER_TOOL, CORNER_RADIUS_PER_TOOL  # noqa: E402
from mma import MMA  # noqa: E402
from model2d import Model, Problem  # noqa: E402
from optimize import Run  # noqa: E402


def check(name, ok, detail):
    print(("ok  " if ok else "FAIL") + f" {name}: {detail}")
    if not ok:
        raise SystemExit(1)


# 1. Manufacturing constants: both limits follow the tool diameter.
lim = cnc_limits(2.0, 0.5, 3.0)
check("CNC limits from the tool", lim["minChannelMm"] == 2.0 * CHANNEL_WIDTH_PER_TOOL and lim["minCornerRadiusMm"] == 2.0 * CORNER_RADIUS_PER_TOOL
      and not lim["warnings"], f"tool 2 mm: channel {lim['minChannelMm']} mm, corner radius {lim['minCornerRadiusMm']} mm")
w = cnc_limits(1.0, 0.3, 6.0)["warnings"]
check("CNC warnings", len(w) == 2, "; ".join(w))
g = grid_for(cnc_limits(2.0, 0.2, 3.0), budget_cell_mm=0.25)
check("grid budget limits fine ribs", g["cellMm"] == 0.25 and g["ribLimitedByGrid"] and g["smallestRibMm"] == 0.5,
      f"cell {g['cellMm']} mm, smallest rib {g['smallestRibMm']} mm")

# 2. MMA against SLSQP on a smooth constrained problem with two active-or-not constraints.
f0 = lambda x: (x ** 2).sum()
cons = [lambda x: ((x - [5, 2, 1]) ** 2).sum() - 9, lambda x: ((x - [3, 4, 3]) ** 2).sum() - 9]
grads = [lambda x: 2 * (x - [5, 2, 1]), lambda x: 2 * (x - [3, 4, 3])]
opt = MMA(3, 2, xmin=0, xmax=5, move=0.5)
x = np.array([4.0, 3.0, 2.0])
for _ in range(200):
    xn = opt.update(x, f0(x), 2 * x, np.array([c(x) for c in cons]), np.array([gr(x) for gr in grads]))
    if np.abs(xn - x).max() < 1e-9:
        x = xn; break
    x = xn
ref = minimize(f0, [4, 3, 2], jac=lambda x: 2 * x, method="SLSQP", bounds=[(0, 5)] * 3,
               constraints=[{"type": "ineq", "fun": (lambda c: lambda x: -c(x))(c)} for c in cons], options={"ftol": 1e-14})
check("MMA reaches the SLSQP optimum", np.abs(x - ref.x).max() < 1e-5 and max(c(x) for c in cons) < 1e-6,
      f"MMA {np.round(x, 6)}, SLSQP {np.round(ref.x, 6)}, f {f0(x):.6f}")

# 3. Filter and projection: frozen values kept, constants preserved, chain rule exact.
ny, nx, h = 14, 18, 1e-3
free = np.ones((ny, nx), bool); free[:, :2] = False
frozen = np.where(free, 0.0, 1.0)
d = Design((ny, nx), h, 3 * h, free, frozen)
check("filter keeps a constant field", np.allclose(d.filtered(np.ones(d.n)), 1.0), "all-ones design stays one")
rng = np.random.default_rng(2)
x = rng.uniform(0.2, 0.8, d.n)
rho, rf = d.physical(x, 4.0)
check("frozen cells kept", np.all(rho[~free] == 1.0), "frozen value 1 kept after filter and projection")
wts = rng.standard_normal((ny, nx))
fun = lambda x: float((wts * d.physical(x, 4.0)[0]).sum())
ga = d.chain(wts, rf, 4.0)
dirn = rng.standard_normal(d.n); eps = 1e-6
fd = (fun(x + eps * dirn) - fun(x - eps * dirn)) / (2 * eps)
check("filter + projection chain rule", abs(ga @ dirn - fd) <= 1e-7 * abs(fd), f"adjoint {ga @ dirn:.10g}, finite difference {fd:.10g}")


def box(nx=40, ny=24, h=0.5e-3, heat=None, flow=2e-7):
    cav = np.ones((ny, nx), bool)
    cav[0, :] = cav[-1, :] = False
    cav[:, 0] = cav[:, -1] = False
    X, Y = np.meshgrid((np.arange(nx) + 0.5) * h, (np.arange(ny) + 0.5) * h)
    inlet = ((X - 2.5 * h) ** 2 + (Y - ny * h / 2) ** 2 <= (1.6 * h) ** 2) & cav
    outlet = ((X - (nx - 2.5) * h) ** 2 + (Y - ny * h / 2) ** 2 <= (1.6 * h) ** 2) & cav
    q = np.zeros((ny, nx)) if heat is None else heat(X, Y)
    pb = Problem(nx=nx, ny=ny, h=h, H=1e-3, Hb=2e-3, k_rib=200, k_base=200, cavity=cav, inlet=inlet, outlet=outlet,
                 flow=flow, t_in=25.0, q_heat=q)
    return pb, cav & ~inlet & ~outlet


# 4. Flow regression: minimum pressure drop at a fixed coolant share between in-line ports should
#    find a straight channel. The reference band goes through the same filter and projection as the
#    optimiser's designs (final beta and interpolation), and sets the coolant limit: like with like.
pb, free = box()
run = Run(pb, free, {"objective": "pressureDropPa", "limits": [{"quantity": "fluidFraction", "max": 1.0}]})
band = np.zeros((pb.ny, pb.nx)); band[8:16, :] = 1.0
pb.q_alpha = pb.q_k = pb.q_h = float(run.s["qRamp"]["8"])
rho_band, _ = run.design.physical(band[free], run.s["betas"][-1])
share = float(rho_band[free].mean())
pb.inertia = 0.0
dp_band = Model(pb).evaluate(rho_band)["values"]["pressureDropPa"]
pb, free = box()
run = Run(pb, free, {"objective": "pressureDropPa", "limits": [{"quantity": "fluidFraction", "max": share}],
                     "start": share, "maxIterations": 300})
res = run.run()
final = res["history"][-1]
dp_opt = final["values"]["pressureDropPa"]
check("min-Δp design at a fixed coolant share", res["status"] == "converged" and dp_opt <= 1.02 * dp_band and final["grey"] < 0.05
      and final["fluidFraction"] <= share + 0.005,
      f"{res['status']} in {res['iterations']} iterations: Δp {dp_opt:.4g} Pa against a straight band {dp_band:.4g} Pa "
      f"at coolant {share:.3f}; grey {final['grey']:.3f}")

# 5. Mode A on a heated plate: minimise the heated-surface p-norm with a Δp limit.
heat = lambda X, Y: np.where((abs(X - 10e-3) < 4e-3) & (abs(Y - 6e-3) < 3e-3), 5e4, 0.0)
pb, free = box(heat=heat)
pb.inertia = 0.0
open_cavity = np.where(pb.cavity, 1.0, 0.0)
v_open = Model(pb).evaluate(open_cavity)["values"]
dp_max = 4 * v_open["pressureDropPa"]
run = Run(pb, free, {"objective": "maxSurfaceC", "limits": [{"quantity": "pressureDropPa", "max": dp_max}], "maxIterations": 500})
res = run.run()
fin, b = res["history"][-1], res["binaryValues"]
check("mode A: hotspot down within the Δp limit", fin["feasible"] and fin["values"]["maxSurfaceC"] < v_open["maxSurfaceC"] - 2,
      f"{res['status']} in {res['iterations']} iterations: max {fin['values']['maxSurfaceC']:.3f} °C against open cavity "
      f"{v_open['maxSurfaceC']:.3f} °C; Δp {fin['values']['pressureDropPa']:.4g} of {dp_max:.4g} Pa; grey index {fin['grey']:.3f}")
# Thresholding costs part of the gain through the density method's diffuse edges (first order in
# the cell size: 1.3 K here at 2 cells per feature, 0.9 K at 4). The part must keep a real gain.
check("mode A: the thresholded part keeps a real gain", b["maxSurfaceC"] < v_open["maxSurfaceC"] - 2 and b["pressureDropPa"] <= 1.1 * dp_max,
      f"binary part: max {b['maxSurfaceC']:.3f} °C (penalty {b['maxSurfaceC'] - fin['values']['maxSurfaceC']:.2f} K), "
      f"Δp {b['pressureDropPa']:.4g} Pa, coolant {b['fluidFraction']:.3f}")

# Milling and selection happen on candidates (candidate.py, scripts/test-topology-cad.py): the run
# hands over its finalists, the best feasible iterates at the final beta.
fl = res["finalists"]
check("mode A: finalists for candidate selection", 2 <= len(fl) <= 7 and all(f["rf"].shape == (pb.ny, pb.nx) for f in fl)
      and min(r["objective"] for r in res["history"] if r["feasible"] and r["beta"] == res["history"][-1]["beta"]) in [f["objective"] for f in fl],
      f"{len(fl)} finalists from iterations {sorted(f['iteration'] for f in fl)}; converged at {res['iterations']}")

# 6. Checkpoint and resume reproduce an uninterrupted run; a STOP file ends a run cleanly.
tmp = Path(tempfile.mkdtemp(prefix="topology-test-", dir=os.environ.get("THERMAL_TEST_TMP")))
try:
    settings = {"objective": "maxSurfaceC", "limits": [{"quantity": "pressureDropPa", "max": dp_max}],
                "checkpointEvery": 5, "robust": {"fromBeta": 1}}   # robust from the start: checkpoints carry the bound
    pb, free = box(heat=heat)
    straight = Run(pb, free, {**settings, "maxIterations": 20}).run()
    a = tmp / "a"; a.mkdir()
    pb, free = box(heat=heat)
    Run(pb, free, {**settings, "maxIterations": 10}, a).run()
    pb, free = box(heat=heat)
    r2 = Run(pb, free, {**settings, "maxIterations": 20}, a)
    r2.resume()
    resumed = r2.run()
    lines = (a / "history.jsonl").read_text().splitlines()
    check("resume from a checkpoint", np.allclose(resumed["x"], straight["x"], atol=1e-10) and len(lines) == 20,
          f"max design difference {np.abs(resumed['x'] - straight['x']).max():.1e}, {len(lines)} history rows")
    b = tmp / "b"; b.mkdir(); (b / "STOP").write_text("")
    pb, free = box(heat=heat)
    stopped = Run(pb, free, settings, b).run()
    check("STOP file", stopped["status"] == "stopped" and (b / "checkpoint.npz").exists(), f"status {stopped['status']}")

    # 7. Worker entry: problem.npz + settings.json -> progress lines, result files.
    pb, free = box(heat=heat)
    c = tmp / "c"
    np.savez(tmp / "problem.npz", nx=pb.nx, ny=pb.ny, h=pb.h, H=pb.H, Hb=pb.Hb, k_rib=pb.k_rib, k_base=pb.k_base, flow=pb.flow,
             t_in=pb.t_in, cavity=pb.cavity, inlet=pb.inlet, outlet=pb.outlet, q_heat=pb.q_heat, free=free)
    (tmp / "settings.json").write_text(json.dumps({**settings, "maxIterations": 6}))
    out = subprocess.run([sys.executable, "-I", str(PY / "optimize.py"), "run", str(tmp / "problem.npz"), str(tmp / "settings.json"), str(c)],
                         capture_output=True, text=True, env={**os.environ, "THERMAL_NUMERIC_PYTHON_DIR": site}, timeout=600)
    events = [json.loads(line) for line in out.stdout.splitlines() if line.startswith("{")]
    summary = json.loads((c / "result.json").read_text()) if (c / "result.json").exists() else {}
    check("worker entry", out.returncode == 0 and events and events[-1]["event"] == "done" and summary.get("iterations") == 6
          and (c / "result.npz").exists(), f"exit {out.returncode}, {len(events)} events, {out.stderr[-300:]}")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("All optimiser checks passed.")
