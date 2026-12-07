"""Plan-view domain -> model grid (docs/topology-optimisation.md §6 step 1-2).

The domain is what the CAD worker's `topology_domain` op reports, in the CAD file's millimetres:

    {"floorZ", "coverZ", "baseBottomZ",
     "base":   {"xMin", "xMax", "yMin", "yMax"},          # base footprint (rectangle)
     "cavity": {"xMin", "xMax", "yMin", "yMax"},          # coolant cavity outline (rectangle)
     "pins":   [shape, ...],                              # stock cross-sections in the cavity (baseline)
     "ports":  [{"id", "center": [x, y], "diameter", "role": "inlet" | "outlet"}],
     "heat":   [{**shape, "powerW"}],                     # heated patches on the base bottom
     "frozenSolid": [shape, ...], "frozenFluid": [shape, ...],
     "kBase", "kRib", "flowLpm", "inletC", "fluid": {"density", "viscosity", "cp", "conductivity"}}

    shape = {"kind": "circle", "center": [x, y], "diameter"}
          | {"kind": "rectangle", "xMin", "xMax", "yMin", "yMax"}
          | {"kind": "polygon", "points": [[x, y], ...]}

A cell belongs to a shape when its centre does. Heat is spread so that each patch's power is
conserved exactly on the grid.
"""
import math

import numpy as np

from model2d import Fluid, Problem


def inside(shape, X, Y):
    k = shape["kind"]
    if k == "circle":
        cx, cy = shape["center"]
        return (X - cx) ** 2 + (Y - cy) ** 2 <= (shape["diameter"] / 2) ** 2
    if k == "rectangle":
        return (X >= shape["xMin"]) & (X <= shape["xMax"]) & (Y >= shape["yMin"]) & (Y <= shape["yMax"])
    if k == "polygon":
        pts = np.asarray(shape["points"], float)
        if pts.ndim != 2 or len(pts) < 3:
            raise ValueError("a polygon needs at least three points")
        res = np.zeros(X.shape, bool)
        x0, y0 = pts[:, 0], pts[:, 1]
        x1, y1 = np.roll(x0, -1), np.roll(y0, -1)
        for a, b, c, d in zip(x0, y0, x1, y1):        # even-odd ray casting
            crosses = ((b > Y) != (d > Y)) & (X < (c - a) * (Y - b) / np.where(d != b, d - b, 1e-300) + a)
            res ^= crosses
        for hole in shape.get("holes", []):
            res &= ~inside({"kind": "polygon", "points": hole}, X, Y)
        return res
    raise ValueError(f"unknown shape kind {k!r}")


def touched(shape, X, Y, h, k=8):
    """Cells that any part of the shape reaches (k x k sub-samples per cell, cell edges included):
    a frozen region that must contain the whole shape, e.g. a port opening."""
    hit = np.zeros(X.shape, bool)
    offsets = np.linspace(-0.5, 0.5, k)
    for dy in offsets:
        for dx in offsets:
            hit |= inside(shape, X + dx * h, Y + dy * h)
    return hit


def covered(shape, X, Y, h, k=4):
    """Cells at least half covered by the shape (k x k sub-samples per cell).

    Cell-centre tests are biased when shape boundaries align with the grid (pins centred on cell
    corners gain ~3 % area at 8 cells across), so stock is rasterised by area.
    """
    share = np.zeros(X.shape)
    offsets = (np.arange(k) + 0.5) / k - 0.5
    for dy in offsets:
        for dx in offsets:
            share += inside(shape, X + dx * h, Y + dy * h)
    return share / (k * k) >= 0.5


def build(domain, cell_mm, edge_clearance_mm=0.0):
    """Problem, free design cells, frozen solids, baseline density and a report.

    edge_clearance_mm: a band of frozen coolant inside the cavity outline. The cover-plate mesher
    needs every stock region strictly inside the outline (it is the coolant domain's side wall),
    and the tool runs along the pocket wall anyway; use at least the tool diameter.
    """
    d = domain
    base, cav = d["base"], d["cavity"]
    Lx, Ly = base["xMax"] - base["xMin"], base["yMax"] - base["yMin"]
    if not (Lx > 0 and Ly > 0):
        raise ValueError("the base footprint is empty")
    if not (base["xMin"] <= cav["xMin"] < cav["xMax"] <= base["xMax"] and base["yMin"] <= cav["yMin"] < cav["yMax"] <= base["yMax"]):
        raise ValueError("the cavity must lie inside the base footprint")
    nx = max(1, math.ceil(Lx / cell_mm - 1e-9))
    h_mm = Lx / nx                                    # square cells fitting the base exactly in x
    ny = max(1, round(Ly / h_mm))
    X, Y = np.meshgrid(base["xMin"] + (np.arange(nx) + 0.5) * h_mm, base["yMin"] + (np.arange(ny) + 0.5) * h_mm)
    cavity = inside({"kind": "rectangle", **cav}, X, Y)
    problems = []

    def cells(shape, what, by_area=False):
        m = covered(shape, X, Y, h_mm) if by_area else inside(shape, X, Y)
        if not m.any() and shape["kind"] == "circle":     # smaller than a cell: its nearest cell
            cx, cy = shape["center"]
            j, i = np.unravel_index(np.argmin((X - cx) ** 2 + (Y - cy) ** 2), X.shape)
            m = np.zeros_like(cavity); m[j, i] = True
        if not m.any():
            problems.append(f"{what} covers no cell at {h_mm:.3g} mm")
        return m

    ports = {"inlet": np.zeros_like(cavity), "outlet": np.zeros_like(cavity)}
    for p in d["ports"]:
        if p["role"] not in ports:
            raise ValueError(f"port {p.get('id')!r}: role must be inlet or outlet")
        # Every cell the port opening reaches: the frozen coolant must contain the whole opening,
        # or stock could legally sit inside it (cell-centre cells are up to half a cell short).
        m = touched({"kind": "circle", "center": p["center"], "diameter": p["diameter"]}, X, Y, h_mm)
        if not m.any():
            m = cells({"kind": "circle", "center": p["center"], "diameter": p["diameter"]}, f"port {p.get('id')}")
        if not (m <= cavity).all():
            problems.append(f"port {p.get('id')} is not inside the cavity")
        ports[p["role"]] |= m & cavity
    if sum(1 for p in d["ports"] if p["role"] == "inlet") != 1 or sum(1 for p in d["ports"] if p["role"] == "outlet") != 1:
        raise ValueError("release 1 needs exactly one inlet and one outlet port")

    stock = np.zeros_like(cavity)
    for s in d.get("pins", []):
        stock |= covered(s, X, Y, h_mm) & cavity
    frozen_solid = np.zeros_like(cavity)
    for s in d.get("frozenSolid", []):
        frozen_solid |= cells(s, "a frozen solid", by_area=True) & cavity
    frozen_fluid = np.zeros_like(cavity)
    for s in d.get("frozenFluid", []):
        frozen_fluid |= cells(s, "a frozen coolant area", by_area=True) & cavity
    port_cells = ports["inlet"] | ports["outlet"]
    if (frozen_solid & port_cells).any():
        problems.append("a frozen solid covers a port")

    q = np.zeros(cavity.shape)
    area = (h_mm * 1e-3) ** 2
    for patch in d.get("heat", []):
        m = cells({k: v for k, v in patch.items() if k != "powerW"}, "a heated patch")
        if m.any():
            q[m] += patch["powerW"] / (m.sum() * area)

    H = (d["coverZ"] - d["floorZ"]) * 1e-3
    Hb = (d["floorZ"] - d["baseBottomZ"]) * 1e-3
    if not (H > 0 and Hb > 0):
        raise ValueError("the cover must lie above the floor, and the floor above the base bottom")
    fluid = Fluid(**d["fluid"]) if d.get("fluid") else Fluid()
    pb = Problem(nx=nx, ny=ny, h=h_mm * 1e-3, H=H, Hb=Hb, k_rib=float(d["kRib"]), k_base=float(d["kBase"]),
                 cavity=cavity, inlet=ports["inlet"], outlet=ports["outlet"], flow=d["flowLpm"] / 60000.0,
                 t_in=float(d["inletC"]), q_heat=q, fluid=fluid)
    if edge_clearance_mm > 0:
        to_edge = np.minimum.reduce([X - cav["xMin"], cav["xMax"] - X, Y - cav["yMin"], cav["yMax"] - Y])
        band = cavity & (to_edge < edge_clearance_mm)
        if (band & frozen_solid).any():
            problems.append("a frozen solid lies within the edge clearance band")
        frozen_fluid |= band & ~frozen_solid
    free = cavity & ~port_cells & ~frozen_solid & ~frozen_fluid
    baseline = np.where(cavity, 1.0, 0.0)
    baseline[stock & ~port_cells] = 0.0
    baseline[frozen_solid] = 0.0
    report_band = int((frozen_fluid & cavity).sum())
    report = {
        "nx": nx, "ny": ny, "cellMm": h_mm, "cells": nx * ny,
        "yMismatchMm": abs(ny * h_mm - Ly),
        "designCells": int(free.sum()), "frozenCoolantCells": report_band,
        "baselineStockShare": float((baseline[cavity] == 0).mean()),
        "heatW": float(q.sum() * area),
        "problems": problems,
    }
    return {"problem": pb, "free": free, "frozenSolid": frozen_solid, "baseline": baseline, "report": report}


def pin_array(cavity, pitch, diameter, margin):
    """Circles on a square grid inside a cavity rectangle (for tests and synthetic plates)."""
    pins = []
    x = cavity["xMin"] + margin + diameter / 2
    while x <= cavity["xMax"] - margin - diameter / 2 + 1e-9:
        y = cavity["yMin"] + margin + diameter / 2
        while y <= cavity["yMax"] - margin - diameter / 2 + 1e-9:
            pins.append({"kind": "circle", "center": [x, y], "diameter": diameter})
            y += pitch
        x += pitch
    return pins
