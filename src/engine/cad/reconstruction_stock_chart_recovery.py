"""Restore unique STEP anchor and coedge correspondence by preserving a better conditioned chart."""

from collections import defaultdict
from dataclasses import dataclass
import math

from OCP.BRep import BRep_Tool
from OCP.Geom import Geom_BSplineSurface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS

from assembly_step import subshapes
from cad_validity import indexed
from reconstruction_curves import NATIVE_ERRORS, edge_range
from reconstruction_exchange_chart import balance_bspline_chart
from reconstruction_stock_batch import certify_regenerated_edges
from reconstruction_stock_inspection import same_point, vertex_correspondence


@dataclass(frozen=True)
class ChartWitness:
    face_index: int
    edge_indices: tuple[int, ...]
    missing_anchor_indices: tuple[int, ...]


def _edge_vertices(edge, vertices):
    return tuple(sorted(vertices.FindIndex(v) for v in
                        (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))))


def _anchor_positions(shape):
    return [BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord() for v in subshapes(shape, TopAbs_VERTEX)]


def _boundary_graph(shape, vertex_to_native):
    vertices, edges = [indexed(shape, kind) for kind in (TopAbs_VERTEX, TopAbs_EDGE)]
    graph = defaultdict(list)
    for face_index, face in enumerate(subshapes(shape, TopAbs_FACE), 1):
        boundary = subshapes(face, TopAbs_EDGE)
        site = tuple(sorted(vertex_to_native.get(vertices.FindIndex(v), 0)
                            for v in subshapes(face, TopAbs_VERTEX)))
        for raw in boundary:
            edge = TopoDS.Edge(raw.Oriented(TopAbs_FORWARD))
            if BRep_Tool.Degenerated_s(edge):
                continue
            pair = tuple(sorted(vertex_to_native.get(i, 0) for i in _edge_vertices(edge, vertices)))
            if len(set(pair)) == 2 and 0 not in pair:
                graph[pair].append((edges.FindIndex(edge), face_index, site))
    return graph


def chart_witnesses(native, received, protected):
    """Identify only finite two-sided native boundaries the independent receiver lost."""
    source, read = _anchor_positions(native), _anchor_positions(received)
    faces, edges = [indexed(native, kind) for kind in (TopAbs_FACE, TopAbs_EDGE)]
    identity = {i: i for i in range(1, len(source) + 1)}
    old_graph = _boundary_graph(native, identity)
    try:
        correspondence = vertex_correspondence(subshapes(native, TopAbs_VERTEX), subshapes(received, TopAbs_VERTEX))
    except NATIVE_ERRORS:
        missing = {i: min((math.dist(anchor, point) for point in read), default=math.inf)
                   for i, anchor in enumerate(source, 1)
                   if sum(same_point(anchor, point) for point in read) != 1}
        nearest_neighbors = defaultdict(list)
        for pair, rows in old_graph.items():
            absent = tuple(i for i in pair if i in missing)
            if not absent or len(rows) != 2 or rows[0][0] != rows[1][0]:
                continue
            edge = TopoDS.Edge(edges.FindKey(rows[0][0]).Oriented(TopAbs_FORWARD))
            try:
                adaptor, lo, hi = edge_range(edge)
            except NATIVE_ERRORS:
                continue
            chord = adaptor.Value(lo).Distance(adaptor.Value(hi))
            # A fusion must produce a genuinely nearby receiver anchor. The
            # length of this particular missing source edge bounds that search.
            if chord > 0 and all(missing[i] <= chord for i in absent):
                for i in absent:
                    nearest_neighbors[i].append((chord, pair))
        broken = {}
        for anchor, neighbors in nearest_neighbors.items():
            _, pair = min(neighbors)
            broken.setdefault(pair, set()).add(anchor)
    else:
        new_graph = _boundary_graph(received, correspondence)
        broken = {pair: () for pair, rows in old_graph.items()
                  if len(rows) == 2 and rows[0][0] == rows[1][0]
                  and sorted(x[2] for x in rows) != sorted(x[2] for x in new_graph.get(pair, ()))}
    targets = defaultdict(lambda: (set(), set()))
    for pair, absent in broken.items():
        for edge_index, face_index, _ in old_graph[pair]:
            face = TopoDS.Face(faces.FindKey(face_index))
            if (face_index in protected or
                    not isinstance(BRep_Tool.Surface_s(face), Geom_BSplineSurface)):
                continue
            targets[face_index][0].add(edge_index)
            targets[face_index][1].update(absent)
    return tuple(ChartWitness(i, tuple(sorted(affected)), tuple(sorted(lost)))
                 for i, (affected, lost) in sorted(targets.items(), key=lambda item: (-len(item[1][0]), item[0])))


def recover_exchange_chart(native, before, protected, measure):
    """Try measured chart repairs privately and reestablish exact original geometry correspondence."""
    if before.edge_map is not None or "receiverOnlyFailedFaceIndices" not in before.report:
        return None, before, []
    witnesses = chart_witnesses(native, before.shape, protected)
    events, possible = [], []
    for witness in witnesses:
        event = {"faceIndex": witness.face_index, "missingAnchorIndices": witness.missing_anchor_indices,
                 "affectedEdgeIndices": witness.edge_indices}
        try:
            candidate, proof = balance_bspline_chart(native, witness.face_index)
        except NATIVE_ERRORS as error:
            events.append({**event, "reason": str(error) or type(error).__name__})
            continue
        possible.append((witness, candidate, proof))
    # A collective normalization is meaningful when independent lost charts
    # prevent the receiver from establishing any complete original index map.
    trials = [(candidate, (witness,), (proof,)) for witness, candidate, proof in possible]
    if len(possible) > 1:
        try:
            candidate = native
            proofs = []
            for witness, _, _ in possible:
                candidate, proof = balance_bspline_chart(candidate, witness.face_index)
                proofs.append(proof)
            trials.append((candidate, tuple(w[0] for w in possible), tuple(proofs)))
        except NATIVE_ERRORS as error:
            events.append({"reason": str(error) or type(error).__name__, "scope": "combined"})
    for number, (candidate, scope, proofs) in enumerate(trials, 1):
        record = {"normalizedSupports": proofs,
                  "missingSourceVertexIndices": sorted({i for row in scope for i in row.missing_anchor_indices})}
        try:
            fresh = measure(candidate, f"preserved-stock-chart-{number}")
            if fresh.edge_map is None or not fresh.report["standard"]:
                raise ValueError("Default STEP still lacks a complete original coedge graph.")
            edges = {i for row in scope for i in row.edge_indices}
            local, bad = certify_regenerated_edges(candidate, fresh, {"regeneratedEdgeIndices": sorted(edges)})
            expected_edges, expected_vertices = [indexed(candidate, kind) for kind in (TopAbs_EDGE, TopAbs_VERTEX)]
            local_vertices = {anchor for i in edges
                              for anchor in _edge_vertices(TopoDS.Edge(expected_edges.FindKey(i)), expected_vertices)}
            vertex_growth = [row for row in fresh.report["toleranceIncreases"]
                             if row["kind"] == "vertex" and row["index"] in local_vertices]
            if bad or vertex_growth:
                raise ValueError("The restored local boundary still has a deviation or increased vertex budget.")
            record.update(restored=True, freshOriginalCoedges=local,
                          remainingIndexedReceiverRelations=len(fresh.failures))
            events.append(record)
            return candidate, fresh, events
        except NATIVE_ERRORS as error:
            events.append({**record, "reason": str(error) or type(error).__name__})
    return None, before, events
