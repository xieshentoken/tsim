"""Intersection of a finite segment with the untriangulated section rings."""

from math import hypot

import numpy as np


GEOMETRY_TOL_MM = 1e-7
MAX_MEASURE_POLYGONS = 100_000
MAX_MEASURE_INTERVALS = 20_000


def contains(ring, point):
    """Classify a point in a simple planar ring (outside, boundary, interior)."""
    x, y = point
    interior = False
    ax, ay = ring[-1]
    for bx, by in ring:
        dx, dy = bx - ax, by - ay
        length = hypot(dx, dy)
        if length and abs(dx * (y - ay) - dy * (x - ax)) <= GEOMETRY_TOL_MM * length:
            projection = ((x - ax) * dx + (y - ay) * dy) / length
            if -GEOMETRY_TOL_MM <= projection <= length + GEOMETRY_TOL_MM:
                return 0
        if (ay > y) != (by > y) and x < ax + (bx - ax) * (y - ay) / (by - ay):
            interior = not interior
        ax, ay = bx, by
    return 1 if interior else -1


def trace_ring(ring, start, vector, length):
    """Split the segment at true ring sides, then classify open intervals."""
    tol = GEOMETRY_TOL_MM / length
    normal = np.array([-vector[1], vector[0]]) / length
    projections = (ring - start) @ vector / (length * length)
    heights = (ring - start) @ normal
    intersections = [0.0, 1.0]
    contacts = []
    for index, first in enumerate(heights):
        previous = heights[index - 1]
        if abs(first) <= GEOMETRY_TOL_MM:
            contacts.append(float(projections[index]))
        if first * previous < 0 and min(abs(first), abs(previous)) > GEOMETRY_TOL_MM:
            frac = previous / (previous - first)
            contacts.append(float(projections[index - 1] + frac * (projections[index] - projections[index - 1])))
    intersections.extend(max(0., min(t, 1.)) for t in contacts if -tol <= t <= 1. + tol)
    times = sorted(intersections)
    interior, boundary = [], []
    for lower, upper in zip(times, times[1:]):
        if upper - lower <= tol:
            continue
        state = contains(ring, start + ((upper + lower) / 2) * vector)
        if state == 1:
            interior.append((lower, upper))
        elif state == 0:
            boundary.append((lower, upper))
    endpoint = (contains(ring, start) == 0, contains(ring, start + vector) == 0)
    return interior, boundary, endpoint, any(-tol <= t <= 1. + tol for t in contacts) or any(endpoint)


def merged(spans, tolerance):
    result = []
    for start, end in sorted(spans):
        if result and start <= result[-1][1] + tolerance:
            result[-1] = (result[-1][0], max(result[-1][1], end))
        else:
            result.append((start, end))
    return result


def measure_sections(regions, axis, measure):
    dimensions = [dim for dim in range(3) if dim != axis]
    start = np.array(measure["fromMm"])[dimensions]
    end = np.array(measure["toMm"])[dimensions]
    vector = end - start
    length = hypot(*vector)
    if length <= GEOMETRY_TOL_MM:
        raise ValueError("Choose two different measurement endpoints.")
    low = np.minimum(start, end) - GEOMETRY_TOL_MM
    high = np.maximum(start, end) + GEOMETRY_TOL_MM
    occupied, ambiguous, result = [], [], []
    start_on_boundary = end_on_boundary = False
    point_touches = 0
    for data in regions:
        cells, touches, along = set(), set(), set()
        vertices = data["points"][:, dimensions]
        indices = data["indices"]
        offsets = data["offsets"]
        if len(indices):
            positions = vertices[indices]
            near = np.logical_and(
                np.all(np.maximum.reduceat(positions, offsets[:-1], axis=0) >= low, axis=1),
                np.all(np.minimum.reduceat(positions, offsets[:-1], axis=0) <= high, axis=1),
            )
            candidates = np.nonzero(near)[0]
            if len(candidates) > MAX_MEASURE_POLYGONS:
                raise ValueError("The measurement crosses the local polygon budget. Choose closer endpoints.")
            for index in candidates:
                label = int(data["ids"][index])
                ring = vertices[indices[offsets[index]:offsets[index + 1]]]
                inside, boundary, endpoint, contact = trace_ring(ring, start, vector, length)
                start_on_boundary |= endpoint[0]
                end_on_boundary |= endpoint[1]
                if inside:
                    cells.add(label)
                    occupied.extend(inside)
                if boundary:
                    along.add(label)
                    ambiguous.extend(boundary)
                if contact:
                    touches.add(label)
        point_touches += len(touches - cells - along)
        result.append(dict(region=data["region"], cellIds=sorted(cells)))
    tol = GEOMETRY_TOL_MM / length
    known = merged(occupied + ambiguous, tol)
    ambiguous = merged(ambiguous, tol)
    outside = [(a, b) for a, b in zip([0.] + [end for _, end in known], [start for start, _ in known] + [1.]) if b - a > tol]
    if len(ambiguous) + len(outside) > MAX_MEASURE_INTERVALS:
        raise ValueError("The measurement exceeds the interval budget. Choose closer endpoints.")

    def describe(spans):
        return [{"from": start, "to": end, "lengthMm": (end - start) * length} for start, end in spans]

    return dict(**measure, lengthMm=length, regions=result, startOnBoundary=start_on_boundary,
                endOnBoundary=end_on_boundary, pointOnlyContacts=point_touches,
                ambiguous=describe(ambiguous), outside=describe(outside))
