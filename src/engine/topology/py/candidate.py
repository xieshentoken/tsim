"""One candidate, one geometry (docs/topology-optimisation.md §19).

A candidate is the set of stock-island polygons (mm) that is written to the STEP file, and
nothing else. Every judgement is made on these polygons:

- manufacturable: check() measures them (exact polygon distances, and tool access, rib width and
  connectivity on a fine raster of the polygons, with no exempted regions);
- performance: evaluate() rasterises them onto the model grid with the same function as the
  baseline (domain.build) and solves the reduced model;
- optimal: select() makes a candidate from each finalist iterate and keeps the best by its own
  evaluation, among those that pass check() and the limits;
- exported: topology_reconstruct writes exactly these polygons; verify_readback() requires the
  STEP's cross-sections to be the same polygons, giving the same grid layout and values.

The candidate id (SHA-256 of the canonical polygons and their frame) ties the reports together.
"""
import copy
import hashlib
import json

import numpy as np
from scipy import ndimage

from cnc import enforce, opened, supersample, thin_parts
from contour import area, stock_islands
from domain import build, inside
from model2d import Model


# ---------------------------------------------------------------- identity

def _canonical(cand):
    return {"islands": [[[round(float(x), 6), round(float(y), 6)] for x, y in loop] for loop in cand["islands"]],
            "cavity": {k: round(float(v), 6) for k, v in cand["cavity"].items()},
            "floorZ": round(float(cand["floorZ"]), 6), "coverZ": round(float(cand["coverZ"]), 6)}


def candidate_id(cand):
    return hashlib.sha256(json.dumps(_canonical(cand), sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _finish(cand):
    cand = {**cand, **_canonical(cand)}
    cand["id"] = candidate_id(cand)
    return cand


# ---------------------------------------------------------------- geometry helpers

def _point_segment(P, A, B):
    """Distances from points P [n, 2] to segments A->B [m, 2]: [n, m]."""
    AB = B - A
    t = np.clip(((P[:, None, :] - A[None]) * AB[None]).sum(-1) / np.maximum((AB * AB).sum(-1), 1e-300)[None], 0, 1)
    Q = A[None] + t[..., None] * AB[None]
    return np.hypot(*(P[:, None, :] - Q).transpose(2, 0, 1))


def polygon_distance(a, b):
    """Minimum distance between two closed polygons that do not intersect (vertex-segment pairs)."""
    a, b = np.asarray(a, float), np.asarray(b, float)
    sa, sb = (a, np.roll(a, -1, 0)), (b, np.roll(b, -1, 0))
    return float(min(_point_segment(a, *sb).min(), _point_segment(b, *sa).min()))


def _bbox(p):
    p = np.asarray(p, float)
    return p.min(0), p.max(0)


def _raster(cand, domain, h):
    """Cavity and stock masks of the candidate's own polygons on a raster of cell h (mm)."""
    cav = cand["cavity"]
    nx, ny = int(np.ceil((cav["xMax"] - cav["xMin"]) / h)), int(np.ceil((cav["yMax"] - cav["yMin"]) / h))
    X, Y = np.meshgrid(cav["xMin"] + (np.arange(nx) + 0.5) * h, cav["yMin"] + (np.arange(ny) + 0.5) * h)
    stock = np.zeros(X.shape, bool)
    for loop in cand["islands"]:
        lo, hi = _bbox(loop)
        sl = (slice(max(0, int((lo[1] - cav["yMin"]) / h) - 1), int((hi[1] - cav["yMin"]) / h) + 2),
              slice(max(0, int((lo[0] - cav["xMin"]) / h) - 1), int((hi[0] - cav["xMin"]) / h) + 2))
        stock[sl] |= inside({"kind": "polygon", "points": loop}, X[sl], Y[sl])
    for s in domain.get("frozenSolid", []):
        stock |= inside(s, X, Y)
    ports = {p["role"]: inside({"kind": "circle", "center": p["center"], "diameter": p["diameter"]}, X, Y) for p in domain["ports"]}
    return X, Y, stock, ports


# ---------------------------------------------------------------- make, check, evaluate

def from_field(rf, grid, domain, tool_mm, rib_mm, supersample_k=4, margin_cells=1.0):
    """A candidate from a filtered design field on the model grid.

    The fine raster is milled with limits widened by a margin of `margin_cells` fine cells, the
    bound of the contour's own error (marching squares and chords), so that the polygons, not just
    the raster, keep the limits; check() confirms it.
    """
    pb = grid["problem"]
    k = int(supersample_k)
    fine = lambda m: np.kron(np.asarray(m, bool), np.ones((k, k), bool))
    h_f = grid["report"]["cellMm"] / k
    keep = fine(pb.cavity & ~grid["free"] & ~grid["frozenSolid"])          # ports and the band: coolant
    margin = 2 * margin_cells * h_f
    # Frozen coolant must itself be cuttable: grow it by the tool radius (a union of tool discs, the
    # smallest such superset). Blocky port cells would otherwise leave inside corners no tool can cut.
    cav_f, solid_f = fine(pb.cavity), fine(grid["frozenSolid"])
    keep = (ndimage.distance_transform_edt(~keep) <= (tool_mm + margin) / 2 / h_f) & cav_f & ~solid_f
    rep = enforce(supersample(rf, k) > 0.5, cav_f, keep, solid_f,
                  h_f * 1e-3, tool_mm + margin, rib_mm + margin)
    islands = stock_islands(rep["coolant"], fine(pb.cavity), (domain["base"]["xMin"], domain["base"]["yMin"]), h_f)
    cand = _finish({"islands": [[list(p) for p in loop] for loop in islands], "cavity": dict(domain["cavity"]),
                    "floorZ": domain["floorZ"], "coverZ": domain["coverZ"]})
    cand["raster"] = {kk: v for kk, v in rep.items() if kk != "coolant"}
    cand["marginMm"] = margin
    return cand


def check(cand, domain, tool_mm, rib_mm, check_mm=None, scallop_mm=0.02):
    """Manufacturability of the candidate's polygons themselves (no exempted regions)."""
    problems, measures = [], {}
    isl = [np.asarray(l, float) for l in cand["islands"]]
    cav = cand["cavity"]
    tol = 1e-9
    # Exact polygon checks.
    wall = min((min(l[:, 0].min() - cav["xMin"], cav["xMax"] - l[:, 0].max(), l[:, 1].min() - cav["yMin"], cav["yMax"] - l[:, 1].max())
                for l in isl), default=float("inf"))
    measures["wallGapMm"] = wall
    if wall < tool_mm - tol:
        problems.append(f"An island is {wall:.3f} mm from the cavity wall; the {tool_mm:g} mm tool cannot pass.")
    gaps = []
    for a in range(len(isl)):
        for b in range(a + 1, len(isl)):
            (la, ha), (lb, hb) = _bbox(isl[a]), _bbox(isl[b])
            if (np.maximum(la - hb, lb - ha) > tool_mm).any():
                continue
            gaps.append(polygon_distance(isl[a], isl[b]))
    measures["islandGapMm"] = min(gaps, default=float("inf"))
    if measures["islandGapMm"] < tool_mm - tol:
        problems.append(f"Two islands are {measures['islandGapMm']:.3f} mm apart; the {tool_mm:g} mm tool cannot pass.")
    port_clear = float("inf")
    for p in domain["ports"]:
        c = np.asarray(p["center"], float)[None]
        for l in isl:
            if inside({"kind": "polygon", "points": l.tolist()}, c[:, 0], c[:, 1])[0]:
                port_clear = -1.0
            else:
                port_clear = min(port_clear, float(_point_segment(c, l, np.roll(l, -1, 0)).min()) - p["diameter"] / 2)
    measures["portClearanceMm"] = port_clear
    if port_clear < 0:
        problems.append("An island covers part of a port.")
    # Raster checks of the same polygons.
    h = check_mm or min(tool_mm, rib_mm) / 32
    span = max(cav["xMax"] - cav["xMin"], cav["yMax"] - cav["yMin"])
    h = max(h, span / 4000)                                   # at most ~16 M cells
    X, Y, stock, ports = _raster(cand, domain, h)
    coolant = ~stock
    allowed = max(scallop_mm, 2 * h) / h                      # uncut depth allowed (cells): scallops and raster lattice
    # The cavity's own square corners are a simplification of the cover-plate model (the real
    # pocket has the tool's corner radius): only coolant inside the tool-reachable cavity counts.
    reachable = opened(np.ones_like(coolant), tool_mm / h)
    uncut = coolant & reachable & ~opened(coolant, tool_mm / h)
    depth = 0.0
    if uncut.any():
        d = ndimage.distance_transform_edt(~(coolant & ~uncut))
        depth = float(d[uncut].max() * h)
        j, i = np.unravel_index(np.argmax(np.where(uncut, d, -1)), d.shape)
        measures["uncutAtMm"] = [float(X[j, i]), float(Y[j, i])]
    measures["uncutDepthMm"] = depth
    if depth > allowed * h:
        problems.append(f"Coolant the {tool_mm:g} mm tool cannot reach, {depth:.3f} mm deep.")
    pad = int(np.ceil(rib_mm / h)) + 2                        # the wall counts as stock, thicker than a rib
    padded = np.pad(stock, pad, constant_values=True)
    thin, deepest = thin_parts(padded, rib_mm / h)            # corner tips are not thin ribs
    thin = thin[pad:-pad, pad:-pad] & stock
    measures["thinRibDepthMm"] = deepest * h
    if thin.any():
        j, i = np.argwhere(thin)[0]
        measures["thinAtMm"] = [float(X[j, i]), float(Y[j, i])]
    if thin.any():
        problems.append(f"A rib thinner than {rib_mm:g} mm ({deepest * h:.3f} mm of it outside the rib-width discs).")
    labels, _ = ndimage.label(coolant)
    li, lo = set(np.unique(labels[ports["inlet"] & coolant])) - {0}, set(np.unique(labels[ports["outlet"] & coolant])) - {0}
    connected = bool(li & lo)
    measures["connected"] = connected
    if not connected:
        problems.append("The coolant does not connect the inlet to the outlet.")
    measures["checkCellMm"] = h
    return {"id": cand["id"], "manufacturable": not problems, "problems": problems, "measures": measures,
            "toolMm": tool_mm, "ribMm": rib_mm}


def candidate_domain(domain, cand):
    """The domain with the candidate's islands as its stock (in place of the original pins)."""
    d = copy.deepcopy(domain)
    d["pins"] = [{"kind": "polygon", "points": loop} for loop in cand["islands"]]
    return d


def layout(domain, cand, cell_mm, edge_clearance_mm, settings=None):
    """The candidate on the model grid: the same rasterisation as the baseline."""
    g = build(candidate_domain(domain, cand), cell_mm, edge_clearance_mm)
    return g


def evaluate(domain, cand, cell_mm, edge_clearance_mm, model_settings=None, dp_ratio=1.0):
    """Reduced-model values of the candidate's polygons on the model grid."""
    g = layout(domain, cand, cell_mm, edge_clearance_mm)
    pb = g["problem"]
    for k, v in (model_settings or {}).items():
        setattr(pb, k, v)
    values = Model(pb).evaluate(g["baseline"])["values"]
    values["rawPressureDropPa"] = values["pressureDropPa"]
    values["pressureDropPa"] *= dp_ratio
    return {"id": cand["id"], "values": values, "layoutSha256": hashlib.sha256(np.packbits(g["baseline"] > 0.5).tobytes()).hexdigest(),
            "layout": g["baseline"]}


# ---------------------------------------------------------------- selection

def _limits_ok(values, limits, dp_ratio, t_in):
    out = []
    for lim in limits:
        q, cap = lim["quantity"], float(lim["max"])
        v = values["fluidFraction"] if q == "fluidFraction" else values[q]
        if q == "pressureDropPa":
            v *= dp_ratio
        out.append({"quantity": q, "value": v, "max": cap, "ok": v <= cap * (1 + 1e-9)})
    return out


def select(domain, finalists, *, cell_mm, edge_clearance_mm, tool_mm, rib_mm, objective, limits,
           dp_ratio=1.0, model_settings=None, supersample_k=4, grid=None):
    """Make, check and evaluate a candidate per finalist; choose by the candidates' own values."""
    grid = grid or build(domain, cell_mm, edge_clearance_mm)
    rows, best = [], None
    for f in finalists:
        cand = None
        for margin in (1.0, 2.0, 4.0):                         # widen the milling margin until the polygons pass
            cand = from_field(f["rf"], grid, domain, tool_mm, rib_mm, supersample_k, margin)
            chk = check(cand, domain, tool_mm, rib_mm)
            if chk["manufacturable"]:
                break
        ev = evaluate(domain, cand, cell_mm, edge_clearance_mm, model_settings, dp_ratio)
        v = dict(ev["values"])
        g = layout(domain, cand, cell_mm, edge_clearance_mm)
        v["fluidFraction"] = float(g["baseline"][g["free"]].mean()) if g["free"].any() else 0.0
        lim = _limits_ok(v, limits, 1.0, grid["problem"].t_in)
        row = {"iteration": f["iteration"], "designObjective": f["objective"], "candidate": cand, "check": chk,
               "values": v, "limits": lim, "layoutSha256": ev["layoutSha256"],
               "eligible": chk["manufacturable"] and all(l["ok"] for l in lim)}
        rows.append(row)
        if row["eligible"] and (best is None or v[objective] < best["values"][objective]):
            best = row
    return {"rows": rows, "selected": best,
            "selectedId": best["candidate"]["id"] if best else None,
            "problems": [] if best else ["No finalist gives a manufacturable candidate within the limits."]}


# ---------------------------------------------------------------- export check

def verify_readback(cand, readback_domain, domain, cell_mm, edge_clearance_mm, tol_mm=1e-4, model_settings=None, dp_ratio=1.0):
    """The exported STEP is the candidate: same polygons (area and Hausdorff), same layout, same values."""
    got = [np.asarray(p["points"], float) for p in readback_domain["pins"]]
    want = [np.asarray(l, float) for l in cand["islands"]]
    problems = []
    if len(got) != len(want):
        problems.append(f"The STEP has {len(got)} cross-sections; the candidate has {len(want)} islands.")
    worst_area, worst_dist = 0.0, 0.0
    if not problems:
        cg = np.array([g.mean(0) for g in got])
        for w in want:
            k = int(np.argmin(np.hypot(*(cg - w.mean(0)).T)))
            g = got[k]
            worst_area = max(worst_area, abs(abs(area(g)) - abs(area(w))) / abs(area(w)))
            d1 = _point_segment(w, g, np.roll(g, -1, 0)).min(1).max()
            d2 = _point_segment(g, w, np.roll(w, -1, 0)).min(1).max()
            worst_dist = max(worst_dist, float(d1), float(d2))
        if worst_area > 1e-6 or worst_dist > tol_mm:
            problems.append(f"The STEP's cross-sections differ from the candidate (area {worst_area:.1e}, distance {worst_dist:.1e} mm).")
    a = evaluate(domain, cand, cell_mm, edge_clearance_mm, model_settings, dp_ratio)
    rb = {**cand, "islands": [g.tolist() for g in got]}
    b = evaluate(domain, rb, cell_mm, edge_clearance_mm, model_settings, dp_ratio)
    same_layout = a["layoutSha256"] == b["layoutSha256"]
    if not same_layout:
        problems.append("The STEP rasterises to a different model-grid layout than the candidate.")
    dv = max(abs(a["values"][q] - b["values"][q]) for q in a["values"])
    if same_layout and dv > 1e-9:
        problems.append(f"The STEP's values differ from the candidate's by {dv:.2e}.")
    return {"id": cand["id"], "same": not problems, "problems": problems, "areaRelativeError": worst_area,
            "hausdorffMm": worst_dist, "sameLayout": same_layout, "maxValueDifference": dv}
