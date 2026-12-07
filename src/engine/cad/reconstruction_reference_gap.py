"""Verify a user-chosen native face in a source with distinct competing crossings."""

from dataclasses import dataclass
import math

from OCP.IntCurveSurface import IntCurveSurface_In, IntCurveSurface_Out

from reconstruction_rays import DirectionalRays, RAY_ROUNDOFF_MM


TRANSITIONS = (IntCurveSurface_Out, IntCurveSurface_In)
JUNCTION_STATIONS = ("approach", "zero", "departure")


@dataclass(frozen=True)
class ReferenceGapSource:
    line_offsets: tuple
    measurements: dict
    coincident_other_faces: tuple
    junction_offsets: tuple = ()


def junction_samples(row):
    junction = row.get("junction")
    if junction is None:
        return []
    return [junction[name] for name in (*JUNCTION_STATIONS, "nearZero") if name in junction]


def one_boundary(crossings, transition, origin):
    if not crossings or any(hit.transition != transition for hit in crossings):
        raise ValueError(f"An oriented material boundary is unresolved on referenced ray at {origin}.")
    offsets = [hit.offset for hit in crossings]
    if max(offsets) - min(offsets) > RAY_ROUNDOFF_MM:
        raise ValueError(f"Expected one distinct material boundary on referenced ray at {origin}.")
    return min(offsets)


def _measure_source_ray(sensor, row, sample, side):
    authority, conflict = row["authoritativeFaceIndex"], row["conflictingFaceIndex"]
    origin = sample["pointMm"]
    observed = sensor.crossings(origin, sample["halfLengthMm"])
    same_owner, other = observed[side], observed[1 - side]
    parts = {face: [hit for hit in same_owner if hit.face == face] for face in (authority, conflict)}
    if any(hit.face not in parts for hit in same_owner):
        raise ValueError(f"An unapproved source face crosses referenced ray at {origin}.")
    selected = one_boundary(parts[authority], TRANSITIONS[side], origin)
    competing = one_boundary(parts[conflict], TRANSITIONS[side], origin)
    unambiguous = one_boundary(other, TRANSITIONS[1 - side], origin)
    if abs(selected - competing) <= RAY_ROUNDOFF_MM:
        raise ValueError(f"The approved source faces have no distinct crossing on referenced ray at {origin}.")
    location = origin[sensor.axis]
    for name, offset in (("other", unambiguous), ("authority", selected), ("conflict", competing)):
        if abs(location + offset - sample["sourceCrossingsMm"][name]) > RAY_ROUNDOFF_MM:
            raise ValueError(f"The source {name} face does not match its approved crossing at {origin}.")
    pair = (selected, unambiguous) if side == 0 else (unambiguous, selected)
    return pair, {hit.face for hit in other}


def _interval_signs(pairs, approach_cut=False):
    approach, zero, departure = (end - start for start, end in pairs[:3])
    left_valid = abs(approach) <= RAY_ROUNDOFF_MM if approach_cut else approach < -RAY_ROUNDOFF_MM
    return left_valid and abs(zero) <= RAY_ROUNDOFF_MM and departure > RAY_ROUNDOFF_MM


def measure_reference_source(shapes, row, face_coverage=None):
    sensor = DirectionalRays(shapes, row, identify_faces=True)
    side = sensor.ids.index(row["authorityBodyIndex"])
    pairs, colocated = [], []
    for sample in row["rays"]:
        origin = sample["pointMm"]
        pair, other_faces = _measure_source_ray(sensor, row, sample, side)
        separation = pair[1] - pair[0]
        if (separation <= 0 or
                not row["minSeparationMm"] - RAY_ROUNDOFF_MM <= separation <= row["maxSeparationMm"] + RAY_ROUNDOFF_MM):
            raise ValueError(f"The authoritative source face has no approved positive clearance at {origin}.")
        pairs.append(pair)
        if len(other_faces) == 2 and sensor.states(origin, math.fsum(pair) / 2)[1 - side] == "unresolved":
            colocated.append(tuple(sorted(other_faces)))
        if face_coverage is not None:
            face_coverage[sensor.ids[side]].add(row["authoritativeFaceIndex"])
            face_coverage[sensor.ids[1 - side]].update(other_faces)
    junction = []
    for sample in junction_samples(row):
        pair, other_faces = _measure_source_ray(sensor, row, sample, side)
        junction.append(pair)
        if face_coverage is not None:
            face_coverage[sensor.ids[1 - side]].update(other_faces)
    if junction and not _interval_signs(junction):
        raise ValueError("The measured native source junction does not bracket its approved zero.")
    gaps = [end - start for start, end in pairs]
    source = {key: row[key] for key in ("bodyIndices", "authorityBodyIndex", "authoritativeFaceIndex", "conflictingFaceIndex")}
    common_seam = colocated[0] if len(colocated) == len(pairs) and len(set(colocated)) == 1 else ()
    measurements = {**source, "sampleCount": len(pairs), "duplicateSourceRayCount": len(pairs),
                    "beforeMinMm": min(gaps), "beforeMaxMm": max(gaps)}
    if junction:
        measurements["junctionSourceSeparationsMm"] = [end - start for start, end in junction]
    return ReferenceGapSource(tuple(pairs), measurements, common_seam, tuple(junction))


def _candidate_boundaries(sensor, sample, *, verify_winding=False):
    origin = sample["pointMm"]
    observed = sensor.crossings(origin, sample["halfLengthMm"], verify_winding=verify_winding)
    return [one_boundary(hits, transition, origin) for hits, transition in zip(observed, TRANSITIONS)]


def _verify_junction(sensor, row, source, *, approach_cut):
    source_offsets = source.junction_offsets
    samples = junction_samples(row)
    actual = [_candidate_boundaries(sensor, sample, verify_winding=i == len(JUNCTION_STATIONS))
              for i, sample in enumerate(samples)]
    if not _interval_signs(actual, approach_cut):
        raise ValueError("The reconstructed junction does not preserve the geometric zero and directional ordering.")
    drifting = []
    authority = sensor.ids.index(row["authorityBodyIndex"])
    for i, (before, after) in enumerate(zip(source_offsets, actual, strict=True)):
        target = list(before)
        if i == 0 and approach_cut:
            target[authority] = before[1 - authority]
        drifting.extend(abs(a - b) for a, b in zip(target, after))
    departure = sensor.states(samples[2]["pointMm"], math.fsum(actual[2]) / 2)
    if max(drifting) > RAY_ROUNDOFF_MM or "inside" in departure:
        raise ValueError("The reconstructed junction moves a bound crossing or closes the measured open side.")
    absolute = [[sample["pointMm"][sensor.axis] + offset for offset in crossings]
                for sample, crossings in zip(samples, actual, strict=True)]
    result = {"junctionAfterSeparationsMm": [end - start for start, end in actual],
              "junctionObservedCrossingsMm": absolute, "junctionDepartureStates": departure,
              "junctionMaxCrossingDriftMm": max(drifting), "junctionApproachTrimmed": approach_cut}
    if len(actual) == 4:
        left, right = actual[3]
        signed = right - left
        state = sensor.states(samples[3]["pointMm"], math.fsum(actual[3]) / 2)
        resolved = "unresolved"
        if signed > RAY_ROUNDOFF_MM and state == ["outside", "outside"]:
            resolved = "clearance"
        if signed < -RAY_ROUNDOFF_MM and state == ["inside", "inside"]:
            resolved = "overlap"
        result["junctionNearZeroClassification"] = resolved
    return result


def verify_reference_gap(shapes, row, source, *, approach_cut=False):
    sensor = DirectionalRays(shapes, row, confirm_reference_domain=True)
    gaps, drift = [], []
    for sample, before in zip(row["rays"], source.line_offsets, strict=True):
        origin = sample["pointMm"]
        after = _candidate_boundaries(sensor, sample)
        gap = after[1] - after[0]
        movement = max(abs(a - b) for a, b in zip(before, after))
        if (gap <= 0 or movement > RAY_ROUNDOFF_MM or
                abs(gap - (before[1] - before[0])) > RAY_ROUNDOFF_MM or
                sensor.states(origin, math.fsum(after) / 2) != ["outside", "outside"]):
            raise ValueError(f"The reconstructed boundaries do not preserve the referenced clearance at {origin}.")
        gaps.append(gap)
        drift.append(movement)
    proof = _verify_junction(sensor, row, source, approach_cut=approach_cut) if source.junction_offsets else {}
    return {**source.measurements, "afterMinMm": min(gaps), "afterMaxMm": max(gaps),
            "maxCrossingDriftMm": max(drift), "confirmedTrimPaddingEvents": sensor.confirmed_padding_events, **proof}
