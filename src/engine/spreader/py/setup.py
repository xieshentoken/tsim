"""From the problem description (JSON, lengths in mm) to the grid, heat input and cooled faces.

Grid: tensor product, edges snapped to the die footprints (and to layer and insert-depth planes),
fine spacing over the dies, growing geometrically to the coarse spacing away from them.
Heat input: each source's footprint (rectangle or circle, optional relative power map and
Gaussian hotspots) is sampled at s x s points per top cell and scaled to the source's power
exactly. Cooling: film coefficients (h, T) on the bottom, top or side faces, optionally limited to
a rectangle of that face; a fixed temperature is h = inf.
"""
import numpy as np

from conduction import Conduction, Exchange, Grid

MM = 1e-3
SAMPLES = 6


def spaced_edges(length, breaks, fine_zones, h_fine, h_coarse, growth):
    """Edges on [0, length] through every break, spacing h_fine inside fine_zones growing by
    `growth` per cell to h_coarse. All in metres."""
    breaks = np.unique(np.clip(np.concatenate([[0.0, length], np.asarray(breaks, float)]), 0.0, length))
    breaks = breaks[np.concatenate([[True], np.diff(breaks) > 1e-9])]
    xs = np.linspace(0.0, length, 20001)
    dist = np.full(xs.size, np.inf)
    for lo, hi in fine_zones:
        dist = np.minimum(dist, np.maximum.reduce([lo - xs, xs - hi, np.zeros_like(xs)]))
    if not fine_zones:
        dist[:] = np.inf
    spacing = np.minimum(h_coarse, h_fine + (growth - 1.0) * dist)
    density = np.concatenate([[0.0], np.cumsum(0.5 * (1 / spacing[1:] + 1 / spacing[:-1]) * np.diff(xs))])
    edges = [0.0]
    for a, b in zip(breaks[:-1], breaks[1:]):
        da, db = np.interp([a, b], xs, density)
        n = max(1, int(np.ceil(db - da - 1e-9)))
        targets = np.linspace(da, db, n + 1)[1:]
        pts = np.interp(targets, density, xs)
        pts[-1] = b
        edges.extend(pts.tolist())
    return np.asarray(edges)


def footprint_box(src):
    if "rectMm" in src:
        x0, y0, x1, y1 = src["rectMm"]
    else:
        cx, cy, r = src["circleMm"]
        x0, y0, x1, y1 = cx - r, cy - r, cx + r, cy + r
    return np.array([x0, y0, x1, y1], float) * MM


def source_density(src, X, Y):
    """Relative power density of one source at points X, Y (m); zero outside its footprint."""
    x0, y0, x1, y1 = footprint_box(src)
    if "rectMm" in src:
        inside = (X >= x0) & (X <= x1) & (Y >= y0) & (Y <= y1)
    else:
        cx, cy, r = (v * MM for v in src["circleMm"])
        inside = (X - cx) ** 2 + (Y - cy) ** 2 <= r * r
    base = np.ones_like(X)
    m = src.get("map")
    if m:
        vals = np.asarray(m["values"], float).reshape(m["ny"], m["nx"])
        if (vals < 0).any():
            raise ValueError(f"source {src['id']}: map values must be >= 0")
        # Cell-centred raster over the footprint's bounding box, nearest value.
        i = np.clip(((X - x0) / max(x1 - x0, 1e-12) * m["nx"]).astype(int), 0, m["nx"] - 1)
        j = np.clip(((Y - y0) / max(y1 - y0, 1e-12) * m["ny"]).astype(int), 0, m["ny"] - 1)
        base = vals[j, i]
    weight = np.where(inside, base, 0.0)
    return weight


def hotspot_density(h, X, Y):
    cx, cy, s = h["xMm"] * MM, h["yMm"] * MM, h["sigmaMm"] * MM
    return np.exp(-((X - cx) ** 2 + (Y - cy) ** 2) / (2 * s * s))


def plan_samples(grid, s=SAMPLES):
    """Sample points (s x s per top cell): X, Y of shape (ny, nx, s, s) and the weight of each point (area)."""
    u = (np.arange(s) + 0.5) / s
    X = grid.xe[:-1][None, :, None, None] + grid.dx[None, :, None, None] * u[None, None, None, :]
    Y = grid.ye[:-1][:, None, None, None] + grid.dy[:, None, None, None] * u[None, None, :, None]
    X, Y = np.broadcast_arrays(X, Y)
    w = (grid.area_xy / (s * s))[:, :, None, None] * np.ones((1, 1, s, s))
    return X, Y, w


def source_fluxes(problem, grid):
    """Per source: heat per top cell (ny, nx) in W, and the footprint coverage (area fraction) per top cell."""
    X, Y, w = plan_samples(grid)
    out = []
    for src in problem["sources"]:
        dens = source_density(src, X, Y)
        cover = (source_density({**src, "map": None}, X, Y) > 0).astype(float)
        foot = (dens * w).sum(axis=(2, 3))
        total = foot.sum()
        if total <= 0:
            raise ValueError(f"source {src['id']}: footprint misses the plate or its map is all zero")
        frac_hot = sum(h["fraction"] for h in src.get("hotspots", []))
        if frac_hot > 1 + 1e-9:
            raise ValueError(f"source {src['id']}: hotspot fractions add up to more than 1")
        heat = src["powerW"] * (1 - frac_hot) * foot / total
        for h in src.get("hotspots", []):
            g = hotspot_density(h, X, Y) * cover
            gs = (g * w).sum(axis=(2, 3))
            if gs.sum() <= 0:
                raise ValueError(f"source {src['id']}: hotspot outside the footprint")
            heat = heat + src["powerW"] * h["fraction"] * gs / gs.sum()
        coverage = (cover * w).sum(axis=(2, 3)) / grid.area_xy
        out.append({"id": src["id"], "heat": heat, "coverage": coverage, "box": footprint_box(src)})
    return out


def build_grid(problem, z_breaks_mm=(), z_cells=None):
    plate = problem["plate"]
    L, W, t = plate["lengthMm"] * MM, plate["widthMm"] * MM, plate["thicknessMm"] * MM
    g = problem.get("grid", {})
    boxes = [footprint_box(s) for s in problem["sources"]]
    die = min(min(b[2] - b[0], b[3] - b[1]) for b in boxes)
    h_fine = g.get("fineMm", None)
    h_fine = h_fine * MM if h_fine else max(min(die / 12, t / 4), 0.05 * MM)
    h_coarse = g.get("coarseMm", None)
    h_coarse = h_coarse * MM if h_coarse else max(h_fine, min(max(L, W) / 50, 2.0 * MM))
    growth = g.get("growth", 1.2)
    pad = g.get("fineZoneMm", None)
    pad = pad * MM if pad is not None else max(t, 1.0 * MM)
    xb = [v for b in boxes for v in (b[0], b[2])] + [v * MM for v in problem.get("xBreaksMm", [])]
    yb = [v for b in boxes for v in (b[1], b[3])] + [v * MM for v in problem.get("yBreaksMm", [])]
    for c in problem["cooling"]:
        if c.get("rectMm") and c["face"] in ("top", "bottom"):
            x0, y0, x1, y1 = (value * MM for value in c["rectMm"])
            xb.extend((x0, x1))
            yb.extend((y0, y1))
    xe = spaced_edges(L, xb, [(b[0] - pad, b[2] + pad) for b in boxes], h_fine, h_coarse, growth)
    ye = spaced_edges(W, yb, [(b[1] - pad, b[3] + pad) for b in boxes], h_fine, h_coarse, growth)
    hz = g.get("zMm", None)
    hz = hz * MM if hz else min(h_fine, t / 8)
    if z_cells is not None:
        ze = np.asarray(z_cells, float)
    else:
        zb = sorted({0.0, t, *[v * MM for v in z_breaks_mm if 0 < v * MM < t]})
        ze = [0.0]
        for a, b in zip(zb[:-1], zb[1:]):
            n = max(2, int(np.ceil((b - a) / hz - 1e-9)))
            ze.extend(np.linspace(a, b, n + 1)[1:].tolist())
        ze = np.asarray(ze)
    cells = (len(xe) - 1) * (len(ye) - 1) * (len(ze) - 1)
    if cells > 180_000:
        raise ValueError(f"Design grid has {cells:,} cells; choose a coarser resolution (limit: 180,000).")
    return Grid(xe, ye, ze)


def build_model(problem, grid, solver="auto"):
    sources = source_fluxes(problem, grid)
    q = np.zeros(grid.n)
    top = grid.idx[-1]
    for s in sources:
        q[top.ravel()] += s["heat"].ravel()
    cells, area, half, h, tinf = [], [], [], [], []
    for c in problem["cooling"]:
        faces = ["xMin", "xMax", "yMin", "yMax"] if c["face"] == "sides" else [c["face"]]
        for side in faces:
            fc, fa, fh = grid.face_cells(side)
            frac = np.ones(fc.size)
            if c.get("rectMm") and side in ("bottom", "top"):
                x0, y0, x1, y1 = (v * MM for v in c["rectMm"])
                from conduction import rect_overlap
                frac = (rect_overlap(grid.ye, y0, y1)[:, None] * rect_overlap(grid.xe, x0, x1)[None, :] / grid.area_xy).ravel()
            keep = frac > 0
            hv = np.inf if c.get("fixed") else c["hWPerM2K"]
            cells.append(fc[keep]); area.append(fa[keep] * frac[keep]); half.append(fh[keep])
            h.append(np.full(keep.sum(), hv, float)); tinf.append(np.full(keep.sum(), c["ambientC"], float))
    if not cells:
        raise ValueError("no cooled face")
    ex = Exchange(*(np.concatenate(a) for a in (cells, area, half, h, tinf)))
    # Heated top cells that are also cooled from the top lose heat there too (allowed: e.g. natural convection).
    model = Conduction(grid, ex, q, solver=solver)
    return model, sources
