"""Construct the two finite ownership volumes after continuous source certification."""
import math

from owned_box_volume import mass_with_error, removal_matches


def boolean(left, right, operation):
    from OCP.BOPAlgo import BOPAlgo_BOP
    tool = BOPAlgo_BOP()
    tool.SetOperation(operation)
    tool.AddArgument(left)
    tool.AddTool(right)
    tool.SetNonDestructive(True)
    tool.Perform()
    if tool.HasErrors():
        raise ValueError("The bounded ownership Boolean failed.")
    return tool.Shape()


def construct(shapes, bounds, owner_index, proof, interval):
    from owned_box_enclosure import METHOD as native_enclosure_method
    from OCP.BOPAlgo import BOPAlgo_COMMON, BOPAlgo_CUT
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.gp import gp_Pnt
    widths = [bounds[k+3]-bounds[k] for k in range(3)]
    tolerance = max(1e-10, math.prod(widths)*1e-7)
    trimmed = 1-owner_index
    try:
        box = BRepPrimAPI_MakeBox(gp_Pnt(*bounds[:3]), *widths).Shape()
        clipped = [boolean(box, shape, BOPAlgo_COMMON) for shape in shapes]
        before, before_error = mass_with_error(clipped[trimmed])
        nonowner = boolean(clipped[trimmed], clipped[owner_index], BOPAlgo_CUT)
        after, after_error = mass_with_error(nonowner)
        removed = before-after
        report = {"construction": "direct-cut", "boundMm3": interval, "toleranceMm3": tolerance,
                  "sourceNonOwnerMm3": before, "directCutRemovedMm3": removed}
        if proof["method"] == native_enclosure_method or not removal_matches(removed, interval, tolerance, before_error+after_error):
            nonowner = boolean(box, clipped[owner_index], BOPAlgo_CUT)
            after, after_error = mass_with_error(nonowner)
            removed = before-after
            report.update(construction="certified-box-complement", complementRemovedMm3=removed)
            if not removal_matches(removed, interval, tolerance, before_error+after_error):
                raise ValueError(f"Local removal {removed:.10g} mm3 after the certified-box complement "
                                 f"lies outside the source overlap range {interval} (tolerance {tolerance:.3g} mm3).")
        clipped[trimmed] = nonowner
        report["integrationResolutionMm3"] = before_error+after_error
        return clipped, 1.0, removed, report
    except ValueError as error:
        if proof["method"] != "exact-rational-bernstein-curved-source-patch-v1":
            raise
        from normalized_ownership_supports import split_verified_supports
        try:
            pieces, scale, removed, report = split_verified_supports(shapes, bounds, owner_index, proof, interval)
        except ValueError as secondary:
            raise ValueError(f"{error} The conditioned source split also failed: {secondary}") from secondary
        report["directConstructionFailure"] = str(error)
        return pieces, scale, removed, report
