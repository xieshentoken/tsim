"""Offline checks of the graded-spreader designer (src/engine/spreader/py, docs/graded-spreader.md §9).

Run with the pinned numeric runtime:
    THERMAL_NUMERIC_PYTHON_DIR=<home>/runtime/numeric/<dir>/python python3 -I scripts/test-spreader.py
"""
import json
import os
import sys
import tempfile
from pathlib import Path

site = os.environ.get("THERMAL_NUMERIC_PYTHON_DIR")
if not site:
    print("SKIP: set THERMAL_NUMERIC_PYTHON_DIR to the numeric runtime's site-packages")
    sys.exit(0)
sys.path.insert(0, site)
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/engine/spreader/py"))
sys.path.insert(1, str(ROOT / "src/engine/topology/py"))

import numpy as np  # noqa: E402
from conduction import Conduction, Exchange, Grid  # noqa: E402
from law import Law  # noqa: E402
from setup import build_grid, build_model, spaced_edges  # noqa: E402
import spreader  # noqa: E402

spreader.emit = lambda *a, **k: None  # quiet


def hj(phi, km=390.0, kd=1800.0, a=50e-6, h=5e7):
    al = km / (a * h)
    D = kd * (1 - al) - km
    return km * (kd * (1 + 2 * al) + 2 * km + 2 * phi * D) / (kd * (1 + 2 * al) + 2 * km - phi * D)


def turner(phi):
    return (phi * 442 * 1.0 + (1 - phi) * 140 * 17.0) / (phi * 442 + (1 - phi) * 140)


PHI = np.linspace(0, 0.7, 141)
LAW = {"phi": PHI.tolist(), "k": hj(PHI).tolist(), "cte": turner(PHI).tolist()}


def problem(mode, **kw):
    p = {"plate": {"lengthMm": 20, "widthMm": 16, "thicknessMm": 1.5},
         "sources": [{"id": "a", "powerW": 60, "rectMm": [4, 5, 8, 9]},
                     {"id": "b", "powerW": 30, "circleMm": [14.5, 8, 1.8], "hotspots": [{"xMm": 14.5, "yMm": 8.5, "sigmaMm": 0.5, "fraction": 0.3}]}],
         "cooling": [{"face": "bottom", "hWPerM2K": 1.5e4, "ambientC": 30}, {"face": "top", "hWPerM2K": 10, "ambientC": 30}],
         "law": LAW, "phiMin": 0, "phiMax": 0.7, "budget": {"meanPhi": 0.2}, "mode": mode,
         "grid": {"fineMm": 0.4, "coarseMm": 1.0},
         "layers": {"thicknessesMm": [0.3, 0.5, 0.7], "maxStep": 0.3},
         "inserts": {"cornerRadiusMm": 0.8, "dieMarginMm": 0.5, "edgeMarginMm": 0.8, "gapMm": 1.0, "depth": {"mm": 1.0},
                     "seam": {"widthMm": 0.4, "kWPerMK": 250}, "layersMm": [0.4, 0.6]},
         "options": {"maxIterations": 30, "compareFree": False}}
    p.update(kw)
    return p


def check(name, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + name + (f"  ({detail})" if detail else ""))
    if not ok:
        check.failed += 1


check.failed = 0


# 1. Slab: uniform flux q on the whole top, film h at the bottom: T_top - T_inf = q (t/k + 1/h) at the
#    surface; the top cell centre sits half a cell lower.
g = Grid(np.linspace(0, 0.01, 6), np.linspace(0, 0.01, 5), np.linspace(0, 0.002, 9))
c, A, h = g.face_cells("bottom")
q = np.zeros(g.n); top = g.idx[-1].ravel(); qflux = 2e5
q[top] = qflux * g.area_xy.ravel()
for solver in ("direct", "cg"):
    m = Conduction(g, Exchange(c, A, h, np.full(c.size, 5e3), np.full(c.size, 20.0)), q, solver=solver)
    T = m.solve(np.full(g.n, 380.0))
    expect = 20 + qflux * ((0.002 - g.dz[-1] / 2) / 380 + 1 / 5e3)
    check(f"slab, {solver}: top-cell temperature = 1D answer", abs(T[top].mean() - expect) < 1e-8 * expect and np.ptp(T[top]) < 1e-8, f"{T[top].mean():.6f} vs {expect:.6f}")
    check(f"slab, {solver}: energy balance", abs(m.heat_out(T) - q.sum()) < 1e-8 * q.sum())

# 2. Fixed temperature (h = inf) and a two-layer series stack.
m = Conduction(g, Exchange(c, A, h, np.full(c.size, np.inf), np.full(c.size, 20.0)), q, solver="direct")
k = np.where(np.repeat(g.zc, g.nx * g.ny) > 0.001, 400.0, 100.0)
T = m.solve(k)
expect = 20 + qflux * (0.001 / 100 + (0.001 - g.dz[-1] / 2) / 400)
check("series stack on a fixed-temperature face", abs(T[top].mean() - expect) < 1e-8 * expect, f"{T[top].mean():.6f} vs {expect:.6f}")

# 3. CG with the column preconditioner = direct, on a random-k plate.
pb = problem("free")
grid = build_grid(pb)
md, _ = build_model(pb, grid, solver="direct")
mc, _ = build_model(pb, grid, solver="cg")
rng = np.random.default_rng(3)
k = 390 + 600 * rng.random(grid.n)
Td, Tc = md.solve(k), mc.solve(k)
check("CG (column preconditioner) = direct", np.max(np.abs(Td - Tc)) < 1e-7 * np.ptp(Td), f"max diff {np.max(np.abs(Td - Tc)):.2e} K, {mc.iterations[-1]} iterations")

# 4. Heat input: each source's power exactly, hotspot fraction inside its footprint.
_, srcs = build_model(pb, grid)
check("source powers", all(abs(s["heat"].sum() - p["powerW"]) < 1e-9 * p["powerW"] for s, p in zip(srcs, pb["sources"])))
check("grid snaps to die edges", all(np.min(np.abs(grid.xe - v * 1e-3)) < 1e-12 for v in (4, 8)) and np.min(np.abs(grid.ye - 5e-3)) < 1e-12)
e = spaced_edges(0.02, [0.004, 0.008], [(0.003, 0.009)], 0.0002, 0.001, 1.2)
d = np.diff(e)
check("graded spacing: fine over the die, coarse away, smooth growth", d[(e[:-1] >= 0.004) & (e[1:] <= 0.008)].max() <= 0.0002 + 1e-12 and d.max() <= 0.001 + 1e-12 and np.max(d[1:] / d[:-1]) < 1.6)


# 5. Adjoint gradients against central finite differences, for each design and goal.
def fd_check(mode, objective="peak", n_probe=4, extra=None):
    pb = problem(mode, objective=objective, **(extra or {}))
    law = Law(pb["law"])
    grid = build_grid(pb, spreader.z_breaks(pb))
    model, srcs = build_model(pb, grid, solver="direct")
    goals = spreader.Goals(pb, grid, model, srcs, law)
    d = spreader.design_for(pb, grid, law, mode, 0.25)
    rng = np.random.default_rng(7)
    x = np.clip(d.x0 + 0.15 * rng.standard_normal(d.n), 0.05, 0.95)
    phi, seam = d.fields(x)
    ev = goals.evaluate(phi, seam, p=8)
    gx = d.vjp(x, ev["gJ_phi"], ev["gJ_seam"])
    idx = rng.choice(d.n, size=min(n_probe, d.n), replace=False) if mode == "free" else range(d.n)
    worst = 0.0
    for i in idx:
        hstep = 1e-4 if mode != "inserts" and mode != "layeredInserts" else 2e-4
        xp, xm = x.copy(), x.copy(); xp[i] += hstep; xm[i] -= hstep
        fp = goals.evaluate(*d.fields(xp), p=8, grad=False)["J"]
        fm = goals.evaluate(*d.fields(xm), p=8, grad=False)["J"]
        fd = (fp - fm) / (2 * hstep)
        scale = max(abs(fd), abs(gx[i]), 1e-3 * np.max(np.abs(gx)))
        worst = max(worst, abs(fd - gx[i]) / scale)
    # The insert edges' gradient is itself a finite difference of the smooth indicator: looser.
    tol = 2e-3 if mode in ("inserts", "layeredInserts") else 1e-4
    check(f"adjoint = finite differences: {mode}, {objective}", worst < tol, f"worst relative error {worst:.1e}")


fd_check("free")
fd_check("free", "mean")
fd_check("layers")
fd_check("inserts", extra={"inserts": {**problem("inserts")["inserts"], "depth": "optimize", "layersMm": None}})
fd_check("layeredInserts")

# Budget and CTE gradients through the designs (linear in phi: exact up to round-off).
pb = problem("layers")
law = Law(pb["law"]); grid = build_grid(pb, spreader.z_breaks(pb))
model, srcs = build_model(pb, grid)
goals = spreader.Goals({**pb, "sources": [dict(pb["sources"][0], cteMaxPpmK=9.0), pb["sources"][1]]}, grid, model, srcs, law)
d = spreader.design_for(pb, grid, law, "layers", 0.3)
x = np.array([0.613, 0.4, 0.2])  # off the law table nodes
phi, _ = d.fields(x)
gc = d.vjp(x, goals.cte_grad(phi, 0), np.zeros(grid.n))
hs = 1e-6
fdc = [(goals.cte_under(d.fields(x + hs * np.eye(3)[i])[0], 0) - goals.cte_under(d.fields(x - hs * np.eye(3)[i])[0], 0)) / (2 * hs) for i in range(3)]
check("CTE under the die: gradient = finite differences (only the top layer matters)", np.allclose(gc, fdc, rtol=1e-4, atol=1e-8) and abs(gc[1]) < 1e-12 and abs(gc[0]) > 0, f"{gc} vs {np.round(fdc, 6)}")

# 6. Optimisation runs: each mode beats the uniform plate at the same budget, keeps the budget and the
#    process limits, and the free bound is at least as good as the process-limited designs.
with tempfile.TemporaryDirectory() as tmp:
    out = {}
    for mode in ("layers", "inserts", "layeredInserts", "free"):
        pb = problem(mode, grades=[0, 0.3, 0.5, 0.6, 0.7] if mode != "free" else None,
                     options={"maxIterations": 40, "compareFree": mode == "inserts"})
        res, _, _ = spreader.run(pb, Path(tmp))
        r = res["results"]
        out[mode] = r
        dm, um = r["design"]["metrics"], r["uniform"]["metrics"]
        ok = dm["maxDieC"] < um["maxDieC"] and dm["diamondMm3"] <= res["budgetMm3"] * (1 + 1e-3)
        check(f"{mode}: cooler than the uniform plate at the same diamond volume", ok,
              f"{dm['maxDieC']:.2f} vs {um['maxDieC']:.2f} °C, {dm['diamondMm3']:.1f}/{res['budgetMm3']:.1f} mm3, {res['seconds']:.1f} s")
        des = r["design"]["design"]
        if mode == "layers":
            phis = [l["phi"] for l in des["layers"]]
            check("layers: grades from the list, steps <= maxStep", all(p in (0, 0.3, 0.5, 0.6, 0.7) for p in phis) and max(abs(a - b) for a, b in zip(phis, phis[1:])) <= 0.3 + 1e-9, str(phis))
        if mode in ("inserts", "layeredInserts"):
            ins = des["inserts"]
            boxes = {"a": [4, 5, 8, 9], "b": [12.7, 6.2, 16.3, 9.8]}
            placed = [i for i in ins if not i.get("omitted")]
            gapx = max(placed[1]["x0Mm"] - placed[0]["x1Mm"], placed[0]["x0Mm"] - placed[1]["x1Mm"]) if len(placed) == 2 else float("inf")
            covers = all(i["x0Mm"] <= boxes[i["dies"][0]][0] - 0.5 + 1e-6 and i["x1Mm"] >= boxes[i["dies"][0]][2] + 0.5 - 1e-6 for i in placed)
            check(f"{mode}: inserts cover the dies + margin, keep the gap and edge margin", placed and gapx >= 1.0 - 1e-6 and covers and min(i["x0Mm"] for i in placed) >= 0.8 - 1e-6 and max(i["x1Mm"] for i in placed) <= 19.2 + 1e-6,
                  f"{len(placed)} placed, gap {gapx:.2f} mm")
            omitted_ok = all(set(i) == {"dies", "omitted"} for i in ins if i.get("omitted"))
            check(f"{mode}: omitted inserts carry no geometry", omitted_ok)
        if mode == "inserts":
            fb = r["freeBound"]["metrics"]["maxDieC"]
            check("free bound <= insert design (+0.3 K for the sharp insert outline)", fb <= dm["maxDieC"] + 0.3, f"{fb:.2f} vs {dm['maxDieC']:.2f}")
    cg = out["free"].get("constantGradient")
    check("constant-gradient rule close to the free optimum (within 2 K)", cg is not None and abs(cg["metrics"]["maxDieC"] - out["free"]["design"]["metrics"]["maxDieC"]) < 2.0)
    check("result files written", (Path(tmp) / "result.json").exists() and (Path(tmp) / "fields.npz").exists())
    json.loads((Path(tmp) / "result.json").read_text())

print("FAILED" if check.failed else "PASS", f"({check.failed} failed)" if check.failed else "test-spreader.py")
sys.exit(1 if check.failed else 0)
