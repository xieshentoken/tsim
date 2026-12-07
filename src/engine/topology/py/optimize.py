"""Topology optimisation loop (docs/topology-optimisation.md §5, §7).

Design x on the free cells -> Helmholtz filter -> projection (beta, eta) -> physical density rho
-> reduced model (model2d) -> goal functions and adjoint gradients -> MMA.

- Stage 1: Stokes-Brinkman flow with beta continuation.
- Robust formulation (from `robust.fromBeta`): the eroded, nominal and dilated designs
  (eta = 0.5 + d, 0.5, 0.5 - d) are all evaluated. MMA minimises a bound t >= f0 of all three,
  and every limit holds for all three. Grey, threshold-hugging walls cannot satisfy that, so the
  thresholded part keeps the optimised performance.
- Optional stage 2: inertia on, with an eddy viscosity, small move limit.

Checkpoints let a run resume after a restart; a STOP file in the output folder ends it cleanly.

    python3 -I optimize.py run <problem.npz> <settings.json> <outdir> [--resume]
"""
import json
import hashlib
import os
import sys
import time
from pathlib import Path

# Run with -I: the pinned numeric runtime is found through THERMAL_NUMERIC_PYTHON_DIR, not PYTHONPATH.
if os.environ.get("THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np  # noqa: E402
from filters import Design  # noqa: E402
from mma import MMA  # noqa: E402
from model2d import Fluid, Model, Problem  # noqa: E402

TEMPERATURE = {"pnormSurfaceC", "avgSurfaceC", "maxSurfaceC"}
DEFAULTS = {
    "objective": "pnormSurfaceC",
    "limits": [],                    # [{"quantity": ..., "max": ...}]
    "filterRadius": None,            # m; default 2 cells
    "betas": [1, 2, 4, 8, 16, 32],
    "itersPerBeta": 40,
    "minItersPerBeta": 15,
    "changeTol": 0.01,
    "objectiveTol": 1e-4,
    "maxIterations": 400,
    "move": 0.2,
    "moveFine": 0.1,                 # from beta >= 16
    "start": 0.7,
    "pNorm": {"1": 8, "8": 16},      # p from the given beta on
    "qRamp": {"1": 1, "8": 3},       # RAMP q of conductivity and base coupling from the given beta on
    "qFlow": None,                   # RAMP q of flow resistance (table like qRamp); None: same as qRamp
    "robust": "auto",                # "auto": on for temperature goals; None/False: off; or {"deltaEta", "fromBeta"}
    "dpRatio": 1.0,                  # calibration: 3D dp / reduced-model dp (limits only)
    "inertialStage": None,           # {"eddyViscosity": m2/s, "iterations": 40, "move": 0.05}
    "checkpointEvery": 10,
    "sampleEvery": 10,                 # nominal rho/u/v/p/Td/Tb snapshots; 0 disables samples
    "provenance": None,                # source/spec/calibration identity supplied by study runner
    "stallWindow": 20,               # final beta: stop when the best of the last window gains < stallTol
    "stallTol": 1e-3,
    "finalists": 6,                  # best feasible iterates at the final beta handed to candidate.select
}
ROBUST_DEFAULT = {"deltaEta": 0.1, "fromBeta": 16}   # 16 vs 8: same or better part, ~7 % faster (phase 2a)


def p_for(beta, table, default=8):
    p = default
    for b, v in sorted(((float(k), v) for k, v in table.items())):
        if beta >= b:
            p = v
    return p


def grey(rho, free):
    r = rho[free]
    return float(np.mean(4 * r * (1 - r))) if r.size else 0.0


class Run:
    def __init__(self, problem, free, settings, outdir=None, log=None, frozen_solid=None):
        """free: design cells; cavity cells that are neither free nor frozen_solid stay coolant (ports)."""
        self.pb = problem
        self.s = {**DEFAULTS, **(settings or {})}
        seal = hashlib.sha256()
        for name, value in sorted(vars(problem).items()):
            seal.update(name.encode())
            if isinstance(value, np.ndarray):
                seal.update(str((value.shape, str(value.dtype))).encode()); seal.update(value.tobytes())
            else:
                seal.update(json.dumps(vars(value) if hasattr(value, "__dict__") else value, sort_keys=True, allow_nan=False).encode())
        seal.update(np.asarray(free, bool).tobytes())
        if frozen_solid is not None:
            seal.update(np.asarray(frozen_solid, bool).tobytes())
        seal.update(json.dumps({k: v for k, v in self.s.items() if k not in ("maxIterations", "sampleEvery", "checkpointEvery")}, sort_keys=True, allow_nan=False).encode())
        self.input_identity = seal.hexdigest()
        self.free = np.asarray(free, bool) & problem.cavity
        frozen = np.where(problem.cavity, 1.0, 0.0)
        if frozen_solid is not None:
            solid = np.asarray(frozen_solid, bool)
            if (solid & (problem.inlet | problem.outlet)).any():
                raise ValueError("a frozen solid area covers a port")
            self.free &= ~solid
            frozen[solid] = 0.0
        self.frozen = frozen
        problem.inertia = 1.0 if self.s.get("stage1Inertia") else 0.0   # stage 1: Stokes-Brinkman
        radius = self.s["filterRadius"] or 2 * problem.h
        self.design = Design((problem.ny, problem.nx), problem.h, radius, self.free, frozen)
        self.model = Model(problem)
        self.outdir = Path(outdir) if outdir else None
        if self.outdir:
            self.outdir.mkdir(parents=True, exist_ok=True)
        self.sample_paths = []
        self.log = log or (lambda row: None)
        rb = self.s["robust"]
        thermal = self.s["objective"] in TEMPERATURE or any(l["quantity"] in TEMPERATURE for l in self.s["limits"])
        self.robust = ({**ROBUST_DEFAULT} if (rb == "auto" and thermal) or rb is True else
                       ({**ROBUST_DEFAULT, **rb} if isinstance(rb, dict) else None))
        self.robust_on = False
        self.m = len(self.s["limits"])
        self.mma = MMA(self.design.n, self.m, move=self.s["move"])
        self.x = np.full(self.design.n, float(self.s["start"]))
        self.bi, self.it, self.at_beta, self.stage = 0, 0, 0, 1
        self.flow_x = {}
        self.history = []
        self.f_ref = None
        self.last_change = 1.0
        self.t_pending = False
        self.best = None                 # (objective, x) of the best feasible iterate at the final beta
        self.finalists = []              # [(objective, iteration, x)] best feasible iterates at the final beta

    # ------------------------------------------------------------------ evaluation

    def _value(self, values, rho, name):
        if name == "fluidFraction":
            return float(rho[self.free].mean())
        if name == "maxSurfaceC":
            return values["pnormSurfaceC"]           # smooth surrogate; the exact max is reported
        return values[name]

    def _set_continuation(self, beta):
        q = float(p_for(beta, self.s["qRamp"], self.pb.q_k))
        self.pb.q_k = self.pb.q_h = q
        self.pb.q_alpha = float(p_for(beta, self.s["qFlow"], self.pb.q_alpha)) if self.s["qFlow"] else q
        return p_for(beta, self.s["pNorm"])

    def evaluate_one(self, x, beta, eta, p):
        """One design variant: scaled objective and limits with their gradients w.r.t. x."""
        rho, rf = self.design.physical(x, beta, eta)
        state = self.model.evaluate(rho, x0=self.flow_x.get(eta))
        values = self.model.functions(state, p)
        names = {self.s["objective"]} | {l["quantity"] for l in self.s["limits"]}
        model_names = sorted({("pnormSurfaceC" if n == "maxSurfaceC" else n) for n in names} - {"fluidFraction"})
        g_rho = self.model.gradients(state, model_names, p)
        frac_grad = np.where(self.free, 1.0 / self.free.sum(), 0.0)
        def grad(name):
            g = frac_grad if name == "fluidFraction" else g_rho["pnormSurfaceC" if name == "maxSurfaceC" else name]
            return self.design.chain(g, rf, beta, eta)
        obj = self.s["objective"]
        v0 = self._value(values, rho, obj)
        shift = self.pb.t_in if obj in TEMPERATURE else 0.0
        if self.f_ref is None:
            self.f_ref = max(abs(v0 - shift), 1e-12)
        f0 = 10 * (v0 - shift) / self.f_ref
        df0 = 10 * grad(obj) / self.f_ref
        g, dg = [], []
        for lim in self.s["limits"]:
            q, cap = lim["quantity"], float(lim["max"])
            scale = self.s["dpRatio"] if q == "pressureDropPa" else 1.0
            if q in TEMPERATURE:   # a limit on the rise above the inlet
                g.append((self._value(values, rho, q) - self.pb.t_in) / (cap - self.pb.t_in) - 1)
                dg.append(grad(q) / (cap - self.pb.t_in))
            else:
                g.append(scale * self._value(values, rho, q) / cap - 1)
                dg.append(scale * grad(q) / cap)
        self.flow_x[eta] = state["flow"]["x"]
        timings = dict(self.model.timing)
        if eta == 0.5 and self.outdir and self.s["sampleEvery"] and self.it % int(self.s["sampleEvery"]) == 0:
            self._sample(state, x, rf, beta, p, values, g_rho, timings)
        return {"f0": f0, "df0": df0, "g": np.array(g), "dg": np.array(dg).reshape(len(g), -1),
                "values": values, "rho": rho, "rf": rf, "method": state["flow"]["method"], "timings": timings}

    def evaluate(self, beta):
        """MMA inputs (F, dF, G, dG) for the current mode, and the variants' results."""
        p = self._set_continuation(beta)
        n = self.design.n
        if not self.robust_on:
            r = self.evaluate_one(self.x, beta, 0.5, p)
            return r["f0"], r["df0"], r["g"], r["dg"], {"nominal": r, "variants": [r], "p": p, "report": r["f0"]}
        d = self.robust["deltaEta"]
        xd = self.x[:n]
        variants = [self.evaluate_one(xd, beta, eta, p) for eta in (0.5 + d, 0.5, 0.5 - d)]
        worst = max(v["f0"] for v in variants)
        if self.t_pending:
            self.x[n] = 1.02 * worst
            self.t_pending = False
        t = self.x[n]
        G = [v["f0"] - t for v in variants] + [gi for v in variants for gi in v["g"]]
        dG = [np.append(v["df0"], -1.0) for v in variants] + [np.append(row, 0.0) for v in variants for row in v["dg"]]
        F, dF = t, np.append(np.zeros(n), 1.0)
        return F, dF, np.array(G), np.array(dG), {"nominal": variants[1], "variants": variants, "p": p, "report": worst}

    def _start_robust(self):
        n = self.design.n
        self.robust_on = True
        self.x = np.append(self.x[:n], 0.0)
        self.t_pending = True
        xmax = np.append(np.ones(n), 1e3)
        self.mma = MMA(n + 1, 3 + 3 * self.m, xmin=0.0, xmax=xmax, move=self.mma.move)

    def _sample(self, state, design, filtered, beta, p, values, gradients, timings):
        """Physics states, never screenshots or surrogate labels; isolated per optimisation phase."""
        directory = self.outdir / "samples"
        directory.mkdir(exist_ok=True)
        name = f"iteration-{self.it:06d}.npz"
        fields = self.model._unpack(state["flow"]["x"], self.model.flow_layout)
        thermal = self.model._unpack(state["thermal"]["y"], self.model.thermal_layout)
        tmp = directory / ("." + name)
        data = {"rho": state["rho"], "design": design, "filtered": filtered, **fields, **thermal,
                "cavity": self.pb.cavity, "inlet": self.pb.inlet, "outlet": self.pb.outlet,
                "free": self.free, "qHeatWm2": self.pb.q_heat}
        data.update({"gradient_" + name: g * (self.s["dpRatio"] if name == "pressureDropPa" else 1) for name, g in gradients.items()})
        np.savez_compressed(tmp, **data)
        os.replace(tmp, directory / name)
        heat, carried = self.model.energy_balance(state)
        meta = {"schemaVersion": 1, "fidelity": "depth-averaged-2d", "iteration": self.it,
                "beta": beta, "pNorm": p, "stage": self.stage,
                "values": {**values, "rawPressureDropPa": values["pressureDropPa"], "pressureDropPa": values["pressureDropPa"] * self.s["dpRatio"]}, "timingsSeconds": timings,
                "energy": {"inputW": heat, "outputW": carried}, "provenance": self.s.get("provenance"),
                "units": {"length": "m", "temperature": "C", "pressure": "Pa", "velocity": "m/s"},
                "densityConvention": "1=coolant,0=stock", "shape": [self.pb.ny, self.pb.nx],
                "cellM": self.pb.h, "channelHeightM": self.pb.H, "baseThicknessM": self.pb.Hb,
                "sha256": hashlib.sha256((directory / name).read_bytes()).hexdigest(), "file": name}
        meta_file = directory / name.replace(".npz", ".json")
        part = meta_file.with_suffix(".part")
        part.write_text(json.dumps(meta, allow_nan=False, indent=2))
        os.replace(part, meta_file)

    # ------------------------------------------------------------------ checkpoints

    def checkpoint(self):
        if not self.outdir:
            return
        st = self.mma.state()
        data = {"x": self.x,
                "schemaVersion": np.array([2]), "inputIdentity": np.array([self.input_identity]),
                "bestMeta": np.array([self.best[0], self.best[2]]) if self.best else np.zeros(0),
                "bestX": self.best[1] if self.best else np.zeros(0),
                "finalistMeta": np.array([[obj, it] for obj, it, x in self.finalists]).reshape(-1, 2),
                "finalistX": np.array([x for obj, it, x in self.finalists]) if self.finalists else np.zeros((0, self.x.size)),
                "counters": np.array([self.bi, self.it, self.at_beta, self.stage, st["k"], int(self.robust_on), int(self.t_pending)]),
                "scalars": np.array([self.f_ref or 0.0, st["move"], self.last_change]),
                "flow_etas": np.array(sorted(self.flow_x))}
        for i, eta in enumerate(sorted(self.flow_x)):
            data[f"flow_x_{i}"] = self.flow_x[eta]
        for name in ("xold1", "xold2", "low", "upp"):
            data["mma_" + name] = st[name] if st[name] is not None else np.zeros(0)
        tmp = self.outdir / ".checkpoint.part.npz"
        np.savez(tmp, **data)
        os.replace(tmp, self.outdir / "checkpoint.npz")

    def resume(self):
        path = self.outdir / "checkpoint.npz"
        if not path.exists():
            return False
        with np.load(path, allow_pickle=False) as d:
            if "schemaVersion" not in d or int(d["schemaVersion"][0]) != 2 or str(d["inputIdentity"][0]) != self.input_identity:
                raise ValueError("Checkpoint version or frozen physical/design inputs differ; create a new run.")
            self.bi, self.it, self.at_beta, self.stage, k, robust_on, t_pending = (int(v) for v in d["counters"])
            if robust_on:
                self._start_robust()
            if d["x"].shape != self.x.shape:
                raise ValueError("The checkpoint belongs to a different design grid.")
            self.x = d["x"].copy()
            self.t_pending = bool(t_pending)
            self.flow_x = {float(eta): d[f"flow_x_{i}"].copy() for i, eta in enumerate(d["flow_etas"])}
            f_ref, move, self.last_change = (float(v) for v in d["scalars"])
            self.f_ref = f_ref or None
            self.mma.load({"k": k, "move": move, **{n: d["mma_" + n] for n in ("xold1", "xold2", "low", "upp")}})
            self.best = (float(d["bestMeta"][0]), d["bestX"].copy(), int(d["bestMeta"][1])) if d["bestMeta"].size else None
            self.finalists = [(float(meta[0]), int(meta[1]), x.copy()) for meta, x in zip(d["finalistMeta"], d["finalistX"])]
        hist = self.outdir / "history.jsonl"
        if hist.exists():
            rows = [json.loads(line) for line in hist.read_text().splitlines() if line.strip()]
            self.history = [r for r in rows if r["iteration"] < self.it]
            hist.write_text("".join(json.dumps(r) + "\n" for r in self.history))
        if self.stage == 2:
            self._enter_inertial(reset=False)
        return True

    def _record(self, row, t0):
        row["seconds"] = round(time.perf_counter() - t0, 3)
        self.history.append(row)
        self.log(row)
        if self.outdir:
            with (self.outdir / "history.jsonl").open("a") as out:
                out.write(json.dumps(row) + "\n")

    def _stop_requested(self):
        return bool(self.outdir) and ((self.outdir / "STOP").exists() or
                                     (self.outdir.parent.parent / "CANCEL").exists())

    def _stalled(self, row):
        """At the final beta the design jitters (cells flip) without gaining: stop when the best
        feasible objective of the last window is within stallTol of the window before."""
        w = int(self.s["stallWindow"])
        rows = [r for r in self.history if r["beta"] == row["beta"] and r["stage"] == row["stage"]] + [row]
        if len(rows) < 2 * w or not row["feasible"]:
            return False
        best = lambda part: min((r["objective"] for r in part if r["feasible"]), default=None)
        recent, before = best(rows[-w:]), best(rows[-2 * w:-w])
        return recent is not None and before is not None and recent >= before - self.s["stallTol"] * abs(before)

    def _enter_inertial(self, reset=True):
        cfg = self.s["inertialStage"]
        self.pb.inertia = 1.0
        self.pb.eddy_viscosity = float(cfg.get("eddyViscosity", 0.0))
        if reset:
            self.mma.reset()
        self.mma.move = float(cfg.get("move", 0.05))

    # ------------------------------------------------------------------ the loop

    def run(self):
        betas = self.s["betas"]
        status = "maxIterations"
        stage2_iters = int((self.s["inertialStage"] or {}).get("iterations", 0))
        if self.robust and not self.robust_on and betas[self.bi] >= self.robust["fromBeta"]:
            self._start_robust()
        while self.it < self.s["maxIterations"] + (stage2_iters if self.stage == 2 else 0):
            beta = betas[self.bi]
            t0 = time.perf_counter()
            F, dF, G, dG, info = self.evaluate(beta)
            nom = info["nominal"]
            row = {"iteration": self.it, "stage": self.stage, "beta": beta, "p": info["p"], "q": self.pb.q_alpha,
                   "robust": self.robust_on, "objective": info["report"],
                   "variants": [v["f0"] for v in info["variants"]] if self.robust_on else None,
                   "limits": nom["g"].tolist(), "change": self.last_change,
                   "feasible": all(bool((v["g"] <= 1e-3).all()) for v in info["variants"]),   # real limits, every variant
                   "grey": grey(nom["rho"], self.free), "fluidFraction": float(nom["rho"][self.free].mean()),
                   "values": {**{k: round(v, 6) for k, v in nom["values"].items()},
                              "rawPressureDropPa": nom["values"]["pressureDropPa"], "pressureDropPa": nom["values"]["pressureDropPa"] * self.s["dpRatio"]}, "flow": nom["method"],
                   "timingsSeconds": {k: sum(v["timings"].get(k, 0) for v in info["variants"])
                                      for k in ("flow", "thermal", "adjoint")}}
            if self._stop_requested():
                self.checkpoint()
                status = "stopped"
                break
            hist = [r["objective"] for r in self.history[-5:] if r["beta"] == beta and r["stage"] == self.stage]
            steady = len(hist) == 5 and max(hist) - min(hist) <= self.s["objectiveTol"] * max(abs(info["report"]), 1e-12)
            final = (self.stage == 1 and self.bi == len(betas) - 1) or self.stage == 2
            if final and row["feasible"] and (self.best is None or row["objective"] < self.best[0]):
                self.best = (row["objective"], self.x.copy(), self.it)
            if final and row["feasible"]:
                self.finalists = sorted(self.finalists + [(row["objective"], self.it, self.x.copy())], key=lambda t: t[0])[:int(self.s["finalists"])]
            steady = steady or (final and self._stalled(row))
            if self.stage == 1:
                stage_done = (self.at_beta >= self.s["minItersPerBeta"] and self.last_change < self.s["changeTol"]) \
                    or self.at_beta >= self.s["itersPerBeta"]
                if stage_done and self.bi < len(betas) - 1:
                    self._record(row, t0)
                    self.bi += 1; self.at_beta = 0; self.it += 1
                    self.mma.reset()
                    if betas[self.bi] >= 16:
                        self.mma.move = self.s["moveFine"]
                    if self.robust and not self.robust_on and betas[self.bi] >= self.robust["fromBeta"]:
                        self._start_robust()
                    continue
                if self.bi == len(betas) - 1 and (self.last_change < self.s["changeTol"] or self._stalled(row)) and steady:
                    self._record(row, t0)
                    if self.s["inertialStage"]:
                        self.stage = 2; self.it += 1; self.at_beta = 0
                        self._enter_inertial()
                        continue
                    status = "converged"
                    break
            elif self.at_beta >= stage2_iters or ((self.last_change < self.s["changeTol"] or self._stalled(row)) and steady):
                self._record(row, t0)
                status = "converged"
                break
            xnew = self.mma.update(self.x, F, dF, G, dG)
            n = self.design.n
            self.last_change = float(np.abs(xnew[:n] - self.x[:n]).max())
            self.x = xnew
            self._record(row, t0)
            self.it += 1; self.at_beta += 1
            if self.it % self.s["checkpointEvery"] == 0:
                self.checkpoint()
        self.checkpoint()
        n = self.design.n
        best_iteration = None
        if self.best is not None and status != "stopped":
            best_iteration = self.best[2]
            self.x = self.best[1]
        rho, rf = self.design.physical(self.x[:n], betas[self.bi])
        # What a part can be: every free cell coolant or stock. Its performance against the last
        # iterate is the thresholding penalty (exact CNC enforcement follows in phase 2).
        binary = np.where(self.free, (rho > 0.5).astype(float), self.frozen)
        state = self.model.evaluate(binary, x0=self.flow_x.get(0.5))
        bvals = self.model.functions(state, p_for(betas[self.bi], self.s["pNorm"]))
        bvals["fluidFraction"] = float(binary[self.free].mean())
        # Finalists for candidate.select: the best feasible iterates at the final beta and the last
        # iterate. Which one wins is decided on the manufacturable candidates, not here.
        beta = betas[self.bi]
        finalists = [{"iteration": it, "objective": obj, "rf": self.design.physical(x[:n], beta)[1]} for obj, it, x in self.finalists]
        if not any(f["iteration"] == self.it for f in finalists):
            finalists.append({"iteration": self.it, "objective": self.history[-1]["objective"] if self.history else None, "rf": rf})
        return {"status": status, "iterations": self.it, "bestIteration": best_iteration, "x": self.x[:n], "rho": rho,
                "binary": binary, "binaryValues": bvals, "history": self.history, "finalists": finalists}


# ---------------------------------------------------------------------- worker entry

PROBLEM_KEYS = ("nx", "ny", "h", "H", "Hb", "k_rib", "k_base", "flow", "t_in", "alpha_ratio", "c_f", "c_h")


def load_problem(path):
    with np.load(path, allow_pickle=False) as d:
        scalars = {k: (int(d[k]) if k in ("nx", "ny") else float(d[k])) for k in PROBLEM_KEYS if k in d}
        fluid = Fluid(**{k: float(d["fluid_" + k]) for k in ("density", "viscosity", "cp", "conductivity") if "fluid_" + k in d})
        pb = Problem(**scalars, cavity=d["cavity"], inlet=d["inlet"], outlet=d["outlet"], q_heat=d["q_heat"], fluid=fluid)
        free = d["free"] if "free" in d else (pb.cavity & ~pb.inlet & ~pb.outlet)
        frozen_solid = d["frozen_solid"] if "frozen_solid" in d else None
    return pb, free, frozen_solid


def main(argv):
    if len(argv) < 4 or argv[0] != "run":
        print(__doc__, file=sys.stderr)
        return 2
    pb, free, frozen_solid = load_problem(argv[1])
    settings = json.loads(Path(argv[2]).read_text())
    outdir = Path(argv[3]); outdir.mkdir(parents=True, exist_ok=True)
    emit = lambda row: print(json.dumps({"event": "iteration", **row}), flush=True)
    run = Run(pb, free, settings, outdir, emit, frozen_solid)
    if "--resume" in argv:
        run.resume()
    result = run.run()
    np.savez(outdir / "result.npz", x=result["x"], rho=result["rho"], binary=result["binary"])
    summary = {"status": result["status"], "iterations": result["iterations"], "binary": result["binaryValues"],
               "final": result["history"][-1] if result["history"] else None}
    (outdir / "result.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps({"event": "done", **summary}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
