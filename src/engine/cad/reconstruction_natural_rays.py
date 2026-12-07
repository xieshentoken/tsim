"""Verify signed source-bound ownership witnesses for a natural CAD interface."""

from dataclasses import dataclass
import math

from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.gp import gp_Dir, gp_Lin, gp_Pnt

from reconstruction_rays import AXES, Crossing, DirectionalRays, RAY_ROUNDOFF_MM, physical_reference_events
from reconstruction_natural_recipe import validate_ribbon
from reconstruction_reference_gap import TRANSITIONS, one_boundary


STATES_FOR_SIGN = {"overlap": ["inside", "inside"], "clearance": ["outside", "outside"]}


@dataclass(frozen=True)
class NaturalRayChart:
    offsets: tuple
    measurements: dict


def _face_indices(value):
    return (isinstance(value, list) and 0 < len(value) <= 64 and
            all(type(i) is int and i > 0 for i in value) and len(set(value)) == len(value))


def _finite(value):
    return type(value) in (float, int) and math.isfinite(value)


def _coordinates(value, size):
    return isinstance(value, list) and len(value) == size and all(_finite(x) for x in value)


def validate_natural(request, pair, selected):
    if (request.keys() - {"referenceApproaches", "atlas"} != {"bodyIndices", "retainedFaceIndices", "trimmedFaceIndices", "charts"} or
            not set(pair) <= set(selected) or not _face_indices(request["retainedFaceIndices"]) or
            not _face_indices(request["trimmedFaceIndices"])):
        raise ValueError("A natural contour requires two selected originals and scoped native source faces.")
    approaches = request.get("referenceApproaches", [])
    if (not isinstance(approaches, list) or len(approaches) > 16 or any(
            not isinstance(row, dict) or row.keys() != {
                "authorityBodyIndex", "authoritativeFaceIndex", "conflictingFaceIndex"} or
            not all(type(i) is int for i in row.values()) or row["authorityBodyIndex"] != pair[1] or
            row["authoritativeFaceIndex"] == row["conflictingFaceIndex"] or
            not {row["authoritativeFaceIndex"], row["conflictingFaceIndex"]} <= set(request["trimmedFaceIndices"])
            for row in approaches)):
        raise ValueError("A natural-overlap approach must name two approved source faces on the trimmed owner.")
    if len({(row["authoritativeFaceIndex"], row["conflictingFaceIndex"]) for row in approaches}) != len(approaches):
        raise ValueError("A natural contour repeats a face-referenced approach.")
    allowed = dict(zip(pair, (set(request["retainedFaceIndices"]), set(request["trimmedFaceIndices"])), strict=True))
    charts = request["charts"]
    if not isinstance(charts, list) or not 1 <= len(charts) <= 12:
        raise ValueError("A natural contour requires one to twelve approved directional charts.")
    seen, overlap = set(), False
    for chart in charts:
        ordered = chart.get("rayBodyIndices")
        if (chart.keys() != {"axis", "rayBodyIndices", "rays"} or chart["axis"] not in AXES or
                not isinstance(ordered, list) or len(ordered) != 2 or
                not all(type(i) is int and i in pair for i in ordered) or ordered[0] == ordered[1] or
                not isinstance(chart["rays"], list) or not 1 <= len(chart["rays"]) <= 4096):
            raise ValueError("A natural contour has an invalid direction, material order or sample count.")
        axis = AXES[chart["axis"]]
        for ray in chart["rays"]:
            if ray.keys() != {"pointMm", "halfLengthMm", "sign", "sourceCrossingsMm", "sourceFaceIndices"}:
                raise ValueError("A natural contour ray requires its original intersections and face identity.")
            coordinate, span = ray["pointMm"], ray["halfLengthMm"]
            hits, faces = ray["sourceCrossingsMm"], ray["sourceFaceIndices"]
            if (not _coordinates(coordinate, 3) or not _coordinates(hits, 2) or not _finite(span) or span <= 0 or
                    not all(abs(coordinate[axis] - hit) < span for hit in hits) or
                    _source_sign(_separation(hits)) != ray["sign"] or
                    not isinstance(faces, list) or len(faces) != 2 or
                    not all(_face_indices(group) and set(group) <= allowed[owner]
                            for group, owner in zip(faces, ordered, strict=True))):
                raise ValueError("The natural contour ray has an unbound crossing, sign or source face.")
            key = (chart["axis"], *(x for i, x in enumerate(coordinate) if i != axis))
            if key in seen:
                raise ValueError("A natural contour repeats the same directional ray.")
            seen.add(key)
            overlap |= ray["sign"] == "overlap"
    if not overlap or len(seen) > 4096:
        raise ValueError("A natural contour requires measured penetration and at most 4,096 distinct rays.")
    if "atlas" in request:
        validate_ribbon(request)


def overlap_contains(request, xyz):
    """Require an explicit signed ray across the point whose ownership will change."""
    for chart in request["charts"]:
        axis = AXES[chart["axis"]]
        for ray in chart["rays"]:
            if ray["sign"] != "overlap":
                continue
            end, start = ray["sourceCrossingsMm"]
            if start < xyz[axis] < end and all(xyz[i] == ray["pointMm"][i] for i in range(3) if i != axis):
                return True
    return False


def reference_approach_matches(request, reference):
    indices = reference["bodyIndices"]
    if ("junction" not in reference or set(request["bodyIndices"]) != set(indices) or
            request["bodyIndices"][1] != reference["authorityBodyIndex"]):
        return False
    keys = ("authorityBodyIndex", "authoritativeFaceIndex", "conflictingFaceIndex")
    return any(all(row[k] == reference[k] for k in keys) for row in request.get("referenceApproaches", ()))


def reference_approach_point(reference):
    approach = reference["junction"]["approach"]
    coordinate = list(approach["pointMm"])
    coordinate[AXES[reference["axis"]]] = math.fsum(approach["sourceCrossingsMm"][key]
                                                    for key in ("other", "authority")) / 2
    return coordinate


def _separation(offsets):
    return offsets[1] - offsets[0]


def _source_sign(separation):
    if separation > RAY_ROUNDOFF_MM:
        return "clearance"
    if separation < -RAY_ROUNDOFF_MM:
        return "overlap"
    return "junction"


def _crossings(sensor, sample):
    point = sample["pointMm"]
    hits = sensor.crossings(point, sample["halfLengthMm"])
    offsets = tuple(one_boundary(group, orientation, point)
                    for group, orientation in zip(hits, TRANSITIONS, strict=True))
    return offsets, hits


def _summary(samples, offsets):
    signs = {key: [] for key in (*STATES_FOR_SIGN, "junction")}
    for sample, hit in zip(samples, offsets, strict=True):
        signs[sample["sign"]].append(_separation(hit))
    return {key: {"count": len(values), "minMm": min(values), "maxMm": max(values)}
            for key, values in signs.items() if values}


def measure_source_chart(shapes, request, chart):
    """Measure exact frozen source crossings and both material states at their midpoints."""
    retained, trimmed = request["bodyIndices"]
    allowed = {retained: set(request["retainedFaceIndices"]),
               trimmed: set(request["trimmedFaceIndices"])}
    sensor = DirectionalRays(shapes, {**chart, "bodyIndices": request["bodyIndices"]}, identify_faces=True)
    offsets = []
    for sample in chart["rays"]:
        point, sign = sample["pointMm"], sample["sign"]
        measured, hits = _crossings(sensor, sample)
        x = point[sensor.axis]
        drift = max(abs(x + u - v) for u, v in zip(measured, sample["sourceCrossingsMm"], strict=True))
        if drift > RAY_ROUNDOFF_MM or _source_sign(_separation(measured)) != sign:
            raise ValueError(f"The approved natural-interface crossings do not match frozen geometry at {point}.")
        boundaries = [set(group) for group in sample["sourceFaceIndices"]]
        for owner, observed, approved in zip(sensor.ids, hits, boundaries, strict=True):
            if {event.face for event in observed} != approved or not approved <= allowed[owner]:
                raise ValueError(f"A natural-interface crossing exceeds the approved source face neighborhood at {point}.")
        states = sensor.states(point, math.fsum(measured) / 2)
        if sign in STATES_FOR_SIGN and states != STATES_FOR_SIGN[sign]:
            raise ValueError(f"Frozen CAD does not confirm the two material states on a signed ray at {point}.")
        offsets.append(measured)
    return NaturalRayChart(tuple(offsets), _summary(chart["rays"], offsets))


def verify_chart(shapes, request, chart, source, *, report=None):
    """Recompute every source-driven ownership/clearance observation on a native or STEP shape."""
    retained, _ = request["bodyIndices"]
    sensor = DirectionalRays(shapes, {**chart, "bodyIndices": request["bodyIndices"]}, confirm_reference_domain=True)
    keep = sensor.ids.index(retained)
    observed, max_drift = [], 0.0
    total = len(chart["rays"])
    if report is not None:
        report(0, total)
    for sample, prior in zip(chart["rays"], source.offsets, strict=True):
        point, sign = sample["pointMm"], sample["sign"]
        after, _ = _crossings(sensor, sample)
        target = (prior[keep], prior[keep]) if sign == "overlap" else prior
        drift = max(abs(a - b) for a, b in zip(after, target, strict=True))
        max_drift = max(max_drift, drift)
        expect_sign = "junction" if sign == "overlap" else sign
        if drift > RAY_ROUNDOFF_MM or _source_sign(_separation(after)) != expect_sign:
            raise ValueError(f"A native natural-interface crossing has moved or has the wrong ordering at {point}.")
        if sign != "junction":
            midpoint = math.fsum(prior if sign == "overlap" else after) / 2
            expected = (["inside" if i == keep else "outside" for i in range(2)]
                        if sign == "overlap" else STATES_FOR_SIGN[sign])
            if sensor.states(point, midpoint) != expected:
                raise ValueError(f"The natural interface does not have the approved final material states at {point}.")
        observed.append(after)
        if report is not None:
            report(len(observed), total)
    return {"axis": chart["axis"], "rayBodyIndices": list(sensor.ids), "source": source.measurements,
            "candidate": _summary(chart["rays"], observed), "maxCrossingDriftMm": max_drift,
            "confirmedTrimPaddingEvents": sensor.confirmed_padding_events}


def verify_duplicate_rays(component, charts, *, report=None):
    """Prove the exact closed duplicate spans each measured IN/IN interval."""
    monitor = IntCurvesFace_ShapeIntersector()
    monitor.Load(component, RAY_ROUNDOFF_MM)
    count = 0
    max_drift = 0.
    total = sum(sample["sign"] != "junction" for chart in charts for sample in chart["rays"])
    if report is not None:
        report(0, total)
    for chart in charts:
        axis = AXES[chart["axis"]]
        direction = gp_Dir(*(int(i == axis) for i in range(3)))
        for sample in chart["rays"]:
            sign = sample["sign"]
            if sign == "junction":
                continue
            point, half = sample["pointMm"], sample["halfLengthMm"]
            ray = gp_Lin(gp_Pnt(*point), direction)
            monitor.Perform(ray, -half, half)
            if not monitor.IsDone():
                raise ValueError(f"The closed natural duplicate cannot be measured at {point}.")
            indices = physical_reference_events(monitor, ray, half, verify_winding=True)
            if sign == "clearance":
                if indices:
                    raise ValueError(f"The bounded native atlas intersects a measured original clearance at {point}.")
                count += 1
                if report is not None:
                    report(count, total)
                continue
            transitions = tuple(reversed(TRANSITIONS))
            candidates = tuple([Crossing(monitor.WParameter(j), None, monitor.Transition(j))
                                for j in indices if monitor.Transition(j) == kind] for kind in transitions)
            if sum(map(len, candidates)) != len(indices):
                raise ValueError(f"The bounded native atlas has an unclassified material transition at {point}.")
            enter, leave = (one_boundary(events, kind, point)
                            for kind, events in zip(transitions, candidates, strict=True))
            expected = sorted(sample["sourceCrossingsMm"])
            error = max(abs(point[axis] + offset - x) for offset, x in zip((enter, leave), expected, strict=True))
            if enter >= leave or error > RAY_ROUNDOFF_MM:
                raise ValueError(f"The bounded native atlas does not match both original overlap boundaries at {point}.")
            max_drift = max(max_drift, error)
            count += 1
            if report is not None:
                report(count, total)
    return {"sampleCount": count, "maxDuplicateCrossingDriftMm": max_drift}
