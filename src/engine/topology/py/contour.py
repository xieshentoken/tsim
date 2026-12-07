"""Stock islands of an enforced layout -> closed contour polylines in mm (design §8.2 steps 1-2).

The cover-plate mesher needs every stock region inside the cavity outline (it is the coolant
domain's side wall), so the optimiser keeps a coolant band along the outline and every stock
region is a closed island. Each island's boundary is traced by marching squares on a lightly
smoothed indicator at level 0.5, then resampled at uniform arc length (2 raster cells). OCP fits B-splines through
these points (src/engine/cad/topology_reconstruct.py); the OCP runtime has no NumPy.
"""
import numpy as np
from scipy import ndimage

# Marching-squares edge pairs per case (corners: 0 = (j, i), 1 = (j, i+1), 2 = (j+1, i+1), 3 = (j+1, i)).
# Edges: 0 bottom (0-1), 1 right (1-2), 2 top (2-3), 3 left (3-0). Saddles 5 and 10 use the centre value.
CASES = {1: [(3, 0)], 2: [(0, 1)], 3: [(3, 1)], 4: [(1, 2)], 6: [(0, 2)], 7: [(3, 2)], 8: [(2, 3)],
         9: [(2, 0)], 11: [(2, 1)], 12: [(1, 3)], 13: [(1, 0)], 14: [(0, 3)]}


def _edge_point(v, j, i, edge, level):
    a, b = {0: ((j, i), (j, i + 1)), 1: ((j, i + 1), (j + 1, i + 1)), 2: ((j + 1, i + 1), (j + 1, i)), 3: ((j + 1, i), (j, i))}[edge]
    va, vb = v[a], v[b]
    t = (level - va) / (vb - va) if vb != va else 0.5
    return (a[1] + t * (b[1] - a[1]), a[0] + t * (b[0] - a[0])), tuple(sorted((a, b)))


def marching_squares(v, level=0.5):
    """Closed loops (lists of (x, y) in index units) of the level set of v (padded so loops close)."""
    v = np.pad(np.asarray(v, float), 1, constant_values=0.0)
    ny, nx = v.shape
    above = v > level
    code = (above[:-1, :-1].astype(int) | (above[:-1, 1:] << 1) | (above[1:, 1:] << 2) | (above[1:, :-1] << 3))
    adj, pts = {}, {}
    for j, i in zip(*np.nonzero((code > 0) & (code < 15))):
        c = int(code[j, i])
        if c in (5, 10):
            centre = v[j:j + 2, i:i + 2].mean() > level
            pairs = {5: [(3, 2), (1, 0)] if centre else [(3, 0), (1, 2)], 10: [(0, 1), (2, 3)] if centre else [(0, 3), (2, 1)]}[c]
        else:
            pairs = CASES[c]
        for e0, e1 in pairs:
            p0, k0 = _edge_point(v, j, i, e0, level)
            p1, k1 = _edge_point(v, j, i, e1, level)
            pts[k0], pts[k1] = p0, p1
            adj.setdefault(k0, []).append(k1)
            adj.setdefault(k1, []).append(k0)
    # Every crossing point joins exactly two segments: walk the undirected graph into loops.
    loops, seen = [], set()
    for start in adj:
        if start in seen:
            continue
        loop, prev, k = [], None, start
        while True:
            seen.add(k)
            loop.append(pts[k])
            nb = [n for n in adj[k] if n != prev]
            prev, k = k, (nb[0] if nb else None)
            if k is None or k == start or k in seen:
                break
        if len(loop) >= 3:
            loops.append([(x - 1, y - 1) for x, y in loop])     # undo the padding
    return loops


def _simplify(points, tol):
    """Douglas-Peucker on a closed polyline."""
    p = np.asarray(points, float)
    if len(p) < 4:
        return p
    def dp(seg):
        if len(seg) < 3:
            return seg
        a, b = seg[0], seg[-1]
        ab = b - a
        n = np.hypot(*ab)
        d = np.abs(ab[0] * (seg[:, 1] - a[1]) - ab[1] * (seg[:, 0] - a[0])) / n if n > 0 else np.hypot(*(seg - a).T)
        k = int(np.argmax(d))
        if d[k] <= tol:
            return np.array([a, b])
        return np.vstack([dp(seg[:k + 1])[:-1], dp(seg[k:])])
    far = int(np.argmax(np.hypot(*(p - p[0]).T)))
    first = dp(np.vstack([p[:far + 1]]))
    second = dp(np.vstack([p[far:], p[:1]]))
    return np.vstack([first[:-1], second[:-1]])


def resample(points, spacing):
    """A closed polyline resampled at uniform arc length (B-spline interpolation through unevenly
    spaced points overshoots into wiggles)."""
    p = np.asarray(points, float)
    closed = np.vstack([p, p[:1]])
    seg = np.hypot(*np.diff(closed, axis=0).T)
    s = np.concatenate([[0.0], np.cumsum(seg)])
    n = max(12, int(round(s[-1] / spacing)))
    t = np.linspace(0.0, s[-1], n, endpoint=False)
    return np.column_stack([np.interp(t, s, closed[:, 0]), np.interp(t, s, closed[:, 1])])


def area(loop):
    x, y = np.asarray(loop, float).T
    return 0.5 * float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def stock_islands(coolant, cavity, origin_mm, h_mm, smooth_cells=0.7, spacing_cells=2.0):
    """Closed stock-island loops in mm (counter-clockwise), from coolant/cavity masks on a raster.

    origin_mm: (x, y) of the raster's lower-left corner; cells are h_mm square. Raises if a stock
    region touches the cavity outline (the cover-plate mesher cannot represent it).
    """
    coolant, cavity = np.asarray(coolant, bool), np.asarray(cavity, bool)
    stock = cavity & ~coolant
    edge = cavity & ~ndimage.binary_erosion(cavity, border_value=0)
    if (stock & edge).any():
        raise ValueError("a stock region touches the cavity outline; keep a coolant band along the outline")
    field = ndimage.gaussian_filter(stock.astype(float), smooth_cells) if smooth_cells else stock.astype(float)
    loops = []
    for loop in marching_squares(field):
        even = resample(loop, spacing_cells)
        xy = [(origin_mm[0] + (x + 0.5) * h_mm, origin_mm[1] + (y + 0.5) * h_mm) for x, y in even]
        if area(xy) < 0:
            xy = xy[::-1]
        if area(xy) > (2 * h_mm) ** 2:          # drop specks below a few raster cells
            loops.append(xy)
    return loops
