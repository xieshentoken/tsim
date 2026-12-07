"""Exact CNC planar-milling enforcement of a layout (docs/topology-optimisation.md §8.1).

The optimiser's layout is made exactly millable on a fine raster:
- coolant = what a tool disc of diameter D can sweep (morphological opening), so every concave
  coolant corner has radius >= D/2 and no channel is narrower than D;
- stock = what survives an opening with a disc of the minimum rib width t;
- the two openings repeat until nothing changes;
- coolant pockets that do not reach the ports become stock;
- inlet and outlet must stay connected.

Masks are bool arrays [ny, nx] on the fine raster. `ports` is all frozen coolant (the ports and
any band kept along the outline) and frozen solids are frozen stock: both are restored after
every opening, and the walls outside the cavity always count as stock.
"""
import numpy as np
from scipy import ndimage

from manufacturing import CHANNEL_WIDTH_PER_TOOL, CORNER_RADIUS_PER_TOOL


def opened(mask, diameter_cells):
    """Morphological opening by a disc (diameter in cells), exact via Euclidean distance transforms.

    Erosion: cells farther than r from every cell outside the mask. Dilation of that by r. The
    cost does not depend on the disc size. The raster edge counts as outside (a wall).
    """
    mask = np.asarray(mask, bool)
    if diameter_cells <= 1 or not mask.any():
        return mask.copy()
    r = diameter_cells / 2
    big = np.pad(mask, 1, constant_values=False)
    core = ndimage.distance_transform_edt(big) > r
    if not core.any():
        return np.zeros_like(mask)
    return (ndimage.distance_transform_edt(~core) <= r)[1:-1, 1:-1] & mask


TIP_RATIO = 0.5   # stock beyond the rib opening by at most this x rib radius is a corner tip, not a thin rib


def thin_parts(stock, diameter_cells, tip_ratio=TIP_RATIO):
    """Genuinely thin stock: the pieces outside the opening by a disc of the minimum rib width that
    reach deeper than a corner tip (a 90-degree convex corner leaves 0.41 x radius outside the
    opening; a rib thinner than the minimum leaves far more). Returns (mask, deepest depth in cells).
    """
    stock = np.asarray(stock, bool)
    op = opened(stock, diameter_cells)
    rest = stock & ~op
    if not rest.any():
        return np.zeros_like(stock), 0.0
    if not op.any():
        return rest, float("inf")
    depth = ndimage.distance_transform_edt(~op)
    labels, n = ndimage.label(rest)
    deepest = ndimage.maximum(depth, labels, index=np.arange(1, n + 1))
    bad = np.isin(labels, np.nonzero(deepest > tip_ratio * diameter_cells / 2)[0] + 1)
    return bad, float(deepest.max())


def largest_sweeping_disc(mask, max_cells=None, keep=None, tolerance=0.002):
    """The largest disc diameter (cells) that sweeps the mask (plus the cells in keep).

    For measurement only. On a cell raster, openings by different discs do not nest exactly (a
    few corner cells flip), so "sweeps" allows a share `tolerance` of the mask to change. The
    hard guarantee is the exact check at the chosen tool in enforce().
    """
    mask = np.asarray(mask, bool)
    keep = np.zeros_like(mask) if keep is None else np.asarray(keep, bool) & mask
    if not mask.any():
        return 0.0
    allowed = max(4, tolerance * mask.sum())
    sweeps = lambda d: (mask & ~(opened(mask, d) | keep)).sum() <= allowed
    hi = float(max_cells or 2 * ndimage.distance_transform_edt(np.pad(mask, 1)).max() + 2)
    lo = 1.0
    if sweeps(hi):
        return hi
    for _ in range(14):
        mid = 0.5 * (lo + hi)
        if sweeps(mid):
            lo = mid
        else:
            hi = mid
    return lo


def supersample(field, factor):
    """Bilinear supersampling of a cell field by an integer factor (cell-centred)."""
    ny, nx = field.shape
    fy = (np.arange(ny * factor) + 0.5) / factor - 0.5
    fx = (np.arange(nx * factor) + 0.5) / factor - 0.5
    return ndimage.map_coordinates(field, np.meshgrid(fy, fx, indexing="ij"), order=1, mode="nearest")


def enforce(coolant, cavity, ports, frozen_solid, h, tool_mm, rib_mm, max_rounds=5):
    """Exactly millable coolant mask. All masks on the same raster with cell size h (m)."""
    cavity = np.asarray(cavity, bool); ports = np.asarray(ports, bool)
    frozen_solid = np.zeros_like(cavity) if frozen_solid is None else np.asarray(frozen_solid, bool)
    tool = CHANNEL_WIDTH_PER_TOOL * tool_mm * 1e-3 / h   # cells
    rib = rib_mm * 1e-3 / h
    F0 = (np.asarray(coolant, bool) & cavity & ~frozen_solid) | ports
    F = F0.copy()
    rounds = 0
    for rounds in range(1, max_rounds + 1):
        before = F.copy()
        # Thin ribs first (milled away), then the tool last: what the tool cannot reach is stock,
        # so tool access holds by construction. A rib left too thin in between is a reported
        # violation, not hidden.
        pw = int(np.ceil(rib)) + 2                                # walls outside the cavity are stock, thicker than a rib
        thin = thin_parts(np.pad(~F | ~cavity, pw, constant_values=True), rib)[0][pw:-pw, pw:-pw]
        F = (F | (thin & cavity & ~frozen_solid)) | ports
        F = (opened(F, tool) & cavity & ~frozen_solid) | ports
        if (F == before).all():
            break
    # Conflicts: stock too thin to keep between coolant the tool must cut. Mill it away and widen
    # the slot to the tool, as a machinist would: coolant grows by a tool radius around each thin
    # piece, then the tool opening runs again. One widening can expose the next conflict nearby,
    # but coolant only grows (opening is monotone, so a tool-swept set never shrinks): it settles.
    widened = 0
    for _ in range(30):
        pw = int(np.ceil(rib)) + 2
        thin = thin_parts(np.pad(~F | ~cavity, pw, constant_values=True), rib)[0][pw:-pw, pw:-pw] & cavity & ~frozen_solid
        if not thin.any():
            break
        grow = ndimage.distance_transform_edt(~thin) <= tool / 2
        F = (F | (grow & cavity & ~frozen_solid)) | ports
        F = (opened(F, tool) & cavity & ~frozen_solid) | ports
        widened += 1
    before = F if widened else before
    settled = (F == before).all()
    # Connectivity: keep coolant connected to a port; inlet and outlet must share a component.
    labels, n = ndimage.label(F)
    port_labels = set(np.unique(labels[ports])) - {0}
    F = np.isin(labels, list(port_labels)) & F
    connected = len(port_labels) == 1
    # No exemptions: frozen coolant (ports, the band along the outline) must be reachable too. It
    # used to be exempted, which let a band narrower than the tool pass as millable.
    # The cavity's own square corners are outside the comparison (the real pocket has the tool's
    # corner radius there).
    reach = opened(cavity, tool)
    tool_ok = (((opened(F, tool) & cavity) | ~reach) == (F | ~reach)).all()
    stock_now = ~F
    pw = int(np.ceil(rib)) + 2
    rib_ok = not (thin_parts(np.pad(stock_now | ~cavity, pw, constant_values=True), rib)[0][pw:-pw, pw:-pw] & cavity & ~frozen_solid).any()
    out = {
        "coolant": F,
        "rounds": rounds, "widened": widened, "settled": bool(settled), "connected": bool(connected),
        "toolAccessible": bool(tool_ok), "ribsOk": bool(rib_ok),
        "changedShare": float((F != F0)[cavity].mean()),
        "coolantShare": float(F[cavity].mean()),
        # Guarantees: toolAccessible and ribsOk, exact at the configured tool and rib. The widths
        # below are approximate measurements (a few raster cells of lattice error).
        "toolMm": tool_mm, "ribMm": rib_mm,
        "measuredChannelMm": largest_sweeping_disc(F, keep=ports) * h * 1e3 if F.any() else None,
        "measuredRibMm": largest_sweeping_disc(stock_now | ~cavity, keep=frozen_solid | ~cavity) * h * 1e3,
        "minCornerRadiusMm": CORNER_RADIUS_PER_TOOL * tool_mm,
        "problems": [],
    }
    if not settled:
        out["problems"].append(f"The tool and rib limits did not settle in {max_rounds} rounds; remaining violations are reported, not hidden.")
    if not connected:
        out["problems"].append("After milling limits the coolant no longer connects the inlet to the outlet.")
    if not tool_ok:
        frozen_unreachable = (ports & reach & ~opened(F, tool)).any()
        out["problems"].append(f"Some coolant cannot be reached by a {tool_mm:g} mm tool"
                               + (" (including frozen coolant: ports or the band along the outline)." if frozen_unreachable else "."))
    if not rib_ok:
        out["problems"].append(f"Some ribs are thinner than {rib_mm:g} mm.")
    return out


def to_grid(fine, factor):
    """Coolant share of each coarse cell -> coarse binary (coolant if at least half)."""
    ny, nx = fine.shape[0] // factor, fine.shape[1] // factor
    share = fine[:ny * factor, :nx * factor].reshape(ny, factor, nx, factor).mean(axis=(1, 3))
    return share >= 0.5, share
