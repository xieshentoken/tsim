"""CNC planar-milling limits for the topology optimiser (docs/topology-optimisation.md §8.3).

Both limits are functions of the milling tool diameter. For now they are fixed constants times
the diameter (user decision, 2026-11-28).
"""

CHANNEL_WIDTH_PER_TOOL = 1.0   # minimum channel width = 1.0 x tool diameter
CORNER_RADIUS_PER_TOOL = 0.5   # minimum inner (concave) corner radius = 0.5 x tool diameter

TOOL_PRESETS_MM = (1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0)
RIB_PRESETS_MM = (1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0)
FINE_RIB_PRESETS_MM = (0.2, 0.3, 0.4, 0.5)

MAX_DEPTH_PER_TOOL = 4.0   # warn above: typical end-mill reach
MAX_DEPTH_PER_RIB = 15.0   # warn above: thin-rib deflection


def cnc_limits(tool_mm, rib_mm, depth_mm):
    """Derived limits and warnings for one choice of tool, minimum rib and milling depth (mm)."""
    if not (tool_mm > 0 and rib_mm > 0 and depth_mm > 0):
        raise ValueError("tool diameter, rib width and depth must be positive")
    warnings = []
    if depth_mm / tool_mm > MAX_DEPTH_PER_TOOL:
        warnings.append(f"depth {depth_mm:g} mm is {depth_mm / tool_mm:.1f} x the tool diameter (above {MAX_DEPTH_PER_TOOL:g})")
    if depth_mm / rib_mm > MAX_DEPTH_PER_RIB:
        warnings.append(f"ribs {rib_mm:g} mm wide and {depth_mm:g} mm tall have aspect {depth_mm / rib_mm:.1f} (above {MAX_DEPTH_PER_RIB:g})")
    return {
        "toolMm": tool_mm, "ribMm": rib_mm, "depthMm": depth_mm,
        "minChannelMm": CHANNEL_WIDTH_PER_TOOL * tool_mm,
        "minCornerRadiusMm": CORNER_RADIUS_PER_TOOL * tool_mm,
        "warnings": warnings,
    }


CELLS_ACROSS = {"standard": 4, "draft": 2}   # the density method's diffuse edges cost ~ first order in h


def grid_for(limits, budget_cell_mm=None, resolution="standard"):
    """Cell size (mm): 4 cells (draft: 2) across the smallest feature, never finer than the budget.

    Returns the cell size and the smallest rib the grid can represent (two cells).
    """
    smallest = min(limits["minChannelMm"], limits["ribMm"])
    h = smallest / CELLS_ACROSS[resolution]
    if budget_cell_mm is not None and h < budget_cell_mm:
        h = budget_cell_mm
    return {"cellMm": h, "smallestRibMm": max(limits["ribMm"], 2 * h),
            "ribLimitedByGrid": 2 * h > limits["ribMm"]}
