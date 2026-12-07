"""Independent checks on the final physical dimensions and rounded recipe."""
from itertools import combinations
from math import hypot, isfinite

import numpy as np


def signed_distance(x, y, insert):
    hx = (insert["x1Mm"] - insert["x0Mm"]) / 2
    hy = (insert["y1Mm"] - insert["y0Mm"]) / 2
    dx = abs(x - insert["x0Mm"] - hx) - (hx - insert["cornerRadiusMm"])
    dy = abs(y - insert["y0Mm"] - hy) - (hy - insert["cornerRadiusMm"])
    return hypot(max(dx, 0), max(dy, 0)) + min(max(dx, dy), 0) - insert["cornerRadiusMm"]


def final_candidate(problem, geometry, ev, budget_m3, goals, stopped):
    problems = []
    kind = geometry["kind"]
    if stopped:
        problems.append("The computation stopped before completing the optimisation.")
    metrics = goals.metrics(ev)
    if not all(isfinite(metrics[k]) for k in ("maxDieSurfaceC", "heatInW", "heatOutW")):
        problems.append("The temperature or heat balance is non-finite.")
    elif abs(metrics["heatOutW"] - metrics["heatInW"]) > 1e-4 * max(1, metrics["heatInW"]):
        problems.append("The finite-volume heat balance did not pass.")
    for (i, limit), value in zip(goals.cte_limits, ev["cte"]):
        if not isfinite(value) or value > limit * (1 + 1e-6):
            problems.append(f"CTE exceeds the limit under {goals.sources[i]['id']}.")
    if kind == "free":
        if budget_m3 is not None and ev["diamondM3"] > budget_m3 * (1 + 1e-6):
            problems.append("The free-grading reference exceeds the filler budget.")
        return {"status": "diagnostic" if problems else "reference", "problems": problems}

    eps = 1e-6  # geometric comparisons use millimetres
    options = problem.get("inserts", {})
    plate = problem["plate"]
    if kind == "layers":
        rows = geometry["layers"]
        grades = [row["phi"] for row in rows]
        filler = plate["lengthMm"] * plate["widthMm"] * sum(r["thicknessMm"] * r["phi"] for r in rows)
        step = problem.get("layers", {}).get("maxStep")
        if step is not None and any(abs(a - b) > step + 1e-9 for a, b in zip(grades, grades[1:])):
            problems.append("Adjacent layers exceed the permitted filler-fraction step.")
    else:
        inserts = [i for i in geometry["inserts"] if not i.get("omitted")]
        grades = [grade for i in inserts for grade in i["phi"]]
        filler = sum(i["areaMm2"] * sum(t * p for t, p in zip(i.get("layersMm", [i["depthMm"]]), i["phi"])) for i in inserts)
        sources = {s["id"]: s for s in problem["sources"]}
        edge, margin = options.get("edgeMarginMm", 1), options.get("dieMarginMm", 0.5)
        for i in inserts:
            label = ", ".join(i["dies"])
            if (i["x0Mm"] < edge - eps or i["y0Mm"] < edge - eps
                    or i["x1Mm"] > plate["lengthMm"] - edge + eps or i["y1Mm"] > plate["widthMm"] - edge + eps):
                problems.append(f"The insert for {label} violates the edge clearance.")
            if (i["depthMm"] <= 0 or i["depthMm"] > plate["thicknessMm"] + eps
                    or (options.get("depth") == "optimize" and i["depthMm"] < options.get("minDepthMm", 0.3) - eps)):
                problems.append(f"The insert for {label} violates the depth limits.")
            if abs(i["cornerRadiusMm"] - options.get("cornerRadiusMm", 1)) > eps:
                problems.append(f"The insert for {label} cannot retain the specified corner radius.")
            for name in i["dies"]:
                source = sources[name]
                if "circleMm" in source:
                    x, y, radius = source["circleMm"]
                    distance = signed_distance(x, y, i) + radius
                else:
                    x0, y0, x1, y1 = source["rectMm"]
                    distance = max(signed_distance(x, y, i) for x in (x0, x1) for y in (y0, y1))
                if distance > eps - margin:
                    problems.append(f"The rounded outline for {name} does not leave the required die margin.")
        for a, b in combinations(inserts, 2):
            dx = max(a["x0Mm"] - b["x1Mm"], b["x0Mm"] - a["x1Mm"], 0)
            dy = max(a["y0Mm"] - b["y1Mm"], b["y0Mm"] - a["y1Mm"], 0)
            if hypot(dx, dy) < options.get("gapMm", 2) - eps:
                problems.append("Two inserts lack the required weld-access clearance.")
    allowed = problem.get("grades") or []
    low, high = problem.get("phiMin", 0), problem.get("phiMax", goals.law.phi_max)
    if any(not isfinite(p) or p < low - 1e-9 or p > high + 1e-9
           or (allowed and not any(abs(p - g) <= 1e-9 for g in allowed)) for p in grades):
        problems.append("The final recipe contains a composition outside the available grades.")
    if budget_m3 is not None and (filler * 1e-9 > budget_m3 * (1 + 1e-6) or ev["diamondM3"] > budget_m3 * (1 + 1e-6)):
        problems.append("The final geometry or its discretisation exceeds the specified filler budget.")
    if not np.isfinite(ev["T"]).all():
        problems.append("The temperature field contains invalid values.")
    return {"status": "diagnostic" if problems else "passed", "problems": problems, "geometricFillerMm3": filler}
