"""Graded heat-spreader design (docs/graded-spreader.md).

Given the dies' power and footprints on a spreader plate, its cooling and the composite's law
k(phi), find where the filler (diamond) goes so that the dies run coolest, within a filler budget
and the process's limits. Gradient-based: adjoint of the 3D conduction model (conduction.py),
MMA (shared with the topology optimiser), designs from designs.py.

    python3 -I spreader.py design <problem.json> <outdir>
    python3 -I spreader.py verify <problem.json> <outdir> [--refine 2] [--label design]

verify rebuilds the chosen design on a refined grid, solves it again and writes a CalculiX deck
(outdir/verify/job.inp) and the values to compare with (outdir/verify/expected.json).

Writes outdir/result.json (designs, baselines, history, manufacturing data) and outdir/fields.npz
(grid edges; phi, k and T of every evaluated design). Progress goes to stdout as JSON lines.
A file named STOP in outdir ends the optimisation after the current iteration.
"""
import json
import os
import sys
import time
from pathlib import Path

if os.environ.get("THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(1, str(HERE.parent.parent / "topology" / "py"))
import numpy as np  # noqa: E402
from designs import Free, Inserts, Layers  # noqa: E402
from law import Law  # noqa: E402
from mma import MMA  # noqa: E402
from setup import MM, build_grid, build_model, footprint_box  # noqa: E402
from acceptance import final_candidate  # noqa: E402

DIAMOND_DENSITY = 3520.0  # kg/m3, default filler density (problem.fillerDensityKgM3 overrides)


class Goals:
    """Die temperatures and the filler budget as functions of the cell fields, with gradients."""

    def __init__(self, problem, grid, model, sources, law):
        self.grid, self.model, self.sources, self.law = grid, model, sources, law
        self.objective = problem.get("objective", "peak")
        if self.objective not in ("peak", "mean"):
            raise ValueError("objective must be 'peak' or 'mean'")
        self.k_seam = problem.get("inserts", {}).get("seam", {}).get("kWPerMK", 300.0)
        top = grid.idx[-1].ravel()
        self.cells, self.w, self.qw, self.owner = [], [], [], []
        for si, s in enumerate(sources):
            cov = s["coverage"].ravel()
            m = cov > 1e-9
            self.cells.append(top[m]); self.w.append((cov * grid.area_xy.ravel())[m]); self.qw.append(s["heat"].ravel()[m])
            self.owner.append(np.full(m.sum(), si))
        self.cells = np.concatenate(self.cells); self.w = np.concatenate(self.w)
        self.qw = np.concatenate(self.qw); self.owner = np.concatenate(self.owner)
        self.t_ref = float(model.ex.t_inf.min())
        self.top = top
        self.cte_limits = [(si, s["cteMaxPpmK"]) for si, s in enumerate(problem["sources"]) if s.get("cteMaxPpmK") is not None]
        if self.cte_limits and not law.has("cte"):
            raise ValueError("a CTE limit needs the law's CTE table")
        self.solves = 0
        self.filler_density = problem.get("fillerDensityKgM3", DIAMOND_DENSITY)

    def conductivity(self, phi, seam):
        return (1 - seam) * self.law.k(phi) + seam * self.k_seam

    def clipped(self, phi, seam):
        """Fields as the material sees them (overlapping or out-of-range designs), and the masks
        where the clipping is inactive (there the gradient passes)."""
        lo, hi = self.law.phi_min, self.law.phi_max
        return (np.clip(phi, lo, hi), np.clip(seam, 0.0, 1.0),
                ((phi >= lo) & (phi <= hi)).astype(float), ((seam >= 0) & (seam <= 1)).astype(float))

    def evaluate(self, phi, seam, p=8, grad=True):
        law = self.law
        phi_raw = phi
        phi, seam, mphi, mseam = self.clipped(phi, seam)
        k = self.conductivity(phi, seam)
        T = self.model.solve(k)
        self.solves += 1
        th = np.maximum(T[self.cells] - self.t_ref, 1e-9)
        if self.objective == "peak":
            sw = self.w.sum()
            J = (np.sum(self.w * th ** p) / sw) ** (1 / p)
            dJ = J ** (1 - p) * self.w * th ** (p - 1) / sw
        else:
            sq = self.qw.sum()
            J = np.sum(self.qw * th) / sq
            dJ = self.qw / sq
        out = {"J": float(J), "T": T, "k": k, "phi": phi, "seam": seam,
               "diamondM3": float(np.sum(phi * self.grid.vol))}
        out["cte"] = [self.cte_under(phi, si) for si, _ in self.cte_limits]
        if grad:
            rhs = np.zeros(self.grid.n)
            np.add.at(rhs, self.cells, dJ)
            lam = self.model.adjoint(rhs)
            self.solves += 1
            gk = self.model.gradient(T, lam)
            out["gJ_phi"] = gk * (1 - seam) * law.dk(phi) * mphi
            out["gJ_seam"] = gk * (self.k_seam - law.k(phi)) * mseam
            out["mask_phi"] = mphi
        out["phi_raw"] = phi_raw
        return out

    def cte_under(self, phi, si):
        m = self.owner == si
        c, w = self.cells[m], self.w[m]
        return float(np.sum(w * self.law.value("cte", phi[c])) / w.sum())

    def cte_grad(self, phi, si):
        g = np.zeros(self.grid.n)
        m = self.owner == si
        c, w = self.cells[m], self.w[m]
        np.add.at(g, c, w * self.law.slope("cte", phi[c]) / w.sum())
        return g

    def metrics(self, ev):
        T = ev["T"]
        per = []
        for si, s in enumerate(self.sources):
            m = self.owner == si
            c, q = self.cells[m], self.qw[m]
            # Surface estimate: the top cell's centre plus the flux through its upper half.
            surf = T[c] + self.model.q[c] / self.grid.area_xy.ravel()[c % (self.grid.nx * self.grid.ny)] * 0.5 * self.grid.dz[-1] / ev["k"][c]
            per.append({"id": s["id"], "maxC": float(T[c].max()), "meanC": float(np.sum(q * T[c]) / max(q.sum(), 1e-30)),
                        "maxSurfaceC": float(surf.max())})
        out = {"objective": ev["J"], "dies": per, "maxDieC": max(d["maxC"] for d in per), "maxDieSurfaceC": max(d["maxSurfaceC"] for d in per),
               "maxTopC": float(T[self.top].max()), "maxC": float(T.max()),
               "diamondMm3": ev["diamondM3"] / MM ** 3, "diamondG": ev["diamondM3"] * self.filler_density * 1e3,
               "meanPhi": float(ev["diamondM3"] / self.grid.vol.sum()),
               "heatOutW": self.model.heat_out(T), "heatInW": float(self.model.q.sum())}
        if self.cte_limits:
            out["cteUnderDiePpmK"] = {self.sources[si]["id"]: c for (si, _), c in zip(self.cte_limits, ev["cte"])}
        return out


def stop_requested(outdir):
    return outdir is not None and (Path(outdir) / "STOP").exists()


def emit(event, **kw):
    print(json.dumps({"event": event, **kw}), flush=True)


def optimise(design, goals, budget_m3, settings, label, outdir=None, fixed=None, x_start=None):
    """MMA on the design's variables. fixed: {index: value} held constant (grades chosen)."""
    x = np.array(design.x0 if x_start is None else x_start, float)
    for i, v in (fixed or {}).items():
        x[i] = v
    free = np.array([i for i in range(design.n) if i not in (fixed or {})], int)
    n = free.size
    rows_A, rows_b = design.A, design.b
    m = (1 if budget_m3 else 0) + rows_A.shape[0] + len(goals.cte_limits)
    vol = goals.grid.vol
    zero = np.zeros(goals.grid.n)
    history = []
    phases = settings.get("pPhases", [8, 16]) if goals.objective == "peak" else [1]
    max_it = settings.get("maxIterations", 80)
    per_phase = [max(5, max_it // len(phases))] * len(phases)
    move = settings.get("move", 0.2 if design.kind == "free" else 0.1)
    best = None
    it_total = 0
    if n == 0:
        return x, history
    for p in phases:
        limit = per_phase[0]
        mma = MMA(n, max(m, 1), 0.0, 1.0, move=move)
        J0 = None
        prev = None
        quiet = 0
        for _ in range(limit):
            phi, seam = design.fields(x)
            ev = goals.evaluate(phi, seam, p=p)
            if J0 is None:
                J0 = ev["J"]
            f0 = 10 * ev["J"] / J0
            df0 = 10 / J0 * design.vjp(x, ev["gJ_phi"], ev["gJ_seam"])[free]
            f, df = [], []
            if budget_m3:
                f.append(ev["diamondM3"] / budget_m3 - 1)
                df.append(design.vjp(x, vol * ev["mask_phi"] / budget_m3, zero)[free])
            for r, b in zip(rows_A, rows_b):
                f.append(r @ x - b); df.append(r[free])
            for (si, lim), c in zip(goals.cte_limits, ev["cte"]):
                f.append(c / lim - 1)
                df.append(design.vjp(x, goals.cte_grad(phi, si) / lim, zero)[free])
            if not f:
                f, df = [-1.0], [np.zeros(n)]
            feasible = all(v <= 1e-3 for v in f)
            row = {"label": label, "iteration": it_total, "p": p, "objective": ev["J"] + goals.t_ref, "feasible": feasible,
                   "budgetUse": (ev["diamondM3"] / budget_m3) if budget_m3 else None}
            history.append(row)
            emit("iteration", **row)
            if feasible and p == phases[-1] and (best is None or ev["J"] < best[1]):
                best = (x.copy(), ev["J"])
            if stop_requested(outdir):
                break
            xn = x.copy()
            xn[free] = np.clip(mma.update(x[free], f0, df0, np.asarray(f), np.asarray(df)), 0.0, 1.0)
            change = float(np.max(np.abs(xn - x)))
            rel = abs(ev["J"] - prev) / max(abs(ev["J"]), 1e-12) if prev is not None else 1.0
            prev = ev["J"]
            x = xn
            it_total += 1
            quiet = quiet + 1 if (change < settings.get("changeTol", 2e-3) and rel < settings.get("objectiveTol", 1e-5)) else 0
            if quiet >= 3:
                break
        if stop_requested(outdir):
            break
    if best is None:
        best = (x, None)
    return best[0], history


def evaluate_fixed(goals, phi, seam=None, p=16):
    seam = np.zeros_like(phi) if seam is None else seam
    return goals.evaluate(phi, seam, p=p, grad=False)


def constant_gradient(goals, budget_m3, iterations=30):
    """Constant-|grad T| rule (Tong et al. 2018): k proportional to the local heat flux, scaled to the budget."""
    law, grid = goals.law, goals.grid
    if not law.monotone_k() or not budget_m3:
        return None
    phi = np.full(grid.n, np.clip(budget_m3 / grid.vol.sum(), law.phi_min, law.phi_max))
    kmin, kmax = law.k(law.phi_min), law.k(law.phi_max)
    for _ in range(iterations):
        ev = goals.evaluate(phi, np.zeros(grid.n), grad=False)
        T = ev["T"].reshape(grid.shape)
        gz, gy, gx = np.gradient(T, grid.zc, grid.yc, grid.xc) if grid.nz > 1 else (np.zeros_like(T), *np.gradient(T[0], grid.yc, grid.xc))
        flux = (ev["k"] * np.sqrt(gx ** 2 + gy ** 2 + gz ** 2).ravel())

        def phi_for(s):
            return law.phi_for_k(np.clip(s * flux, kmin, kmax))
        lo, hi = 1e-12, 1e12
        for _ in range(80):
            s = np.sqrt(lo * hi)
            if np.sum(phi_for(s) * grid.vol) > budget_m3:
                hi = s
            else:
                lo = s
        target = phi_for(lo)
        phi = 0.5 * (phi + target)
    return phi


def round_to_grades(design, goals, x, budget_m3, grades, settings, outdir):
    """Choose available grades for the design's composition variables, then re-optimise the rest."""
    idx = design.grade_vars()
    if not grades or not idx:
        return x, None
    lo_phi = design.phi_min; span = design.phi_max - design.phi_min
    if isinstance(design, Inserts):
        lo_phi = np.array([design.lo[i] for i in idx]); span = np.array([design.span[i] for i in idx])
    g = np.sort(np.asarray(grades, float))
    phi_now = lo_phi + span * x[idx]
    options = []
    for v in phi_now:
        below, above = g[g <= v + 1e-12], g[g >= v - 1e-12]
        opts = sorted({float(below.max())} if below.size else set()) + sorted({float(above.min())} if above.size else set())
        options.append(sorted(set(opts)) or [float(g[np.argmin(abs(g - v))])])
    to_x = lambda vals: np.clip((np.asarray(vals) - lo_phi) / span, 0, 1)  # noqa: E731

    def score(vals):
        """Objective of a grade combination, or None if it breaks a limit. Inserts that would exceed
        the budget are first shrunk toward their smallest allowed size (the polish re-optimises them)."""
        xx = x.copy(); xx[idx] = to_x(vals)
        if design.A.size and (design.A @ xx - design.b > 1e-9).any():
            return None
        if isinstance(design, Inserts) and budget_m3:
            xx = fit_sharp_budget(design, goals, xx, budget_m3)
        phi, seam = design.fields(xx)
        ev = goals.evaluate(phi, seam, p=16, grad=False)
        if budget_m3 and ev["diamondM3"] > budget_m3 * (1 + 1e-6):
            return None
        if any(c > lim * (1 + 1e-6) for (_, lim), c in zip(goals.cte_limits, ev["cte"])):
            return None
        return ev["J"], xx

    combos = int(np.prod([len(o) for o in options]))
    best = None
    if combos <= 64:
        import itertools
        for vals in itertools.product(*options):
            s = score(vals)
            if s is not None and (best is None or s[0] < best[1]):
                best = (vals, s[0], s[1])
    if best is None:
        # Greedy: round one variable at a time to its better feasible neighbour, lower grade first.
        vals = [o[0] for o in options]
        for i, o in enumerate(options):
            choice = None
            for v in o:
                trial = list(vals); trial[i] = v
                s = score(trial)
                if s is not None and (choice is None or s[0] < choice[1]):
                    choice = (v, s[0])
            if choice:
                vals[i] = choice[0]
        s = score(vals)
        best = (tuple(vals), s[0] if s else None, s[1] if s else None)
    if best[2] is not None:
        xx = best[2].copy()
    else:
        xx = x.copy(); xx[idx] = to_x(best[0])
    if isinstance(design, Inserts):
        design.omit_base_inserts(xx)  # before the polish: no seam where no insert will be
    rest = [i for i in range(design.n) if i not in idx]
    history = []
    if rest:
        polish = dict(settings, maxIterations=settings.get("polishIterations", 30), pPhases=[16])
        xx, history = optimise(design, goals, budget_m3, polish, "grades", outdir, fixed={i: xx[i] for i in idx}, x_start=xx)
    return xx, {"grades": [float(v) for v in best[0]], "history": history}


def fit_sharp_budget(design, goals, x, budget_m3):
    """The optimiser sees smoothed insert outlines; the exact (sharp) outline can hold slightly more
    filler. Shrink the inserts toward their smallest allowed size (dies + margin) until it fits."""
    if not budget_m3:
        return x
    lo_phi, hi_phi = goals.law.phi_min, goals.law.phi_max

    def volume(xx):
        phi, _ = design.fields(xx)
        return float(np.sum(np.clip(phi, lo_phi, hi_phi) * goals.grid.vol))
    if volume(x) <= budget_m3 * (1 + 1e-6):
        return x
    target = x.copy()
    for gi in range(len(design.groups)):
        o = gi * design.per
        target[o + 0], target[o + 1], target[o + 2], target[o + 3] = 1.0, 0.0, 1.0, 0.0
    lo, hi = 0.0, 1.0
    for _ in range(40):
        s = 0.5 * (lo + hi)
        if volume(x + s * (target - x)) <= budget_m3 * (1 + 1e-6):
            hi = s
        else:
            lo = s
    return x + hi * (target - x)


def design_for(problem, grid, law, kind, start):
    phi_min = problem.get("phiMin", law.phi_min)
    phi_max = problem.get("phiMax", law.phi_max)
    if kind == "free":
        f = problem.get("free", {})
        return Free(grid, phi_min, phi_max, f.get("filterMm", 1.0) * MM, f.get("filterZMm", 0.25) * MM, start)
    if kind == "layers":
        lay = problem["layers"]
        return Layers(grid, np.asarray(lay["thicknessesMm"]) * MM, phi_min, phi_max, lay.get("maxStep"), start)
    if kind in ("inserts", "layeredInserts"):
        ins = dict(problem["inserts"])
        if kind == "layeredInserts" and not ins.get("layersMm"):
            raise ValueError("layeredInserts needs inserts.layersMm (insert layer thicknesses from the top)")
        if kind == "inserts":
            ins.pop("layersMm", None)
        groups = []
        ids = [s["id"] for s in problem["sources"]]
        spec_groups = ins.get("groups") or [[i] for i in ids]
        for gi in spec_groups:
            boxes = [footprint_box(s) for s in problem["sources"] if s["id"] in gi]
            if len(boxes) != len(gi):
                raise ValueError(f"insert group {gi} names an unknown die")
            b = np.array(boxes)
            groups.append({"ids": gi, "box": [b[:, 0].min(), b[:, 1].min(), b[:, 2].max(), b[:, 3].max()]})
        return Inserts(grid, groups, ins, problem.get("basePhi", 0.0), phi_min, phi_max, start)
    raise ValueError(f"unknown mode {kind}")


def z_breaks(problem):
    mode = problem["mode"]
    t = problem["plate"]["thicknessMm"]
    if mode == "layers":
        th = problem["layers"]["thicknessesMm"]
        return [t - float(v) for v in np.cumsum(th)[:-1]]
    if mode in ("inserts", "layeredInserts"):
        d = problem["inserts"].get("depth", "through")
        out = []
        if isinstance(d, dict):
            out.append(t - d["mm"])
            if mode == "layeredInserts":
                out += [t - float(v) for v in np.cumsum(problem["inserts"]["layersMm"])[:-1]]
        elif d == "through" and mode == "layeredInserts":
            out += [t - float(v) for v in np.cumsum(problem["inserts"]["layersMm"])[:-1]]
        return out
    return []


def run(problem, outdir):
    t0 = time.time()
    law = Law(problem["law"])
    budget = problem.get("budget") or {}
    grid = build_grid(problem, z_breaks(problem))
    model, sources = build_model(problem, grid, solver=problem.get("solver", "auto"))
    goals = Goals(problem, grid, model, sources, law)
    emit("grid", cells=grid.n, nx=grid.nx, ny=grid.ny, nz=grid.nz)
    plate_v = grid.vol.sum()
    budget_m3 = None
    if budget.get("diamondVolumeMm3") is not None:
        budget_m3 = budget["diamondVolumeMm3"] * MM ** 3
    elif budget.get("meanPhi") is not None:
        budget_m3 = budget["meanPhi"] * plate_v
    settings = problem.get("options", {})
    phi_base = problem.get("basePhi", 0.0)
    fields, results = {}, {}

    def record(label, ev, extra=None):
        fields[f"{label}_phi"] = ev["phi"].astype(np.float32)
        fields[f"{label}_k"] = ev["k"].astype(np.float32)
        fields[f"{label}_T"] = ev["T"].astype(np.float32)
        results[label] = {"metrics": goals.metrics(ev), **(extra or {})}

    # Baselines.
    record("base", evaluate_fixed(goals, np.full(grid.n, phi_base)), {"note": f"base material everywhere (phi {phi_base:g})"})
    pmax = problem.get("phiMax", law.phi_max)
    pmin = problem.get("phiMin", law.phi_min)
    record("max", evaluate_fixed(goals, np.full(grid.n, pmax)), {"note": f"phi {pmax:g} everywhere (ignores the budget)"})
    uniform_phi = budget_m3 / plate_v if budget_m3 else pmax
    if pmin - 1e-9 <= uniform_phi <= pmax + 1e-9:
        record("uniform", evaluate_fixed(goals, np.full(grid.n, uniform_phi)), {"note": f"budget spread evenly: phi {uniform_phi:.3f} everywhere"})
    else:
        results["uniform"] = {"skipped": f"the budget spread evenly gives phi {uniform_phi:.3f}, outside the makeable range {pmin:g}-{pmax:g}"}
    start = min(max(uniform_phi, pmin), pmax)

    mode = problem["mode"]
    kinds = [mode]
    if mode != "free" and settings.get("compareFree", True):
        kinds.append("free")
    history = []
    for kind in kinds:
        emit("stage", stage=kind)
        d = design_for(problem, grid, law, kind, start)
        x, h = optimise(d, goals, budget_m3, settings, kind, outdir)
        history += h
        extra = {}
        if kind == mode:
            x, rounded = round_to_grades(d, goals, x, budget_m3, problem.get("grades"), settings, outdir)
            if rounded:
                history += rounded.pop("history")
                extra["grades"] = rounded["grades"]
        if isinstance(d, Inserts):
            d.omit_base_inserts(x)
            omitted = [g["ids"] for g, on in zip(d.groups, d.active) if not on]
            if omitted:
                extra["omitted"] = omitted
            d.sharp = True
            x = fit_sharp_budget(d, goals, x, budget_m3)
        phi, seam = d.fields(x)
        ev = goals.evaluate(phi, seam, p=16, grad=False)
        label = "design" if kind == mode else "freeBound"
        geometry = d.describe(x)
        acceptance = final_candidate(problem, geometry, ev, budget_m3, goals, stop_requested(outdir))
        record(label, ev, {"design": geometry, "acceptance": acceptance, **extra})
        results[label]["x"] = [float(v) for v in x]
        if stop_requested(outdir):
            results[label]["stopped"] = True
            break
    if mode == "free" or "freeBound" in results:
        ph = constant_gradient(goals, budget_m3)
        if ph is not None:
            record("constantGradient", evaluate_fixed(goals, ph), {"note": "constant-|grad T| rule (Tong et al. 2018), same budget"})
    result = {
        "schemaVersion": 1,
        "mode": mode,
        "objective": goals.objective,
        "referenceC": goals.t_ref,
        "budgetMm3": budget_m3 / MM ** 3 if budget_m3 else None,
        "plateMm3": plate_v / MM ** 3,
        "grid": {"cells": grid.n, "nx": grid.nx, "ny": grid.ny, "nz": grid.nz,
                 "minCellMm": float(min(grid.dx.min(), grid.dy.min()) / MM), "maxCellMm": float(max(grid.dx.max(), grid.dy.max()) / MM),
                 "dzMm": [float(v / MM) for v in grid.dz]},
        "results": results,
        "history": history,
        "solves": goals.solves,
        "cgIterations": model.iterations[-50:],
        "seconds": time.time() - t0,
    }
    if outdir is not None:
        out = Path(outdir)
        np.savez_compressed(out / "fields.npz", xe=grid.xe, ye=grid.ye, ze=grid.ze, **fields)
        (out / "result.json").write_text(json.dumps(result, indent=1))
        (out / "maps.json").write_text(json.dumps(figure_maps(grid, fields, sources)))
    emit("done", seconds=result["seconds"])
    return result, fields, grid


def figure_maps(grid, fields, sources):
    """Plan maps of the top layer and a section through the hottest die, for the figures (rounded)."""
    r = lambda a, d=3: np.round(np.asarray(a, float), d).tolist()  # noqa: E731
    labels = [l for l in ("base", "uniform", "design", "freeBound", "max") if f"{l}_T" in fields]
    nz, ny, nx = grid.shape
    T = fields["design_T"].reshape(grid.shape)
    top = T[-1]
    j, i = np.unravel_index(np.argmax(top), top.shape)
    out = {"xe": r(grid.xe * 1e3, 4), "ye": r(grid.ye * 1e3, 4), "ze": r(grid.ze * 1e3, 4),
           "dies": [{"id": s["id"], "boxMm": r(s["box"] * 1e3, 4)} for s in sources],
           "topT": {l: r(fields[f"{l}_T"].reshape(grid.shape)[-1]) for l in labels},
           "topPhi": {l: r(fields[f"{l}_phi"].reshape(grid.shape)[-1], 4) for l in labels if l in ("design", "freeBound")},
           "section": {"yMm": float(grid.yc[j] * 1e3), "j": int(j),
                       "phi": {l: r(fields[f"{l}_phi"].reshape(grid.shape)[:, j, :], 4) for l in labels if l in ("design", "freeBound")},
                       "T": {l: r(fields[f"{l}_T"].reshape(grid.shape)[:, j, :]) for l in labels if l in ("design", "uniform")}}}
    return out


def refined(grid, r):
    """Each cell split into r x r x r."""
    from conduction import Grid
    sub = lambda e: np.concatenate([np.linspace(a, b, r + 1)[:-1] for a, b in zip(e[:-1], e[1:])] + [e[-1:]])  # noqa: E731
    return Grid(sub(grid.xe), sub(grid.ye), sub(grid.ze))


def verify(problem, outdir, refine=2, label="design", verify_dir=None):
    """Rebuild the chosen design on a grid refined r times, solve it with the finite volumes and write a
    CalculiX heat-transfer deck (C3D8, one material per conductivity level) for an independent check."""
    outdir = Path(outdir)
    res = json.loads((outdir / "result.json").read_text())
    entry = res["results"][label]
    law = Law(problem["law"])
    grid0 = build_grid(problem, z_breaks(problem))
    grid = refined(grid0, refine)
    model, sources = build_model(problem, grid, solver="auto")
    goals = Goals(problem, grid, model, sources, law)
    kind = problem["mode"] if label == "design" else "free"
    x = np.asarray(entry["x"], float)
    if kind == "free":
        fz = np.load(outdir / "fields.npz")
        phi0 = fz[f"{label}_phi"].astype(float).reshape(grid0.shape)
        phi = np.repeat(np.repeat(np.repeat(phi0, refine, 0), refine, 1), refine, 2).ravel()
        seam = np.zeros(grid.n)
    else:
        d = design_for(problem, grid, law, kind, 0.0)
        if isinstance(d, Inserts):
            d.omit_base_inserts(x)
            d.sharp = True
        phi, seam = d.fields(x)
    ev = goals.evaluate(phi, seam, p=16, grad=False)
    fv = goals.metrics(ev)
    k = ev["k"]
    vdir = Path(verify_dir) if verify_dir else outdir / "verify"
    vdir.mkdir(exist_ok=True)
    # Conductivity levels: exact when few distinct values (layers, inserts); else 64 quantile bins.
    rounded = np.round(k, 1)
    levels = np.unique(rounded)
    if levels.size > 64:
        edges = np.quantile(k, np.linspace(0, 1, 65))
        idx = np.clip(np.searchsorted(edges, k, side="right") - 1, 0, 63)
        levels = np.array([k[idx == b].mean() if np.any(idx == b) else edges[b] for b in range(64)])
        level_of = idx
    else:
        level_of = np.searchsorted(levels, rounded)
    k_deck = levels[level_of]
    nx, ny, nz = grid.nx, grid.ny, grid.nz
    nid = lambda i, j, kk: (kk * (ny + 1) + j) * (nx + 1) + i + 1  # noqa: E731
    lines = ["*HEADING", f"ThermalSim graded spreader verification ({label}, refined x{refine})", "*NODE, NSET=NALL"]
    for kk in range(nz + 1):
        for j in range(ny + 1):
            for i in range(nx + 1):
                lines.append(f"{nid(i, j, kk)}, {grid.xe[i]:.9e}, {grid.ye[j]:.9e}, {grid.ze[kk]:.9e}")
    lines.append("*ELEMENT, TYPE=C3D8, ELSET=EALL")
    eid = lambda i, j, kk: (kk * ny + j) * nx + i + 1  # noqa: E731
    for kk in range(nz):
        for j in range(ny):
            for i in range(nx):
                n = [nid(i, j, kk), nid(i + 1, j, kk), nid(i + 1, j + 1, kk), nid(i, j + 1, kk),
                     nid(i, j, kk + 1), nid(i + 1, j, kk + 1), nid(i + 1, j + 1, kk + 1), nid(i, j + 1, kk + 1)]
                lines.append(f"{eid(i, j, kk)}, " + ", ".join(map(str, n)))
    for li, kv in enumerate(levels):
        members = np.nonzero(level_of == li)[0] + 1
        if members.size == 0:
            continue
        lines.append(f"*ELSET, ELSET=EK{li}")
        lines += [", ".join(map(str, members[a:a + 16])) for a in range(0, members.size, 16)]
        lines += [f"*MATERIAL, NAME=K{li}", "*CONDUCTIVITY", f"{kv:.6e}", "*DENSITY", "1.", "*SPECIFIC HEAT", "1.",
                  f"*SOLID SECTION, ELSET=EK{li}, MATERIAL=K{li}"]
    # Top nodes of each die (footprint coverage), for the comparison.
    top_nodes = [nid(i, j, nz) for j in range(ny + 1) for i in range(nx + 1)]
    lines.append("*NSET, NSET=NTOP")
    lines += [", ".join(map(str, top_nodes[a:a + 16])) for a in range(0, len(top_nodes), 16)]
    from setup import source_density
    NX, NY = np.meshgrid(grid.xe, grid.ye)
    die_nodes = {}
    for src in problem["sources"]:
        inside = source_density({**src, "map": None}, NX, NY) > 0
        die_nodes[src["id"]] = [int(nid(i, j, nz)) for j, i in zip(*np.nonzero(inside))]
    t0 = float(model.ex.t_inf.min())
    solver = "ITERATIVE CHOLESKY" if grid.n >= 150_000 else None
    heat_transfer = "*HEAT TRANSFER, STEADY STATE" + (f", SOLVER={solver}" if solver else "")
    lines += ["*INITIAL CONDITIONS, TYPE=TEMPERATURE", f"NALL, {t0}", "*STEP", heat_transfer, "1., 1."]
    # Heat input: per top element, the cell's heat over its area.
    top_e = [(eid(i, j, nz - 1), model.q[grid.idx[-1, j, i]] / grid.area_xy[j, i]) for j in range(ny) for i in range(nx)]
    lines.append("*DFLUX")
    lines += [f"{e}, S2, {v:.9e}" for e, v in top_e if v > 0]
    # Cooling: films (area-weighted h for partial faces), fixed temperatures as *BOUNDARY on the face's nodes.
    face_of = {"bottom": "F1", "top": "F2", "yMin": "F3", "xMax": "F4", "yMax": "F5", "xMin": "F6"}
    films, fixed = [], {}
    for c in problem["cooling"]:
        for side in (["xMin", "xMax", "yMin", "yMax"] if c["face"] == "sides" else [c["face"]]):
            fc, fa, _ = grid.face_cells(side)
            frac = np.ones(fc.size)
            if c.get("rectMm") and side in ("bottom", "top"):
                from conduction import rect_overlap
                x0, y0, x1, y1 = (v * MM for v in c["rectMm"])
                frac = (rect_overlap(grid.ye, y0, y1)[:, None] * rect_overlap(grid.xe, x0, x1)[None, :] / grid.area_xy).ravel()
            for cell, f in zip(fc, frac):
                if f <= 0:
                    continue
                kk, j, i = np.unravel_index(cell, grid.shape)
                if c.get("fixed"):
                    if f >= 0.5:
                        nodes = {"bottom": [(i, j, 0), (i + 1, j, 0), (i + 1, j + 1, 0), (i, j + 1, 0)],
                                 "top": [(i, j, nz), (i + 1, j, nz), (i + 1, j + 1, nz), (i, j + 1, nz)],
                                 "xMin": [(0, j, kk), (0, j + 1, kk), (0, j + 1, kk + 1), (0, j, kk + 1)],
                                 "xMax": [(nx, j, kk), (nx, j + 1, kk), (nx, j + 1, kk + 1), (nx, j, kk + 1)],
                                 "yMin": [(i, 0, kk), (i + 1, 0, kk), (i + 1, 0, kk + 1), (i, 0, kk + 1)],
                                 "yMax": [(i, ny, kk), (i + 1, ny, kk), (i + 1, ny, kk + 1), (i, ny, kk + 1)]}[side]
                        for nd in nodes:
                            node = nid(*nd)
                            if node in fixed and fixed[node] != c["ambientC"]:
                                raise ValueError("Conflicting fixed temperatures at a shared CalculiX boundary node.")
                            fixed[node] = c["ambientC"]
                else:
                    films.append(f"{eid(i, j, kk)}, {face_of[side]}, {c['ambientC']}, {c['hWPerM2K'] * f:.9e}")
    if films:
        lines.append("*FILM"); lines += films
    if fixed:
        lines.append("*BOUNDARY"); lines += [f"{n}, 11, 11, {v}" for n, v in sorted(fixed.items())]
    lines += ["*NODE PRINT, NSET=NTOP", "NT", "*END STEP"]
    (vdir / "job.inp").write_text("\n".join(lines) + "\n")
    expected = {"label": label, "referenceC": t0, "refine": refine, "cells": grid.n, "nodes": (nx + 1) * (ny + 1) * (nz + 1),
                "levels": int(levels.size), "quantisationMaxRelK": float(np.max(np.abs(k_deck - k) / k)),
                "fvFine": fv, "fvDesignGrid": entry["metrics"], "dieNodes": die_nodes}
    (vdir / "expected.json").write_text(json.dumps(expected))
    emit("verify", cells=grid.n, levels=int(levels.size))
    return expected


def main(argv):
    if len(argv) < 3 or argv[0] not in ("design", "verify"):
        print(__doc__, file=sys.stderr)
        return 2
    problem = json.loads(Path(argv[1]).read_text())
    outdir = Path(argv[2]); outdir.mkdir(parents=True, exist_ok=True)
    try:
        if argv[0] == "design":
            run(problem, outdir)
        else:
            refine = int(argv[argv.index("--refine") + 1]) if "--refine" in argv else 2
            label = argv[argv.index("--label") + 1] if "--label" in argv else "design"
            verify_dir = argv[argv.index("--verify-dir") + 1] if "--verify-dir" in argv else None
            verify(problem, outdir, refine, label, verify_dir)
    except ValueError as e:
        emit("error", message=str(e))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
