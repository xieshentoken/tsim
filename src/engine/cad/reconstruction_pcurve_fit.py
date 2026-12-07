"""Measure full-range replacement trims on immutable supports before applying a search goal."""
from bisect import bisect_left
from functools import lru_cache
import math

from OCP.Approx import Approx_SameParameter
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomProjLib import GeomProjLib
from OCP.Precision import Precision
from OCP.collections import HArray1_gp_Pnt2d
from OCP.gp import gp_Vec2d

from reconstruction_curves import (
    BoundaryError, NATIVE_ERRORS, align_periodic, closest_uv, deviation_witness, interpolate,
    refined_projection_parameters,
)


PROFILE_VERSION = 1
DEFAULT_DIVISOR = 32
MAX_STATIONS = 1536
MAX_REFINEMENTS = 6


def target_for(policy, budget, best=None):
    default = min(budget, Precision.Confusion_s()) / DEFAULT_DIVISOR
    mode = policy["mode"]
    if mode == "default":
        return default
    if mode == "auto":
        if best is None or best < default:
            return default
        # Keep enough numerical headroom for the same measurement in a fresh worker.
        return min(max(default, best + max(1e-12, best * 1e-6)), math.nextafter(budget, 0.0))
    goal = policy.get("targetMm")
    if mode != "explicit" or type(goal) not in (float, int) or not math.isfinite(goal) or not 0 < goal < budget:
        raise BoundaryError("The explicit search target must be positive and below the original native edge tolerance.")
    return goal


def validate_policy(policy, budget):
    if not isinstance(policy, dict) or set(policy) != ({"mode", "targetMm"} if policy.get("mode") == "explicit" else {"mode"}):
        raise BoundaryError("Invalid parameter-curve fit policy.")
    return target_for(policy, budget)


def validate_fit_plan(fit_plan, rows):
    """Match a previously measured search goal to the exact approved STEP writes."""
    if fit_plan is None:
        return
    if (not isinstance(fit_plan, dict) or set(fit_plan) != {"profileVersion", "edgeIndex", "sourceStepEdgeEntity", "targets"} or
            fit_plan["profileVersion"] != PROFILE_VERSION or type(fit_plan["edgeIndex"]) is not int or
            type(fit_plan["sourceStepEdgeEntity"]) is not int or not 1 <= len(rows) <= 2 or
            any(row["edgeIndex"] != fit_plan["edgeIndex"] or row["sourceStepEdgeEntity"] != fit_plan["sourceStepEdgeEntity"]
                for row in rows)):
        raise BoundaryError("The measured search goals do not match the reviewed original STEP edge.")
    targets = fit_plan["targets"]
    if (not isinstance(targets, list) or len(targets) != len(rows) or
            any(not isinstance(item, dict) or set(item) != {"faceIndex", "targetMm"} or type(item["faceIndex"]) is not int or
                type(item["targetMm"]) not in (int, float) or not math.isfinite(item["targetMm"]) or item["targetMm"] <= 0
                for item in targets) or
            [item["faceIndex"] for item in targets] != sorted(row["targetFaceIndex"] for row in rows)):
        raise BoundaryError("The measured search goals do not match the reviewed face-side writes.")


def fit_with_witnesses(curve, guide, trim, first, last, budget, policy, check_chart, side):
    """Select among finite, measured candidates using the same search for every goal policy."""
    goal = validate_policy(policy, budget)
    default = target_for({"mode": "default"}, budget)
    side.update(defaultTargetMm=default, targetMm=goal, parameterRange=[first, last], fit="failed", attempts=[])
    best, best_rejected = None, None

    def evaluate(method, build):
        nonlocal best, best_rejected
        attempt = {"method": method}
        side["attempts"].append(attempt)
        try:
            candidate = build()
            if candidate is None:
                attempt["outcome"] = "no_curve"
                return None
            # Use the finite receiver interval, including its endpoints.
            distance, parameter = deviation_witness(guide, Geom2dAdaptor_Curve(candidate, first, last), trim.adaptor)
            if parameter is None or not math.isfinite(distance):
                attempt["outcome"] = "extremum_unavailable"
                return None
            uv = candidate.Value(parameter)
            witness = {"method": method, "maxDeviationMm": distance, "parameter": parameter,
                       "pointMm": list(guide.Value(parameter).Coord()), "uv": list(uv.Coord()),
                       "liftedPointMm": list(trim.adaptor.Value(*uv.Coord()).Coord())}
            attempt["maxDeviationMm"] = distance
            try:
                check_chart(candidate)
            except BoundaryError as error:
                attempt.update(outcome="chart_rejected", reason=str(error)[:240])
                if best_rejected is None or distance < best_rejected["maxDeviationMm"]:
                    best_rejected = witness
                return parameter
            attempt["outcome"] = "measured"
            if best is None or distance < best[1]["maxDeviationMm"]:
                best = candidate, witness
            return parameter
        except NATIVE_ERRORS as error:
            attempt.update(outcome="numeric_error", reason=(str(error) or type(error).__name__)[:240])
            return None

    def reparameterize():
        fit = Approx_SameParameter(guide, trim.pcurve, trim.adaptor, default / 50)
        return fit.Curve2d() if fit.IsDone() else None

    def project_native():
        candidate = GeomProjLib.Curve2d_s(curve, first, last, trim.surface, default / 40)
        if candidate is not None:
            start = candidate.Value(first)
            candidate.Translate(gp_Vec2d(start, align_periodic(trim.pcurve.Value(first), start, trim.adaptor)))
        return candidate

    evaluate("original-trace-reparameterized", reparameterize)
    evaluate("native-surface-projection", project_native)

    @lru_cache(maxsize=MAX_STATIONS)
    def uv_at(parameter):
        # Solve for a point on the original UV branch at fixed numerical precision.
        # A point-to-support mismatch is measured, even if it exceeds the search goal.
        return closest_uv(trim, guide.Value(parameter), parameter, default)

    parameters = refined_projection_parameters(curve, trim, first, last)
    min_step = max(abs(first), abs(last), last - first) * 2e-12
    for _ in range(MAX_REFINEMENTS):
        stations = [first]
        for t in parameters[1:-1]:
            if t - stations[-1] > min_step and last - t > min_step:
                stations.append(t)
        stations.append(last)
        if len(stations) > MAX_STATIONS:
            break
        witness = evaluate("knot-refined-surface-projection", lambda: interpolate(
            stations, [uv_at(t) for t in stations], HArray1_gp_Pnt2d, Geom2dAPI_Interpolate))
        if witness is None or (best and best[1]["maxDeviationMm"] < min(default, goal)):
            break
        pos = bisect_left(stations, witness)
        left = stations[max(pos - 1, 0)]
        right = stations[min(pos + (pos < len(stations) and stations[pos] == witness), len(stations) - 1)]
        updated = sorted({*stations, witness, (left + witness) / 2, (right + witness) / 2})
        if updated == parameters:
            break
        parameters = updated

    if best is None:
        if best_rejected is not None:
            side["rejectedBest"] = best_rejected
        side["reason"] = "no_measurable_candidate"
        raise BoundaryError("No full-edge candidate passed the original endpoint and chart checks within the search budget.")
    candidate, witness = best
    distance = witness["maxDeviationMm"]
    goal = target_for(policy, budget, distance)
    side.update(best=witness, targetMm=goal)
    if not distance < goal:
        side["reason"] = "above_native_limit" if distance >= budget else "above_target"
        raise BoundaryError("The best measured full-edge candidate exceeds the effective search target.")
    return candidate, goal, witness["method"]
