"""Match and measure the ordinary reader's residuals in staged boundary coordinates."""
from collections import Counter, defaultdict
from dataclasses import dataclass
import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.GeomAbs import GeomAbs_BSplineCurve
from OCP.Precision import Precision
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.collections import IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher

from assembly_step import subshapes
from cad_validity import analyzer, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim, closest_uv, deviation_witness, edge_range, interval_samples
from reconstruction_identity import TOLERANCE_ROUNDOFF_MM, VERTEX_ROUNDOFF_MM, verify_point_edge_exchange

_DECIMAL_NEIGHBOURS = (-1, 0, 1)


@dataclass(frozen=True)
class StandaloneReadback:
    shape: object
    report: dict
    failures: tuple
    edge_map: dict[int, int] | None = None

    @property
    def clear(self):
        return self.report["standard"] and self.report["exact"] and not self.report["transportIssues"]


def same_point(a, b):
    return all(abs(x - y) <= VERTEX_ROUNDOFF_MM for x, y in zip(a, b))


def vertex_correspondence(staged, imported):
    if len(staged) != len(imported):
        raise BoundaryError("Stock STEP changed the selected vertex inventory.")
    points = [[BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord() for v in source] for source in (staged, imported)]
    if not all(math.isfinite(n) for rows in points for point in rows for n in point):
        raise BoundaryError("Stock STEP contains a non-finite anchor.")
    if all(same_point(a, b) for a, b in zip(*points)) and all(len(set(anchors)) == len(anchors) for anchors in points):
        return {i: i for i in range(1, len(staged) + 1)}

    def cell(point):
        return tuple(math.floor(value / VERTEX_ROUNDOFF_MM) for value in point)

    slots = defaultdict(list)
    for i, point in enumerate(points[0], 1):
        slots[cell(point)].append((i, point))
    match, used = {}, set()
    for i, point in enumerate(points[1], 1):
        a, b, c = cell(point)
        candidates = [index for x in _DECIMAL_NEIGHBOURS for y in _DECIMAL_NEIGHBOURS for z in _DECIMAL_NEIGHBOURS
                      for index, anchor in slots.get((a + x, b + y, c + z), ())
                      if index not in used and same_point(anchor, point)]
        if len(candidates) != 1:
            raise BoundaryError("Stock STEP lost the unique world position of an original vertex.")
        match[i] = candidates[0]
        used.add(candidates[0])
    return match


@dataclass(frozen=True)
class EdgeTrace:
    curve: object
    start: float
    end: float
    stations: tuple

    def point(self, fraction):
        return self.curve.Value(self.start + fraction * (self.end - self.start))


def edge_signature(edge, vertices, vertex_map):
    anchor_ids = [vertex_map.get(vertices.FindIndex(v))
                  for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))]
    if None in anchor_ids:
        raise BoundaryError("Stock STEP did not retain the nondegenerate edge anchors.")
    curve, first, last = edge_range(edge)
    stations = set(interval_samples(0., 1., 9))
    if curve.GetType() == GeomAbs_BSplineCurve:
        spline = curve.BSpline()
        active = [first, *(spline.Knot(i) for i in range(1, spline.NbKnots() + 1)
                           if first < spline.Knot(i) < last), last]
        for a, b in zip(active, active[1:]):
            stations.update((a+t*(b-a)-first)/(last-first) for t in (0., .25, .5, .75))
    geometry = BRep_Tool.Curve_s(edge, first, last)
    return tuple(sorted(anchor_ids)), EdgeTrace(geometry, first, last, tuple(sorted(stations)))


def trace_displacement(staged, received):
    """Measure both swept traces at each active spline interval."""
    for reverse in (False, True):
        stations = {*staged.stations, *((1-t if reverse else t) for t in received.stations)}
        distances = [staged.point(t).Distance(received.point(1-t if reverse else t)) for t in stations]
        if max(distances) <= VERTEX_ROUNDOFF_MM:
            return max(distances)
    maximum = 0.0
    for source, target in ((staged, received), (received, staged)):
        for t in source.stations:
            point = source.point(t)
            geometry, start, end = target.curve, target.start, target.end
            projection = GeomAPI_ProjectPointOnCurve(point, geometry, start, end)
            gap = min(point.Distance(geometry.Value(start)), point.Distance(geometry.Value(end)))
            if projection.NbPoints() > 0:
                gap = min(gap, projection.LowerDistance())
            maximum = max(maximum, gap)
    return maximum

def _edge_face_anchors(faces, edges, vertices, mapping):
    edge_ids = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
    for edge in edges:
        edge_ids.Add(edge)
    at_edge = defaultdict(list)
    for raw in faces:
        face = TopoDS.Face(raw)
        anchors = tuple(sorted(mapping[vertices.FindIndex(vertex)]
                               for vertex in subshapes(face, TopAbs_VERTEX)))
        label = (str(BRepAdaptor_Surface(face, False).GetType()), anchors)
        for item in subshapes(face, TopAbs_EDGE):
            edge = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
            if not BRep_Tool.Degenerated_s(edge):
                at_edge[edge_ids.FindIndex(edge)].append(label)
    return {i: tuple(sorted(labels)) for i, labels in at_edge.items()}


def edge_correspondence(expected, imported, expected_vertices, imported_vertices, vertex_map,
                        expected_faces=(), imported_faces=()):
    def by_anchors(edges, vertices, mapping):
        result = defaultdict(list)
        for i, item in enumerate(edges, 1):
            edge = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
            if not BRep_Tool.Degenerated_s(edge):
                key, trace = edge_signature(edge, vertices, mapping)
                result[key].append((i, trace))
        return result

    original = {i: i for i in range(1, expected_vertices.Size() + 1)}
    staged = by_anchors(expected, expected_vertices, original)
    received = by_anchors(imported, imported_vertices, vertex_map)
    if staged.keys() != received.keys() or any(len(pool) != len(received[key]) for key, pool in staged.items()):
        raise BoundaryError("Stock STEP changed nondegenerate edge incidence at original anchors.")
    match, drift, source_neighborhoods, receiver_neighborhoods = {}, [], None, None
    for key, after in received.items():
        before = staged[key]
        used = set()
        for i, trace in after:
            measured = [(j, trace_displacement(line, trace)) for j, line in before]
            candidates = [(j, distance) for j, distance in measured if distance <= VERTEX_ROUNDOFF_MM]
            if not candidates:
                if len(before) == 1:
                    candidates = measured
                elif expected_faces and imported_faces:
                    if source_neighborhoods is None:
                        source_neighborhoods = _edge_face_anchors(expected_faces, expected, expected_vertices, original)
                        receiver_neighborhoods = _edge_face_anchors(imported_faces, imported, imported_vertices, vertex_map)
                    neighborhood = receiver_neighborhoods.get(i)
                    candidates = [(j, d) for j, d in measured
                                  if neighborhood and source_neighborhoods.get(j) == neighborhood]
                if len(candidates) == 1:
                    # A unique neighborhood locates the residual for a private
                    # repair. Its measured physical drift still rejects this receiver.
                    j, distance = candidates[0]
                    drift.append({"edgeIndex": j, "receiverEdgeIndex": i, "sampledExchangeDisplacementMm": distance})
            if len(candidates) != 1 or candidates[0][0] in used:
                raise BoundaryError(f"Stock STEP edge {i} has no unique original world trace among shared anchors.")
            j, _ = candidates[0]
            match[i] = j
            used.add(j)
    return match, drift

def face_correspondence(expected, imported, expected_edges, imported_edges, edge_map):
    # Ignore additional point boundaries here. Their actual lift and original
    # anchors are checked independently, so they cannot qualify a candidate.
    def signature(face, edges, mapping=None):
        indices = [edges.FindIndex(edge) for edge in subshapes(face, TopAbs_EDGE)
                   if not BRep_Tool.Degenerated_s(TopoDS.Edge(edge))]
        return frozenset(indices if mapping is None else [mapping[i] for i in indices])

    signatures = defaultdict(list)
    for i, face in enumerate(expected, 1):
        signatures[signature(face, expected_edges)].append(i)
    match, used = {}, set()
    for i, face in enumerate(imported, 1):
        candidates = [index for index in signatures.get(signature(face, imported_edges, edge_map), ()) if index not in used]
        if len(candidates) != 1:
            raise BoundaryError("Stock STEP lost a uniquely anchored incident face boundary.")
        match[i] = candidates[0]
        used.add(candidates[0])
    if len(used) != len(expected):
        raise BoundaryError("Stock STEP changed the selected face inventory.")
    return match


def closest_gaps(edge, faces, parameters, goal):
    adaptor, first, last = edge_range(edge)
    points = sorted({*interval_samples(first, last, 33), *parameters})
    report = []
    for i, face in faces:
        trim = Trim.from_face(i, edge, face)
        if BRep_Tool.IsClosed_s(edge, face):
            raise BoundaryError("The receiver edge has two native seam branches.")
        maximum = max(trim.adaptor.Value(*closest_uv(trim, adaptor.Value(t), t, goal).Coord())
                      .Distance(adaptor.Value(t)) for t in points)
        if not math.isfinite(maximum):
            raise BoundaryError("The receiver support distance is not finite.")
        report.append({"faceIndex": i, "sampledClosestGapMm": maximum})
    return report


def fit_limit(native, received, past=None):
    # Fit below the actually observed receiver budget, with headroom at the
    # usual floor. Repeated reductions opt into higher precision; the source
    # tolerance still controls geometry correspondence and is never edited.
    result = min(native, received) * .8
    if past is not None and received < past["receiverToleranceMm"] - TOLERANCE_ROUNDOFF_MM:
        result = min(result, max(.8 * Precision.Confusion_s(), past["fitTargetMm"] * .7))
    return result


def summarize_unmatched_receiver(staged, imported, correspondence_error):
    """Keep evidence of a failed transfer without treating receiver indices as source IDs."""
    ordinary, exact = analyzer(imported, False), analyzer(imported, True)
    faces = subshapes(imported, TopAbs_FACE)
    unresolved = [i for i, face in enumerate(faces, 1) if not (ordinary.IsValid(face) and exact.IsValid(face))]
    kinds = (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)
    report = {"standard": ordinary.IsValid(), "exact": exact.IsValid(),
              "beforeCounts": [len(subshapes(staged, kind)) for kind in kinds],
              "afterCounts": [len(subshapes(imported, kind)) for kind in kinds],
              "transportIssues": [str(correspondence_error)], "normalizedPointEdges": [], "toleranceIncreases": [],
              "failedFaceIndices": [], "receiverOnlyFailedFaceIndices": unresolved, "unattributedFaceIndices": [],
              "displacedTraces": [],
              "categories": {"unmatched-receiver-faces": len(unresolved)}, "failedEdgeCount": 0}
    return StandaloneReadback(imported, report, ())


def inspect_stock(staged, imported, protected, prior=(), *, classify_supports=True):
    kinds = (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)
    before = [subshapes(staged, kind) for kind in kinds]
    after = [subshapes(imported, kind) for kind in kinds]
    standard, exact = analyzer(imported, False), analyzer(imported, True)
    report = {"standard": standard.IsValid(), "exact": exact.IsValid(),
              "beforeCounts": list(map(len, before)), "afterCounts": list(map(len, after)),
              "transportIssues": [], "normalizedPointEdges": [], "toleranceIncreases": [],
              "failedFaceIndices": [], "unattributedFaceIndices": [], "categories": {}, "displacedTraces": []}
    try:
        _, report["normalizedPointEdges"] = verify_point_edge_exchange(staged, imported)
    except NATIVE_ERRORS as exc:
        report["transportIssues"].append(str(exc) or type(exc).__name__)
    vm = vertex_correspondence(before[2], after[2])
    em, report["displacedTraces"] = edge_correspondence(
        before[1], after[1], indexed(staged, TopAbs_VERTEX), indexed(imported, TopAbs_VERTEX), vm,
        before[0], after[0],
    )
    if report["displacedTraces"]:
        report["transportIssues"].append("Stock STEP moved an individually matched original edge trace.")
    fm = face_correspondence(before[0], after[0], indexed(staged, TopAbs_EDGE), indexed(imported, TopAbs_EDGE), em)
    for label, mapping, given, received, cast in zip(("face", "edge", "vertex"), (fm, em, vm), before, after,
                                                      (TopoDS.Face, TopoDS.Edge, TopoDS.Vertex)):
        for actual_idx, original_idx in sorted(mapping.items()):
            a = BRep_Tool.Tolerance_s(cast(given[original_idx - 1]))
            b = BRep_Tool.Tolerance_s(cast(received[actual_idx - 1]))
            if b > a + TOLERANCE_ROUNDOFF_MM:
                report["toleranceIncreases"].append({"kind": label, "index": original_idx,
                                                     "stagedToleranceMm": a, "receiverToleranceMm": b})
    if report["toleranceIncreases"]:
        report["transportIssues"].append("Stock STEP increased individually matched native tolerances.")
    incidence = defaultdict(list)
    after_edge_index = indexed(imported, TopAbs_EDGE)
    found = defaultdict(list)
    for j, item in enumerate(after[0], 1):
        face, i = TopoDS.Face(item), fm[j]
        failed = not (standard.IsValid(face) and exact.IsValid(face))
        if failed:
            report["failedFaceIndices"].append(i)
        attributed = False
        for raw in subshapes(face, TopAbs_EDGE):
            edge = TopoDS.Edge(raw.Oriented(TopAbs_FORWARD))
            idx = after_edge_index.FindIndex(edge)
            if idx not in em:
                continue
            incidence[idx].append((i, face))
            if not failed:
                continue
            try:
                adaptor, _, _ = edge_range(edge)
                directions = (edge, TopoDS.Edge(edge.Reversed())) if BRep_Tool.IsClosed_s(edge, face) else (edge,)
                trims = [Trim.from_face(i, direction, face) for direction in directions]
                witnesses = [deviation_witness(adaptor, trim.pcurve, trim.adaptor) for trim in trims]
                measured, t = max(witnesses, key=lambda witness: witness[0])
            except NATIVE_ERRORS:
                measured, t = math.inf, None
            if math.isfinite(measured) and measured > BRep_Tool.Tolerance_s(edge):
                found[idx].append((i, measured, t))
                attributed = True
        if failed and not attributed:
            report["unattributedFaceIndices"].append(i)
    older = {row["edgeIndex"]: row for row in prior}
    failures = []
    for j, witnesses in sorted(found.items(), key=lambda pair: em[pair[0]]):
        i = em[j]
        edge = TopoDS.Edge(after[1][j - 1].Oriented(TopAbs_FORWARD))
        native = BRep_Tool.Tolerance_s(TopoDS.Edge(before[1][i - 1]))
        budget = BRep_Tool.Tolerance_s(edge)
        target = fit_limit(native, budget, older.get(i))
        faces = incidence[j]
        incident = [index for index, _ in faces]
        if protected.intersection(incident):
            category, distances = "protected-boundary", []
        elif len(faces) != 2:
            category, distances = "non-manifold-boundary", []
        elif not classify_supports:
            category, distances = "physical-boundary", []
        else:
            try:
                distances = closest_gaps(edge, faces, (t for _, _, t in witnesses if t is not None), target)
                category = ("trim-projection" if max(row["sampledClosestGapMm"] for row in distances) < target
                            else "common-curve-or-support")
            except NATIVE_ERRORS:
                category, distances = "projection-unresolved", []
        failures.append({"edgeIndex": i, "receiverEdgeIndex": j, "incidentFaceIndices": incident,
                         "failedFaceIndices": [f for f, _, _ in witnesses],
                         "receiverToleranceMm": budget, "stagedToleranceMm": native, "fitTargetMm": target,
                         "maxReceiverResidualMm": max(value for _, value, _ in witnesses),
                         "category": category, "supportMeasurements": distances})
    report["failedFaceIndices"].sort()
    report["unattributedFaceIndices"].sort()
    report["categories"] = dict(Counter(row["category"] for row in failures))
    report["failedEdgeCount"] = len(failures)
    return StandaloneReadback(imported, report, tuple(failures), edge_map=em)
