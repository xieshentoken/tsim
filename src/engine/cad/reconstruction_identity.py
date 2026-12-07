"""Reconcile application body indices with independent STEP and OCP topology."""

from collections import defaultdict
from dataclasses import dataclass
from itertools import product
import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.Geom import Geom_BSplineCurve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.gp import gp_Pnt, gp_Vec
from OCP.Precision import Precision
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double, Array1_gp_Pnt, Array1_int

from assembly_step import bounds, same_faces, same_metrics, subshapes
from cad_validity import indexed
from reconstruction_curves import deviation


# Coordinate comparisons absorb decimal serialization and unit arithmetic.
# These thresholds are never supplied to a geometry operation.
VERTEX_ROUNDOFF_MM = 1e-8
TOLERANCE_ROUNDOFF_MM = 1e-12
_NEIGHBOUR_CELLS = tuple(product((-1, 0, 1), repeat=3))


@dataclass
class WorldTopology:
    count: tuple
    vertices: tuple
    nonzero_edges: int


def identity(shape):
    faces, edges, vertices = [subshapes(shape, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    return WorldTopology((len(faces), len(edges), len(vertices)),
                         tuple(sorted(BRep_Tool.Pnt_s(TopoDS.Vertex(vertex)).Coord() for vertex in vertices)),
                         sum(not BRep_Tool.Degenerated_s(TopoDS.Edge(edge)) for edge in edges))


def _vectors_equal(a, b):
    return all(abs(x - y) <= VERTEX_ROUNDOFF_MM for x, y in zip(a, b))


def same_vertices(first, second):
    if len(first) != len(second):
        return False
    if all(_vectors_equal(a, b) for a, b in zip(first, second)):
        return True
    cells = defaultdict(list)

    def cell(p):
        return tuple(math.floor(x / VERTEX_ROUNDOFF_MM) for x in p)

    for point in second:
        cells[cell(point)].append(point)
    for point in first:
        a, b, c = cell(point)
        matches = [(slot, n) for x, y, z in _NEIGHBOUR_CELLS if (slot := cells.get((a + x, b + y, c + z)))
                   for n, other in enumerate(slot) if _vectors_equal(point, other)]
        if len(matches) != 1:
            return False
        slot, pos = matches[0]
        slot.pop(pos)
    return True


def same_topology(first, second):
    return first.count == second.count and same_vertices(first.vertices, second.vertices)


def landmark_count(first, second):
    """Count unique common world positions only if they span all dimensions."""
    points = []
    for a in first.vertices:
        matches = [b for b in second.vertices if _vectors_equal(a, b)]
        if len(matches) == 1 and not any(_vectors_equal(a, p) for p in points):
            points.append(a)
    if len(points) < 4:
        return 0
    origin = gp_Pnt(*points[0])
    vectors = [gp_Vec(origin, gp_Pnt(*p)) for p in points[1:]]
    longest = max(vectors, key=lambda v: v.Magnitude()).Normalized()
    normal = max((longest.Crossed(v) for v in vectors), key=lambda v: v.Magnitude())
    if normal.Magnitude() <= VERTEX_ROUNDOFF_MM:
        return 0
    unit = normal.Normalized()
    return len(points) if max(abs(v.Dot(unit)) for v in vectors) > VERTEX_ROUNDOFF_MM else 0


def gui_inventory(gmsh, load, path):
    gmsh.model.add("reconstruction-identity")
    try:
        tags, names = load(path)
        rows = []
        for tag in tags:
            faces = set(gmsh.model.getBoundary([(3, tag)], oriented=False, combined=False))
            edges = {entry for face in faces for entry in gmsh.model.getBoundary([face], oriented=False, combined=False)}
            vertices = {entry for edge in edges for entry in gmsh.model.getBoundary([edge], oriented=False, combined=False)}
            coords = tuple(sorted(tuple(float(a) * 1e3 for a in gmsh.model.getValue(*v, [])) for v in vertices))
            if not faces or not edges or not coords or not all(math.isfinite(a) for p in coords for a in p):
                raise ValueError("Application import did not expose finite solid topology.")
            volume = gmsh.model.occ.getMass(3, tag) * 1e9
            if not math.isfinite(volume) or volume <= 0:
                raise ValueError("Application import returned a non-positive or non-finite material volume.")
            lengths = [gmsh.model.occ.getMass(*edge) for edge in edges]
            if any(not math.isfinite(value) or value < 0 for value in lengths):
                raise ValueError("Application import returned an invalid CAD edge length.")
            rows.append(WorldTopology((len(faces), len(edges), len(vertices)), coords, sum(value > 0 for value in lengths)))
        return names, rows
    finally:
        gmsh.model.remove()


def reconcile_products(products, instance_rows, application_rows, names, selected):
    if len(products) != len(instance_rows) or len(products) != len(application_rows) or len(set(names)) != len(names):
        raise ValueError("STEP, native and application import inventories disagree.")
    grouped = defaultdict(list)
    by_face_count = defaultdict(list)
    by_name = {}
    product_names = {p.name for p in products}
    for position, instance in enumerate(instance_rows):
        if len(instance.path) != 1 or not instance.location.IsIdentity():
            raise ValueError("Boundary replacement requires independently placed, direct STEP solid products.")
        name = instance.path[0].split(": ", 1)[-1]
        if name in by_name or name not in product_names:
            raise ValueError("Native occurrence does not uniquely identify a STEP product definition.")
        by_name[name] = instance
        item = identity(instance.shape)
        grouped[(item.count[0], item.count[2])].append((position, name, item))
        by_face_count[item.count[0]].append((position, name, item))
    names_to_product = {p.name: p for p in products}
    matched = set()
    result = []
    for index, (name, expected) in enumerate(zip(names, application_rows)):
        # Cross-kernel STEP translation may represent seam edges separately.
        # An edited occurrence needs full topology agreement. An untouched
        # occurrence can be bound by its unique complete world vertex set and
        # face count because its STEP dependency bytes are preserved and both
        # kernels must independently agree with their own source on readback.
        key = expected.count[0], expected.count[2]
        matches = [(position, label, observed.count, len(observed.vertices)) for position, label, observed in grouped[key]
                   if (index not in selected or expected.count == observed.count) and
                   same_vertices(expected.vertices, observed.vertices)]
        if not matches and index not in selected:
            # A protected body can have its near-coincident vertices merged by
            # the metre importer. Choose a unique spatial match without any
            # distance relaxation, and require its independent product name.
            candidates = [(position, label, observed.count, landmark_count(expected, observed))
                          for position, label, observed in by_face_count[expected.count[0]]]
            most = max((item[3] for item in candidates), default=0)
            matches = [row for row in candidates if most and row[3] == most]
        if len(matches) != 1 or matches[0][0] in matched:
            raise ValueError(f"Native world topology is ambiguous or differs for application body {index} ({name}).")
        position, label, observed_count, landmarks = matches[0]
        matched.add(position)
        if label != name and (name != f"body{index + 1}" or landmarks != expected.count[2] or landmarks != observed_count[2]):
            raise ValueError(f"Independent topology disagrees with the STEP product for application body {index}.")
        result.append((names_to_product[label], instance_rows[position], observed_count, landmarks))
    return result


def require_reconstruction_evidence(job, source, indices, names, rows, records, *, conic_scope=False, exterior_scope=False):
    def report(key, ref):
        value = job[key]
        if value.get("evidenceId") != job[ref] or value.get("source") != source:
            raise ValueError("Reconstruction evidence does not identify the current frozen STEP.")
        return value

    validity = report("cadValidityEvidence", "cadValidityEvidenceId")
    probe = report("geometryProbeEvidence", "geometryProbeEvidenceId")
    if (validity["reference"] != "xde-occurrence-face-edge-1-based" or validity["assemblyBodyCount"] != len(rows) or
            probe["totals"]["bodies"] != len(rows)):
        raise ValueError("The approved CAD validity or probe report has a different assembly inventory.")
    diagnoses = {body["bodyIndex"]: body for body in validity["bodies"]}
    probes = {body["index"]: body for body in probe["bodies"]}
    for index in indices:
        verdict, measured = diagnoses.get(index), probes.get(index)
        _, instance, _, _ = records[index]
        applicable = verdict is not None and (
            verdict["policy"]["status"] == "requires_reconstruction" or (
                conic_scope and verdict["policy"]["status"] == "review_required"
                and verdict.get("coverage", {}).get("complete") is True) or (
                exterior_scope and verdict["policy"]["status"] in ("review_required", "pcurve_reprojection_possible")))
        if verdict is None or measured is None or (
                verdict["name"] != names[index] or measured["cadName"] != names[index] or
                list(instance.path) != verdict["instancePath"] or verdict["exact"] is not False or
                not applicable or
                rows[index].count[:2] != (verdict["faceCount"], verdict["edgeCount"]) or
                rows[index].count[0] != measured["faceCount"]):
            raise ValueError(f"The source-bound validity and probe reports do not establish reconstruction for body {index}.")


def _edge_signature(item):
    edge = TopoDS.Edge(item)
    if BRep_Tool.Degenerated_s(edge):
        return "degenerate", bounds(edge)
    curve = BRepAdaptor_Curve(edge)
    first, last = curve.FirstParameter(), curve.LastParameter()
    points = [curve.Value(first + t * (last - first)).Coord() for t in (0., .25, .5, .75, 1.)]
    return curve.GetType(), min(tuple(points), tuple(reversed(points)))


def _face_signature(item):
    return BRepAdaptor_Surface(TopoDS.Face(item), False).GetType(), bounds(item)


def _require_tolerances(expected, actual, stage, cast, kind, signature, same):
    first, second = [[cast(x) for x in subshapes(shape, kind)] for shape in (expected, actual)]
    if kind == TopAbs_EDGE:
        first, second = [[edge for edge in shapes if not BRep_Tool.Degenerated_s(edge)] for shapes in (first, second)]
    if len(first) != len(second):
        raise ValueError(f"{stage} changed a selected boundary topology count.")
    observations = [signature(x) for x in second]
    pairs = []
    indexed = [signature(x) for x in first]
    if all(same(a, b) for a, b in zip(indexed, observations)):
        pairs = list(zip(first, second))
    else:
        unused = set(range(len(observations)))
        for entry, key in zip(first, indexed):
            matches = [i for i in unused if same(key, observations[i])]
            if len(matches) != 1:
                raise ValueError(f"{stage} did not preserve a unique native boundary correspondence.")
            match = matches[0]
            unused.remove(match)
            pairs.append((entry, second[match]))
    for before, after in pairs:
        if BRep_Tool.Tolerance_s(after) > BRep_Tool.Tolerance_s(before) + TOLERANCE_ROUNDOFF_MM:
            raise ValueError(f"{stage} increased an individually matched native tolerance.")
    return len(pairs)


def _collapsed_edges(shape, *, incidence=False):
    by_face = {}
    edge_map = indexed(shape, TopAbs_EDGE)
    for face in subshapes(shape, TopAbs_FACE):
        for edge in subshapes(face, TopAbs_EDGE):
            item = TopoDS.Edge(edge)
            if BRep_Tool.Degenerated_s(item):
                by_face.setdefault(edge_map.FindIndex(edge), []).append(TopoDS.Face(face))
    edges = []
    for index, raw in enumerate(subshapes(shape, TopAbs_EDGE), 1):
        edge = TopoDS.Edge(raw)
        if not BRep_Tool.Degenerated_s(edge):
            continue
        a, b = TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)
        if a.IsNull() or not a.IsSame(b) or BRep_Tool.Curve_s(edge, 0., 0.) is not None or not by_face.get(index):
            raise ValueError("A degenerate STEP edge is not a native point boundary.")
        point = BRep_Tool.Pnt_s(a)
        residual = 0.
        for face in by_face[index]:
            pcurve = BRepAdaptor_Curve2d(edge, face)
            begin, end = pcurve.FirstParameter(), pcurve.LastParameter()
            if not math.isfinite(begin) or not math.isfinite(end) or begin >= end:
                raise ValueError("A collapsed STEP edge has no resolved trim interval.")
            poles, knots, multiplicities = Array1_gp_Pnt(1, 2), Array1_double(1, 2), Array1_int(1, 2)
            for i, parameter in enumerate((begin, end), 1):
                poles.SetValue(i, point)
                knots.SetValue(i, parameter)
                multiplicities.SetValue(i, 2)
            constant = Geom_BSplineCurve(poles, knots, multiplicities, 1)
            residual = max(residual, deviation(GeomAdaptor_Curve(constant, begin, end), pcurve,
                                               BRepAdaptor_Surface(face, False)))
        if not math.isfinite(residual):
            raise ValueError("The native point-edge projection could not be measured.")
        record = (point.Coord(), BRep_Tool.Tolerance_s(edge), len(by_face[index]), residual)
        if incidence:
            record += (tuple(_point_face_signature(face) for face in by_face[index]),)
        edges.append(record)
    return edges


def _point_face_signature(face):
    support, world_bounds = _face_signature(face)
    anchors = tuple(sorted(BRep_Tool.Pnt_s(TopoDS.Vertex(vertex)).Coord()
                           for vertex in subshapes(face, TopAbs_VERTEX)))
    traces = tuple(_edge_signature(edge) for edge in subshapes(face, TopAbs_EDGE)
                   if not BRep_Tool.Degenerated_s(TopoDS.Edge(edge)))
    return support, world_bounds, anchors, traces


def _same_point_traces(before, after):
    if len(before) != len(after):
        return False
    remaining = list(after)
    for kind, samples in before:
        candidates = [i for i, (other, observed) in enumerate(remaining) if kind == other and (
            all(_vectors_equal(a, b) for a, b in zip(samples, observed))
            or all(_vectors_equal(a, b) for a, b in zip(samples, reversed(observed))))]
        if len(candidates) != 1:
            return False
        remaining.pop(candidates[0])
    return True


def _same_point_incidence(before, after):
    if len(before) != len(after):
        return False
    available = list(after)
    for support, bounds_mm, anchors, traces in before:
        candidates = [i for i, (kind, candidate_bounds, candidate_anchors, observed) in enumerate(available)
                      if (support == kind and _vectors_equal(bounds_mm, candidate_bounds)
                          and same_vertices(anchors, candidate_anchors) and _same_point_traces(traces, observed))]
        if len(candidates) != 1:
            return False
        available.pop(candidates[0])
    return True


def verify_point_edge_exchange(expected, actual, baseline=None):
    """Verify matching point-edge occurrences in independently matched physical faces."""
    baseline = identity(expected) if baseline is None else baseline
    before, remaining = [_collapsed_edges(s, incidence=True) for s in (expected, actual)]
    for point, tolerance, face_count, residual, source_faces in before:
        choices = [i for i, (p, limit, faces, deviation_mm, candidate_faces) in enumerate(remaining)
                   if (_vectors_equal(p, point) and limit <= tolerance + TOLERANCE_ROUNDOFF_MM
                       and faces == face_count and deviation_mm <= residual + VERTEX_ROUNDOFF_MM
                       and _same_point_incidence(source_faces, candidate_faces))]
        if len(choices) != 1:
            raise ValueError("A source point edge did not retain its original physical face occurrence and tolerance.")
        remaining.pop(choices[0])
    if len(remaining) > 8 or any(
            tolerance > Precision.Confusion_s() + TOLERANCE_ROUNDOFF_MM or residual > tolerance or face_count != 1 or
            sum(_vectors_equal(point, value) for value in baseline.vertices) != 1
            for point, tolerance, face_count, residual, _ in remaining):
        raise ValueError("STEP exchange changed degenerate topology outside the supported point-edge normalization.")
    return len(before), [{"pointMm": point, "nativeToleranceMm": tolerance, "maxProjectedDeviationMm": residual}
                         for point, tolerance, _, residual, _ in remaining]


def verify_selected_exchange(expected, actual, expected_metrics, actual_metrics, name):
    stage = f"STEP readback for {name}"
    source, revision = identity(expected), identity(actual)
    if (source.count[0] != revision.count[0] or source.nonzero_edges != revision.nonzero_edges or
            not same_vertices(source.vertices, revision.vertices) or
            not same_metrics(expected_metrics, actual_metrics) or not same_faces(expected, actual)):
        raise ValueError(f"{stage} changed physical geometry or topology.")

    def edges(a, b):
        if a[0] != b[0]:
            return False
        if a[0] == "degenerate":
            return _vectors_equal(a[1], b[1])
        return (all(_vectors_equal(p, q) for p, q in zip(a[1], b[1])) or
                all(_vectors_equal(p, q) for p, q in zip(a[1], reversed(b[1]))))

    matched = sum(_require_tolerances(expected, actual, stage, cast, kind, signature, same)
                  for cast, kind, signature, same in (
                      (TopoDS.Vertex, TopAbs_VERTEX, BRep_Tool.Pnt_s, lambda a, b: a.Distance(b) <= VERTEX_ROUNDOFF_MM),
                      (TopoDS.Edge, TopAbs_EDGE, _edge_signature, edges),
                      (TopoDS.Face, TopAbs_FACE, _face_signature,
                       lambda a, b: a[0] == b[0] and _vectors_equal(a[1], b[1]))))
    if source.count[1] != source.nonzero_edges or revision.count[1] != revision.nonzero_edges:
        point_edges, normalized = verify_point_edge_exchange(expected, actual, source)
        return matched + point_edges, normalized
    return matched, []
