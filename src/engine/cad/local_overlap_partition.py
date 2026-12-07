"""Bounded exact-native coverage of a pair, without changing either source solid.

The boxes partition the complete intersection of the native source bounds. A
failed leaf remains uncovered; successful siblings cannot turn it into zero
overlap. This measures volume coverage, not connected-component enclosure or
permission to modify the sources.
"""
import itertools
import math
import time

from OCP.BOPAlgo import BOPAlgo_COMMON
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX, TopAbs_SHELL, TopAbs_SOLID
from OCP.gp import gp_Pnt

from assembly_repair import LocalBooleanError, LocalBooleans, empty_compound, tolerance_limit, valid
from assembly_step import LENGTH_MM, bounds, subshapes
from local_overlap import _intersection, as_window, common_components, invalid_clip_locations
from worker_progress import progress


class _StrictBooleans(LocalBooleans):
    def __call__(self, kind, first, second, phase):
        operation = super().__call__(kind, first, second, phase, with_history=True)
        if operation.HasWarnings():
            # The bounded repair helper tolerates redundant face-builder edges.
            # A complete-pair proof does not inherit that warning exception.
            raise LocalBooleanError(f"{phase}: The native coverage operation reported a warning.", operation)
        return operation.Shape()


def _children(window, counts):
    coordinates = [[window["min"][k] + (window["max"][k] - window["min"][k]) * i / counts[k]
                    for i in range(counts[k] + 1)] for k in range(3)]
    for cell in itertools.product(*(range(count) for count in counts)):
        yield {"min": [coordinates[k][cell[k]] for k in range(3)],
               "max": [coordinates[k][cell[k] + 1] for k in range(3)]}


def _orthogonal_box(shape):
    """Recognize six exact axis planes and their straight, closed corner edges."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Line, GeomAbs_Plane
    from OCP.TopoDS import TopoDS
    vertices = [BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord() for v in subshapes(shape, TopAbs_VERTEX)]
    faces, shells = subshapes(shape, TopAbs_FACE), subshapes(shape, TopAbs_SHELL)
    if len(vertices) != 8 or len(faces) != 6 or not shells or not all(BRep_Tool.IsClosed_s(s) for s in shells):
        return None
    low = [min(p[k] for p in vertices) for k in range(3)]
    high = [max(p[k] for p in vertices) for k in range(3)]
    if any(low[k] >= high[k] for k in range(3)) or set(vertices) != set(itertools.product(*zip(low, high))):
        return None
    if any(BRepAdaptor_Curve(TopoDS.Edge(e)).GetType() != GeomAbs_Line for e in subshapes(shape, TopAbs_EDGE)):
        return None
    planes = set()
    for face in faces:
        surface = BRepAdaptor_Surface(TopoDS.Face(face))
        if surface.GetType() != GeomAbs_Plane:
            return None
        plane = surface.Plane()
        direction, point = plane.Axis().Direction().Coord(), plane.Location().Coord()
        axes = [k for k in range(3) if abs(direction[k]) == 1 and all(direction[j] == 0 for j in range(3) if j != k)]
        if len(axes) != 1 or point[axes[0]] not in (low[axes[0]], high[axes[0]]):
            return None
        planes.add((axes[0], point[axes[0]]))
    return [*low, *high] if len(planes) == 6 else None


def _state(shape, point):
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    classifier = BRepClass3d_SolidClassifier(shape)
    classifier.Perform(gp_Pnt(*point), 1e-10)
    return classifier.State().name


def _controls(shapes, overlap_witnesses, scope_controls):
    if not isinstance(overlap_witnesses, (list, tuple)) or not isinstance(scope_controls, (list, tuple)) or len(overlap_witnesses) + len(scope_controls) > 256:
        raise ValueError("Supply at most 256 bounded native source controls.")
    if any(not isinstance(row, dict) for row in [*scope_controls, *overlap_witnesses]):
        raise ValueError("Native source controls must be structured objects.")
    result = []
    for index, row in enumerate([*scope_controls, *[{**p, "expectedInsideBodyIndices": list(shapes)} for p in overlap_witnesses]]):
        point, expected = row.get("pointMm"), row.get("expectedInsideBodyIndices")
        label = row.get("label", f"control-{index}")
        if (not isinstance(point, (list, tuple)) or len(point) != 3 or
                any(type(v) not in (int, float) or not math.isfinite(v) for v in point) or
                not isinstance(expected, (list, tuple)) or len(set(expected)) != len(expected) or
                any(type(v) is not int or v not in shapes for v in expected) or not isinstance(label, str) or len(label) > 120):
            raise ValueError("A source control needs finite coordinates and explicit selected-body occupancy.")
        states = {str(i): _state(shape, point) for i, shape in shapes.items()}
        verified = all(states[str(i)] == ("TopAbs_IN" if i in expected else "TopAbs_OUT") for i in shapes)
        result.append({"label": label, "pointMm": list(point), "expectedInsideBodyIndices": list(expected),
                       "sourceStates": states, "sourceVerified": verified, "cellChecks": []})
    return result


def _cell(shapes, window, boolean, controls=(), *, locate_invalid_clip=False):
    blockers, clipped = [], []
    zero_proved = False
    box = BRepPrimAPI_MakeBox(gp_Pnt(*window["min"]), gp_Pnt(*window["max"])).Shape()
    for index, shape in shapes.items():
        result = _intersection(boolean, shape, box, "partition-overlap-clip", shapes, blockers, bodyIndex=index)
        if result is None:
            return None, blockers
        if not all(valid(result)):
            blocker = {"phase": "partition-overlap-clip", "bodyIndex": index,
                       "reason": "The clipped source failed exact native validity."}
            if locate_invalid_clip:
                try:
                    blocker["alerts"] = invalid_clip_locations(result, index, shape)
                except (ValueError, RuntimeError, Standard_Failure) as error:
                    blocker["reason"] += " Native failure locations could not be extracted: " + str(error)[:300]
            blockers.append(blocker)
            return None, blockers
        if empty_compound(result):
            common = result
            zero_proved = True
            break
        clipped.append(result)
    else:
        # Bounded native boxes can independently prove zero positive volume.
        extents = [bounds(shape) for shape in clipped]
        if any(max(box[k] for box in extents) >= min(box[k + 3] for box in extents) for k in range(3)):
            common = None
            zero_proved = True
        else:
            common = _intersection(boolean, *clipped, "partition-overlap-common", shapes, blockers)
            if common is None:
                return None, blockers
    solids = subshapes(common, TopAbs_SOLID) if common is not None else []
    control_failures = []
    for control in controls:
        if not all(window["min"][k] <= control["pointMm"][k] <= window["max"][k] for k in range(3)):
            continue
        states = [_state(solid, control["pointMm"]) for solid in solids]
        expected = len(control["expectedInsideBodyIndices"]) == 2
        inside = "TopAbs_IN" in states
        # A partition cap may turn a genuine interior source witness into ON.
        on_cap = any(control["pointMm"][k] in (window["min"][k], window["max"][k]) for k in range(3))
        passed = control["sourceVerified"] and ((inside or (on_cap and "TopAbs_ON" in states)) if expected else not any(s != "TopAbs_OUT" for s in states))
        control["cellChecks"].append({"boundsMm": window, "commonSolidStates": states, "passed": passed})
        if not passed:
            control_failures.append(control)
    if control_failures:
        first = control_failures[0]
        blockers.append({"phase": "partition-overlap-control", "reason":
                         f"Native common occupancy disagrees with {len(control_failures)} independently bound source controls; see witnessChecks.",
                         "controlLabel": first["label"], "pointMm": first["pointMm"]})
    if blockers:
        return None, blockers
    if common is None:
        return [], blockers
    try:
        components = common_components(common)
        if not components and not zero_proved:
            blockers.append({"phase": "partition-overlap-zero-volume", "reason":
                             "A zero-volume native common cannot independently exclude a thin volumetric overlap when the source clips have intersecting bounds."})
            return None, blockers
        return components, blockers
    except (ValueError, RuntimeError, Standard_Failure) as error:
        blockers.append({"phase": "partition-overlap-common", "reason": str(error) or type(error).__name__})
        return None, blockers


def measure_location_window(shapes, window):
    """Run only the bounded operation, with the partition route's zero-volume checks."""
    components, blockers = _cell(shapes, window, _StrictBooleans(3), locate_invalid_clip=True)
    try:
        from source_face_neighborhood import measure_source_neighborhood
        progress("partition-overlap-source-neighborhood")
        context = {"sourceNeighborhood": measure_source_neighborhood(shapes, window)}
    except (ImportError, ValueError, RuntimeError, Standard_Failure) as error:
        context = {"sourceNeighborhoodError": (str(error) or type(error).__name__)[:280]}
    if components is None:
        return {"status": "blocked", "blockers": blockers, "repairEligible": False, **context}
    return {"status": "measured", "blockers": blockers, "repairEligible": False, **context,
            "measurement": {"components": components, "volumeMm3": math.fsum(c["volumeMm3"] for c in components),
                            "wholePairCovered": False}}


def measure_partitioned(shapes, selected, *, split_counts=(1, 2, 4), max_depth=3, max_cells=128,
                        deadline_seconds=480, overlap_witnesses=(), scope_controls=()):
    """Return exact measurement or explicit unresolved cells for two native solids.

    ``selected`` uses the existing local-overlap occurrence contract. The native
    source validity is independently rechecked, so supplied flags cannot promote
    an invalid source. No user window can truncate this full-pair scope.
    """
    if len(shapes) != 2 or len(selected) != 2 or {row["bodyIndex"] for row in selected} != set(shapes):
        raise ValueError("Full-pair coverage requires exactly two bound source occurrences.")
    if any(shape.IsNull() or shape.ShapeType() != TopAbs_SOLID for shape in shapes.values()):
        raise ValueError("Full-pair coverage requires two complete native source solids.")
    if (len(split_counts) != 3 or any(type(v) is not int or not 1 <= v <= 16 for v in split_counts)
            or type(max_depth) is not int or not 0 <= max_depth <= 8
            or type(max_cells) is not int or not math.prod(split_counts) <= max_cells <= 1024):
        raise ValueError("Invalid bounded native partition budget.")
    if type(deadline_seconds) not in (float, int) or not math.isfinite(deadline_seconds) or deadline_seconds <= 0:
        raise ValueError("The native partition deadline must be finite and positive.")
    started = time.monotonic()
    blockers = []
    controls = _controls(shapes, overlap_witnesses, scope_controls)
    failed_source_controls = [control for control in controls if not control["sourceVerified"]]
    if failed_source_controls:
        first = failed_source_controls[0]
        blockers.append({"phase": "partition-overlap-source-control", "reason":
                         f"{len(failed_source_controls)} source controls lack the expected unambiguous native occupancy; see witnessChecks.",
                         "controlLabel": first["label"], "pointMm": first["pointMm"]})
    for row in selected:
        if row.get("identity") != "geometry":
            blockers.append({"phase": "partition-overlap-source-identity", "bodyIndex": row["bodyIndex"],
                             "reason": "The complete source occurrence lacks an independently reconciled geometry identity."})
        standard, exact = valid(shapes[row["bodyIndex"]])
        if not standard or not exact or not row.get("standard") or not row.get("exact"):
            blockers.append({"phase": "partition-overlap-source-validity", "bodyIndex": row["bodyIndex"],
                             "reason": "The complete source solid failed exact native validity."})
    extents = [bounds(shape) for shape in shapes.values()]
    padding = max(LENGTH_MM * 8, *(2 * tolerance for shape in shapes.values() for tolerance in tolerance_limit(shape)))
    lower = [max(box[k] for box in extents) for k in range(3)]
    upper = [min(box[k + 3] for box in extents) for k in range(3)]
    disjoint = any(lower[k] > upper[k] for k in range(3))
    # An empty bounds intersection has no geometric window. Keep the displayed
    # separating box ordered while the independent disjoint flag proves zero.
    scope = {"min": [min(lower[k], upper[k]) - padding for k in range(3)],
             "max": [max(lower[k], upper[k]) + padding for k in range(3)]}
    analytic = [_orthogonal_box(shape) for shape in shapes.values()]
    expected_volume = math.prod(max(0, min(box[k + 3] for box in analytic) - max(box[k] for box in analytic)) for k in range(3)) if all(analytic) else None
    if expected_volume is None:
        blockers.append({"phase": "partition-overlap-independent-coverage", "reason":
                         "General curved native solids still require independent occupancy and component coverage; clean native Boolean cells alone cannot prove complete physical overlap."})
    queue = [] if disjoint or expected_volume == 0 else [(window, 0, str(i)) for i, window in enumerate(_children(scope, split_counts))]
    cells, attempts = [], 0
    boolean = _StrictBooleans(limit=max_cells * 6)
    while queue:
        window, depth, key = queue.pop(0)
        if time.monotonic() - started >= deadline_seconds:
            for pending, pending_depth, pending_key in [(window, depth, key), *queue]:
                cells.append({"id": pending_key, "boundsMm": pending, "depth": pending_depth, "status": "blocked",
                              "blockers": [{"phase": "partition-overlap-deadline",
                                            "reason": "The bounded native measurement deadline was reached before this cell."}]})
            break
        attempts += 1
        progress("partition-overlap-cell", cell=key, depth=depth, attemptedCells=attempts,
                 remainingCells=len(queue), boundsMm=window)
        control_lengths = [len(control["cellChecks"]) for control in controls]
        components, failures = _cell(shapes, window, boolean, controls)
        if components is None and depth < max_depth and attempts + len(queue) + 2 <= max_cells:
            for control, length in zip(controls, control_lengths, strict=True):
                del control["cellChecks"][length:]
            axis = max(range(3), key=lambda k: window["max"][k] - window["min"][k])
            counts = tuple(2 if k == axis else 1 for k in range(3))
            queue[0:0] = [(child, depth + 1, f"{key}.{i}") for i, child in enumerate(_children(window, counts))]
            continue
        cells.append({"id": key, "boundsMm": window, "depth": depth,
                      "status": "blocked" if components is None else "measured",
                      **({"blockers": failures} if components is None else
                         {"volumeMm3": math.fsum(row["volumeMm3"] for row in components), "components": components})})
    unresolved = [row for row in cells if row["status"] == "blocked"]
    measured = [row for row in cells if row["status"] == "measured"]
    complete = not blockers and not unresolved
    # Successful leaves have disjoint interiors. Summing their signed native
    # solid volumes cannot double-count a positive-volume seam.
    volume = math.fsum(row["volumeMm3"] for row in measured)
    if expected_volume is not None and not math.isclose(volume, expected_volume, rel_tol=2e-10, abs_tol=1e-12):
        blockers.append({"phase": "partition-overlap-analytic-volume", "reason":
                         "The native measured volume does not match the independently recognized orthogonal-box intersection."})
        complete = False
    if unresolved:
        blockers.append({"phase": "partition-overlap-coverage", "reason":
                         "Exact native measurement remains unresolved in partition cells.",
                         "unresolvedCellIds": [row["id"] for row in unresolved]})
    return {"status": "measured" if complete else "blocked", "repairEligible": False,
            "blockers": blockers,
            "measurement": {"volumeMm3": volume, "wholePairCovered": complete,
                            "components": [component for row in measured for component in row["components"]]},
            "coverage": {"method": "exact-native-box-partition", "complete": complete,
                         "scopeBoundsMm": scope, "sourceBoundsMm": [as_window(box) for box in extents],
                         "boundsPaddingMm": padding, "disjointSourceBounds": disjoint,
                         "attemptedCellCount": attempts, "measuredCellCount": len(measured),
                         "unresolvedCellCount": len(unresolved), "cells": cells,
                         "unresolvedCells": unresolved, "booleanWarnings": sorted(boolean.warnings),
                         "independentCoverage": {"method": "exact-axis-aligned-boxes" if expected_volume is not None else "unproved-native-occupancy",
                                                 "passed": expected_volume is not None and complete,
                                                 **({"expectedVolumeMm3": expected_volume} if expected_volume is not None else {})},
                         "witnessChecks": controls,
                         "budget": {"splitCounts": list(split_counts), "maxDepth": max_depth, "maxCells": max_cells,
                                    "deadlineSeconds": deadline_seconds},
                         "scope": "full-pair-volume", "componentConnectivityProved": False,
                         "sourceUnchanged": True}}
