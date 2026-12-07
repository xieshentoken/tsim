"""The topology candidate loop on one STEP plate, end to end (used by test-topology-step.py and
for real plates; the TypeScript runner takes this role in phase 3).

    domain (worker topologyDomain) -> grid -> optimise -> finalists -> candidate.select ->
    topologyReconstruct writes the selected candidate's polygons -> topologyDomain reads the STEP
    back -> candidate.verify_readback -> worker "layer" -> worker "extrude"

One candidate id runs through every stage; the report says where it was checked.

    python3 -I scripts/topology_loop.py <domain-job.json> <settings.json> <outdir>
needs THERMAL_NUMERIC_PYTHON_DIR, THERMAL_OCP_PYTHON_DIR, GMSH_PYTHON_DIR (and gmsh's libraries).
"""
import json
import hashlib
import math
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
sys.path.insert(0, str(ROOT / "src/engine/topology/py"))

import numpy as np  # noqa: E402
import candidate as C  # noqa: E402
from domain import build  # noqa: E402
from model2d import Model  # noqa: E402
from optimize import Run  # noqa: E402
import calibration_contract as calibration_contract  # noqa: E402


def json_safe(value):
    """Strict JSON for native JS readers; unbounded diagnostic distances are null."""
    if hasattr(value, "item"):
        return json_safe(value.item())
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    return value


def write_report(outdir, report):
    path = outdir / "loop-report.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(json_safe(report), indent=2, allow_nan=False))
    tmp.replace(path)


def worker(command, job, tmp):
    job = {**job, "out": str(tmp / f"{command}-{time.time_ns()}.json"), "cacheDir": str(tmp / "cache")}
    (tmp / "cache").mkdir(exist_ok=True)
    path = tmp / f"{command}-job.json"
    path.write_text(json.dumps(job))
    r = subprocess.run([sys.executable, "-I", str(ROOT / "src/engine/cad/worker.py"), command, str(path)],
                       capture_output=True, text=True, timeout=3600, env=os.environ.copy())
    if not Path(job["out"]).exists():
        raise RuntimeError(f"worker {command} wrote no result: {r.stderr[-2000:]}")
    out = json.loads(Path(job["out"]).read_text())
    if not out.get("ok"):
        raise RuntimeError(f"worker {command} failed: {out.get('error')}\n{out.get('failure', {}).get('traceback', '')[-2000:]}")
    return out["result"]


def run_loop(domain_job, settings, outdir, log=print, *, desktop_budget=False, resume=False):
    """settings: cellMm, toolMm, ribMm, edgeClearanceMm, objective, limits (Δp limit as a multiple of
    the baseline: {"quantity": "pressureDropPa", "baselineFactor": f}), maxIterations, meshSizeMm."""
    outdir = Path(outdir); outdir.mkdir(parents=True, exist_ok=True)
    if resume:
        # Preserve any interrupted export, then create a new export from the restored design.
        previous = list(outdir.glob("*.step")) + list(outdir.glob("*.msh"))
        if previous:
            archive = outdir / "resume-archive" / str(time.time_ns()); archive.mkdir(parents=True)
            for file in previous:
                file.replace(archive / file.name)
    t0 = time.perf_counter()
    report = {"schemaVersion": 2, "fidelity": "depth-averaged-2d", "stages": {}}
    dom = worker("topologyDomain", domain_job, outdir)
    report["stages"]["domain"] = {"pins": len(dom["pins"]), "problems": dom["problems"], "seconds": round(time.perf_counter() - t0, 1)}
    log(f"domain: {len(dom['pins'])} pins, problems {dom['problems']}")
    if dom["problems"]:
        raise ValueError("Unsupported source geometry: " + "; ".join(dom["problems"]))
    cell, tool, rib, clear = (float(settings[k]) for k in ("cellMm", "toolMm", "ribMm", "edgeClearanceMm"))
    # Stop before allocating the grid or fine CNC rasters for oversized domains.
    nx = math.ceil((dom["base"]["xMax"] - dom["base"]["xMin"]) / cell)
    ny = math.ceil((dom["base"]["yMax"] - dom["base"]["yMin"]) / cell)
    if desktop_budget and (nx * ny > 30000 or max(nx, ny) > 600 or len(dom["pins"]) > 2000):
        raise ValueError("Source exceeds the bounded 2D study budget (30,000 grid cells / 600 per axis / 2,000 pins).")
    g = build(dom, cell, edge_clearance_mm=clear)
    report["grid"] = g["report"]
    if g["report"]["problems"]:
        # A clipped port or a keep-out in the band would make the optimised problem differ from the setup.
        report["problems"] = g["report"]["problems"]
        log("grid problems: " + "; ".join(g["report"]["problems"]))
        write_report(outdir, report)
        return report
    pb = g["problem"]; pb.inertia = 0.0
    calibrated_at = time.perf_counter()
    calibration = calibration_contract.prepare(pb, g["baseline"], settings.get("calibration"), domain_job["file"])
    calibration_contract.apply(pb, calibration)
    report["calibration"] = calibration
    report["stages"]["calibration"] = {"mode": calibration["mode"], "seconds": time.perf_counter() - calibrated_at}
    (outdir / "calibration.json").write_text(json.dumps(calibration, allow_nan=False, indent=2))
    base = calibration_contract.corrected(Model(pb).evaluate(g["baseline"])["values"], calibration)
    limits = []
    for lim in settings["limits"]:
        cap = lim["max"] if "max" in lim else lim["baselineFactor"] * base[lim["quantity"]]
        limits.append({"quantity": lim["quantity"], "max": cap})
    report["baseline"] = {k: base[k] for k in ("maxSurfaceC", "avgSurfaceC", "pressureDropPa")}
    report["grid"] = g["report"]
    log(f"grid {pb.nx} x {pb.ny} cells of {g['report']['cellMm']:.3g} mm; baseline on this grid {report['baseline']}")
    t1 = time.perf_counter()
    run = Run(pb, g["free"], {"objective": settings["objective"], "limits": limits,
                              "maxIterations": int(settings.get("maxIterations", 400)), **settings.get("optimiser", {}),
                              "dpRatio": calibration["dpRatio"], "sampleEvery": int(settings.get("sampleEvery", 10)),
                              "checkpointEvery": int(settings.get("checkpointEvery", 10)),
                              "provenance": {"sourceStepSha256": hashlib.sha256(Path(domain_job["file"]).read_bytes()).hexdigest(),
                                             "calibration": calibration, "domain": dom}},
              outdir=outdir / "optimisation", frozen_solid=g["frozenSolid"],
              log=lambda row: log(f"iteration {row['iteration']}: objective {row.get('objective')}"))
    if resume:
        if not run.resume():
            raise ValueError("Explicit resume needs a complete optimizer checkpoint")
    res = run.run()
    if res["status"] == "stopped":
        report["problems"] = ["Optimisation stopped; checkpoint and sampled states retained."]
        write_report(outdir, report)
        return report
    report["stages"]["optimise"] = {"status": res["status"], "iterations": res["iterations"], "finalists": len(res["finalists"]),
                                    "seconds": round(time.perf_counter() - t1, 1)}
    log(f"optimise: {res['status']} in {res['iterations']} iterations, {len(res['finalists'])} finalists")
    # Saved so selection and export can be re-run without optimising again (--from-finalists).
    (outdir / "domain.json").write_text(json.dumps(dom))
    np.savez(outdir / "finalists.npz", iterations=np.array([f["iteration"] for f in res["finalists"]]),
             objectives=np.array([np.nan if f["objective"] is None else f["objective"] for f in res["finalists"]]),
             rf=np.array([f["rf"] for f in res["finalists"]]))
    (outdir / "limits.json").write_text(json.dumps(limits))
    return select_and_export(dom, res["finalists"], limits, settings, domain_job, outdir, report, g, log, t0)


def select_and_export(dom, finalists, limits, settings, domain_job, outdir, report, g, log, t0):
    cell, tool, rib, clear = (float(settings[k]) for k in ("cellMm", "toolMm", "ribMm", "edgeClearanceMm"))
    try:
        return _select_and_export(dom, finalists, limits, settings, domain_job, outdir, report, g, log, cell, tool, rib, clear)
    finally:
        report["seconds"] = round(time.perf_counter() - t0, 1)
        write_report(outdir, report)


def _refine(g, finalists, limits, internal, settings, log, outdir=None, calibration=None):
    """Continue at the final beta from the best finalist with tightened internal limits."""
    pb = g["problem"]; pb.inertia = 0.0
    calibration = calibration or {"dpRatio": 1.0, "modelSettings": {"inertia": 0.0}}
    calibration_contract.apply(pb, calibration)
    best = min(finalists, key=lambda f: np.inf if f["objective"] is None else f["objective"])
    run = Run(pb, g["free"], {"objective": settings["objective"], "limits": internal, "betas": [32], "start": 0.5,
                              "maxIterations": int(settings.get("refineIterations", 80)), "move": 0.05, "moveFine": 0.05,
                              "robust": {"fromBeta": 1}, **settings.get("optimiser", {}), "dpRatio": calibration["dpRatio"],
                              "sampleEvery": int(settings.get("sampleEvery", 10)), "checkpointEvery": int(settings.get("checkpointEvery", 10)),
                              "provenance": {"calibration": calibration}},
              outdir=outdir, frozen_solid=g["frozenSolid"])
    if not outdir or not (Path(outdir) / "checkpoint.npz").exists() or not run.resume():
        run.x = np.clip(best["rf"][run.free], 0.0, 1.0)        # warm start from the finalist's filtered design
    res = run.run()
    if res["status"] == "stopped":
        raise InterruptedError("Manufacturing-limit refinement stopped; its checkpoint is retained for explicit resume.")
    log(f"  refinement: {res['status']} in {res['iterations']} iterations, {len(res['finalists'])} finalists")
    return res["finalists"]


def _select_and_export(dom, finalists, limits, settings, domain_job, outdir, report, g, log, cell, tool, rib, clear):
    calibration = report.get("calibration") or (json.loads((outdir / "calibration.json").read_text()) if (outdir / "calibration.json").exists() else {"dpRatio": 1.0, "modelSettings": {"inertia": 0.0}})
    report["calibration"] = calibration
    kw = dict(cell_mm=cell, edge_clearance_mm=clear, tool_mm=tool, rib_mm=rib, objective=settings["objective"],
              limits=limits, model_settings=calibration["modelSettings"], dp_ratio=calibration["dpRatio"], grid=g)
    sel = C.select(dom, finalists, **kw)
    report["corrections"] = []
    internal = [dict(l) for l in limits]
    # Milling narrows channels, so a design inside a limit can give a part outside it. From the
    # manufacturable finalists the milled/design ratio of each missed limit is known: tighten the
    # optimiser's internal limits by it and refine (at most twice).
    for round_ in range(int(settings.get("limitCorrections", 2))):
        made = [r for r in sel["rows"] if r["check"]["manufacturable"]]
        if sel["selected"] or not made:
            break
        best = min(made, key=lambda r: max(l["value"] / l["max"] for l in r["limits"]))
        over = {l["quantity"]: l["value"] / l["max"] for l in best["limits"] if not l["ok"]}
        for l in internal:
            if l["quantity"] in over:
                l["max"] = l["max"] / over[l["quantity"]] * 0.98
        report["corrections"].append({"round": round_ + 1, "overshoot": over, "internalLimits": [dict(l) for l in internal]})
        log(f"correction {round_ + 1}: milled parts exceed {over}; internal limits now {[(l['quantity'], round(l['max'], 2)) for l in internal]}")
        finalists = _refine(g, sel["rows"] and [{"iteration": r["iteration"], "objective": r["designObjective"], "rf": f["rf"]}
                                                 for r, f in zip(sel["rows"], finalists)], limits, internal, settings, log,
                            outdir / f"refinement-{round_ + 1}", calibration)
        sel = C.select(dom, finalists, **kw)
    report["finalists"] = [{"iteration": r["iteration"], "designObjective": r["designObjective"], "id": r["candidate"]["id"],
                            "manufacturable": r["check"]["manufacturable"], "problems": r["check"]["problems"],
                            "values": {k: r["values"][k] for k in ("maxSurfaceC", "pressureDropPa")},
                            "limits": r["limits"], "measures": r["check"]["measures"], "marginMm": r["candidate"]["marginMm"],
                            "islands": len(r["candidate"]["islands"]),
                            "limitsOk": all(l["ok"] for l in r["limits"]), "eligible": r["eligible"]} for r in sel["rows"]]
    for f in report["finalists"]:
        log(f"  finalist {f['iteration']}: {f['id'][:12]} manufacturable {f['manufacturable']} {f['problems'][:2]}; "
            f"limits {[(l['quantity'], round(l['value'], 2), round(l['max'], 2)) for l in f['limits']]}; max {f['values']['maxSurfaceC']:.2f} °C")
    if not sel["selected"]:
        report["problems"] = sel["problems"]
        log("no eligible finalist: " + "; ".join(sel["problems"]))
        return report
    chosen = sel["selected"]
    cand = chosen["candidate"]
    report["selected"] = {"id": cand["id"], "iteration": chosen["iteration"], "values": chosen["values"],
                          "check": chosen["check"], "limits": chosen["limits"], "islands": len(cand["islands"])}
    log(f"selected candidate {cand['id'][:12]} (iteration {chosen['iteration']}): {chosen['values'][settings['objective']]:.3f}; "
        f"manufacturable {chosen['check']['manufacturable']}")
    exported = []
    seen = set()
    ordered = [chosen] + sorted((row for row in sel["rows"] if row["eligible"] and row is not chosen),
                               key=lambda row: row["values"][settings["objective"]])
    count = int(settings.get("exportCount", 1))
    if not 1 <= count <= 5:
        raise ValueError("exportCount must be between 1 and 5")
    for row in ordered:
        if row["candidate"]["id"] in seen:
            continue
        seen.add(row["candidate"]["id"])
        if len(exported) >= count:
            break
        primary = row is chosen
        filename = f"{Path(domain_job['file']).stem}-topology-1.step" if primary else f"candidate-{row['candidate']['id']}.step"
        entry = _export_one(row, filename, dom, domain_job, settings, outdir, cell, clear, tool, rib,
                            calibration, log, primary)
        exported.append(entry)
        if primary:
            report["stages"].update(entry["stages"])
            report["candidateFile"] = entry["file"]
            report["sameCandidate"] = entry["sameCandidate"]
    report["candidates"] = exported

    return report


def _export_one(chosen, filename, dom, domain_job, settings, outdir, cell, clear, tool, rib, calibration, log, selected):
    started = time.perf_counter()
    cand = chosen["candidate"]
    step = outdir / filename
    stages = {}
    rec = worker("topologyReconstruct", {"file": domain_job["file"], "candidate": str(step), "floorZ": dom["floorZ"], "coverZ": dom["coverZ"],
                                         "cavity": dom["cavity"], "islands": cand["islands"], "candidateId": cand["id"]}, outdir)
    stages["export"] = {k: rec.get(k) for k in ("ok", "problems", "valid", "solids", "volumeMm3", "expectedVolumeMm3", "sha256")}
    if not rec["ok"]:
        raise ValueError("Candidate export failed: " + "; ".join(rec["problems"]))
    stages["export"]["seconds"] = time.perf_counter() - started
    phase_started = time.perf_counter()
    plate_region = domain_job["bodies"][0]["region"]
    back = worker("topologyDomain", {**domain_job, "file": str(step), "bodies": [{"index": 0, "region": plate_region}], "heat": dom["heat"]}, outdir)
    vr = C.verify_readback(cand, back, dom, cell, clear, model_settings=calibration["modelSettings"], dp_ratio=calibration["dpRatio"])
    recheck = C.check({**cand, "islands": [p["points"] for p in back["pins"]]}, dom, tool, rib)
    stages["readback"] = {**vr, "recheckManufacturable": recheck["manufacturable"], "recheckProblems": recheck["problems"]}
    stages["readback"]["seconds"] = time.perf_counter() - phase_started
    log(f"readback: same {vr['same']} (Hausdorff {vr['hausdorffMm']:.1e} mm, area {vr['areaRelativeError']:.1e}, layout {vr['sameLayout']}); "
        f"re-check manufacturable {recheck['manufacturable']}")
    m_ports = [{"name": p["id"], "center": [p["center"][0] / 1000, p["center"][1] / 1000], "diameter": p["diameter"] / 1000} for p in dom["ports"]]
    outline = {"kind": "rectangle", "min": [dom["cavity"]["xMin"] / 1000, dom["cavity"]["yMin"] / 1000],
               "max": [dom["cavity"]["xMax"] / 1000, dom["cavity"]["yMax"] / 1000]}
    common = {"file": str(step), "bodies": [{"index": 0, "region": "plate"}], "fluidRegion": "water", "outline": outline,
              "ports": m_ports, "sizes": [], "baseSize": 2 * settings.get("meshSizeMm", 1.0) / 1000}
    phase_started = time.perf_counter()
    lay = worker("layer", common, outdir)
    stages["layer"] = {"pins": lay["pins"], "problems": lay["problems"], "fluidVolumeMm3": lay["fluidVolume"] * 1e9}
    stages["layer"]["seconds"] = time.perf_counter() - phase_started
    msh = outdir / ("candidate.msh" if selected else f"candidate-{cand['id']}.msh")
    phase_started = time.perf_counter()
    worker("extrude", {**common, "size": settings.get("meshSizeMm", 1.0) / 1000, "layers": 6, "quads": False, "msh": str(msh),
                       "patches": [{"name": p["name"], "kind": "port", "port": p["name"], "center": p["center"], "radius": p["diameter"] / 2} for p in m_ports]}, outdir)
    stages["mesh"] = {"file": str(msh), "bytes": msh.stat().st_size if msh.exists() else 0}
    stages["mesh"]["seconds"] = time.perf_counter() - phase_started

    same_candidate = bool(vr["same"] and recheck["manufacturable"] and chosen["check"]["manufacturable"]
                                   and lay["pins"] == len(cand["islands"]) and not lay["problems"])
    return {"id": cand["id"], "file": str(step), "sha256": rec["sha256"], "selected": selected,
            "iteration": chosen["iteration"], "values": chosen["values"], "limits": chosen["limits"],
            "check": chosen["check"], "islands": len(cand["islands"]), "sameCandidate": same_candidate,
            "stages": stages, "seconds": round(time.perf_counter() - started, 4),
            "calibrationSha256": calibration.get("sha256")}


def from_finalists(domain_job, settings, outdir, log=print):
    """Selection and export again from a finished run's saved finalists (no optimisation)."""
    outdir = Path(outdir)
    t0 = time.perf_counter()
    dom = json.loads((outdir / "domain.json").read_text())
    limits = json.loads((outdir / "limits.json").read_text())
    with np.load(outdir / "finalists.npz", allow_pickle=False) as d:
        finalists = [{"iteration": int(i), "objective": None if np.isnan(o) else float(o), "rf": rf}
                     for i, o, rf in zip(d["iterations"], d["objectives"], d["rf"])]
    g = build(dom, float(settings["cellMm"]), edge_clearance_mm=float(settings["edgeClearanceMm"]))
    report = {"stages": {}, "fromFinalists": True, "grid": g["report"]}
    if g["report"]["problems"]:
        report["problems"] = g["report"]["problems"]
        return report
    return select_and_export(dom, finalists, limits, settings, domain_job, outdir, report, g, log, t0)


if __name__ == "__main__":
    job, settings, out = (Path(a) for a in sys.argv[1:4])
    fn = from_finalists if "--from-finalists" in sys.argv else run_loop
    options = {"desktop_budget": "--desktop-budget" in sys.argv, "resume": "--resume" in sys.argv} if fn is run_loop else {}
    rep = fn(json.loads(job.read_text()), json.loads(settings.read_text()), out, log=lambda m: print(m, flush=True), **options)
    print(json.dumps({k: rep.get(k) for k in ("sameCandidate", "selected", "problems", "seconds")}, indent=1, default=str)[:3000])
