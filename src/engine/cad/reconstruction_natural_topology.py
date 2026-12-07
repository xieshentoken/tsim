"""Split a bounded native face neighborhood and replace one proved shell footprint."""

from collections import defaultdict
from dataclasses import dataclass
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepTools import BRepTools_WireExplorer
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SHELL, TopAbs_VERTEX, TopAbs_WIRE
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Face, TopoDS_Shell, TopoDS_Solid, TopoDS_Wire

from assembly_repair import valid
from assembly_step import subshapes
from cad_validity import indexed
from reconstruction_curves import deviation


@dataclass(frozen=True)
class ShellPartition:
    face_domains: tuple
    rim_segments: dict


def _first(edge):
    return TopExp.FirstVertex_s(edge, True)


def _last(edge):
    return TopExp.LastVertex_s(edge, True)


def _reverse(edges):
    return [TopoDS.Edge(edge.Reversed()) for edge in reversed(edges)]


def _check_chain(edges, *, closed):
    if not edges or any(not _last(a).IsSame(_first(b)) for a, b in zip(edges, edges[1:])):
        raise ValueError("A natural-interface contour has disconnected native anchors.")
    if closed and not _last(edges[-1]).IsSame(_first(edges[0])):
        raise ValueError("A natural-interface shell perimeter is open.")


def attach_exact_trim(builder, edge, face, trim, limits, tolerance):
    """Attach an independently proven trim without adjusting the entity limit."""
    native_limit = BRep_Tool.Tolerance_s(edge)
    if trim is None or not math.isfinite(native_limit) or native_limit > tolerance:
        raise ValueError("A natural-interface edge has no trim within its source limit.")
    curve = BRep_Tool.Curve_s(edge, *limits)
    error = deviation(GeomAdaptor_Curve(curve, *limits), Geom2dAdaptor_Curve(trim, *limits),
                      BRepAdaptor_Surface(face, False))
    if error is None or not math.isfinite(error) or error > native_limit:
        raise ValueError(f"A natural-interface trim residual {error} exceeds {tolerance} mm.")
    builder.UpdateEdge(edge, trim, face, 0.)
    builder.Range(edge, face, *limits)
    builder.SameRange(edge, True)
    builder.SameParameter(edge, True)
    return error


def make_trimmed_face(template, perimeter):
    """Keep a native support and tolerance, using an already oriented closed wire."""
    _check_chain(perimeter, closed=True)
    builder = BRep_Builder()
    location = TopLoc_Location()
    surface = BRep_Tool.Surface_s(template, location)
    face = TopoDS_Face()
    builder.MakeFace(face, surface, location, BRep_Tool.Tolerance_s(template))
    wire = TopoDS_Wire()
    builder.MakeWire(wire)
    for edge in perimeter:
        builder.Add(wire, edge)
    wire.Closed(True)
    builder.Add(face, wire)
    face.Orientation(template.Orientation())
    return face


def _endpoint_marks(paths, faces, edges, anchor_limit):
    marks = defaultdict(dict)
    for index, contour in paths.items():
        _check_chain(contour, closed=False)
        face = faces[index]
        for vertex in (_first(contour[0]), _last(contour[-1])):
            if any(vertex.IsSame(v) for v in subshapes(face, TopAbs_VERTEX)):
                continue
            hits = []
            for edge in subshapes(face, TopAbs_EDGE):
                distance = BRepExtrema_DistShapeShape(vertex, edge, anchor_limit / 1000)
                if not distance.IsDone():
                    raise ValueError("The native contour-to-source trim distance is unresolved.")
                if distance.Value() < anchor_limit:
                    hits.append(edges.FindIndex(edge))
            if len(hits) != 1:
                raise ValueError(f"A contour anchor on face {index} has no unique physical trim.")
            mark = BRep_Tool.Pnt_s(vertex).Coord()
            prior = marks[hits[0]].setdefault(mark, vertex)
            if not prior.IsSame(vertex):
                raise ValueError("Two contour pieces did not reuse their shared native anchor.")
    return marks


def _split_edge(source, marks, adjacent, anchor_limit):
    original = TopoDS.Edge(source.Oriented(TopAbs_FORWARD))
    adaptor = BRepAdaptor_Curve(original)
    lower, upper = adaptor.FirstParameter(), adaptor.LastParameter()
    curve = BRep_Tool.Curve_s(original, lower, upper)
    limit = BRep_Tool.Tolerance_s(original)
    stations = []
    for vertex in marks:
        projection = GeomAPI_ProjectPointOnCurve(BRep_Tool.Pnt_s(vertex), curve, lower, upper)
        if not projection.NbPoints() or projection.LowerDistance() >= anchor_limit:
            raise ValueError("The source trim split lacks a measured native anchor.")
        parameter = projection.LowerDistanceParameter()
        if not lower < parameter < upper:
            raise ValueError("A new source trim split would replace an existing endpoint.")
        stations.append((parameter, vertex))
    stations.sort(key=lambda item: item[0])
    order = [(lower, _first(original)), *stations, (upper, _last(original))]
    builder, pieces = BRep_Builder(), []
    for (a, first), (b, last) in zip(order, order[1:]):
        if a >= b:
            raise ValueError("Two natural-interface anchors produce the same trim station.")
        replacement = BRepBuilderAPI_MakeEdge(curve, first, last, a, b).Edge()
        builder.UpdateEdge(replacement, limit)
        for face in adjacent:
            trim = BRep_Tool.CurveOnSurface_s(original, face, lower, upper)
            attach_exact_trim(builder, replacement, face, trim, (a, b), limit)
            surface = BRepAdaptor_Surface(face, False)
            for t, vertex in ((a, first), (b, last)):
                p = surface.Value(*trim.Value(t).Coord())
                if p.Distance(BRep_Tool.Pnt_s(vertex)) > BRep_Tool.Tolerance_s(vertex):
                    raise ValueError("A source rim split would enlarge its endpoint tolerance.")
        pieces.append(replacement)
    return tuple(pieces)


def _outer_edges(face, rim, edge_ids):
    oriented = TopoDS.Face(face.Oriented(TopAbs_FORWARD))
    wires = subshapes(oriented, TopAbs_WIRE)
    if len(wires) != 1:
        raise ValueError("The proved natural-interface partition requires a single trim wire per face.")
    walk = BRepTools_WireExplorer(TopoDS.Wire(wires[0]), oriented)
    result = []
    while walk.More():
        edge = walk.Current()
        pieces = rim.get(edge_ids.FindIndex(edge))
        if pieces is None:
            result.append(edge)
        else:
            result.extend(pieces if edge.Orientation() == TopAbs_FORWARD else _reverse(pieces))
        walk.Next()
    _check_chain(result, closed=True)
    return result


def _travel(ring, start, stop):
    return ring[start:stop] if start < stop else ring[start:] + ring[:stop]


def partition_shell(solid, paths, allowed_faces, anchor_limit):
    """Partition a one-shell solid where each supplied curve ends at an original rim."""
    if len(subshapes(solid, TopAbs_SHELL)) != 1 or not paths or anchor_limit <= 0:
        raise ValueError("The natural-interface partition requires a closed one-shell solid and exact paths.")
    faces = {i: TopoDS.Face(f) for i, f in enumerate(subshapes(solid, TopAbs_FACE), 1)}
    edges = indexed(solid, TopAbs_EDGE)
    if not set(paths) <= set(faces):
        raise ValueError("A natural-interface path names an unknown native support face.")
    marks = _endpoint_marks(paths, faces, edges, anchor_limit)
    incidence = defaultdict(list)
    for index, face in faces.items():
        for e in subshapes(face, TopAbs_EDGE):
            eid = edges.FindIndex(e)
            if eid in marks:
                incidence[eid].append(index)
    changed = set(paths) | {face for incident in incidence.values() for face in incident}
    if not changed <= set(allowed_faces) or any(len(incidence[i]) != 2 for i in marks):
        raise ValueError("The contour partition leaves its approved two-sided native neighborhood.")
    rim = {i: _split_edge(edges.FindKey(i), anchors.values(), [faces[f] for f in incidence[i]], anchor_limit)
           for i, anchors in marks.items()}
    domains = []
    for index, source in faces.items():
        if index not in changed:
            domains.append((index, 0, source))
            continue
        ring = _outer_edges(source, rim, edges)
        if index not in paths:
            domains.append((index, 0, make_trimmed_face(source, ring)))
            continue
        path = list(paths[index])
        first, last = _first(path[0]), _last(path[-1])
        start, = [i for i, edge in enumerate(ring) if _first(edge).IsSame(first)]
        stop, = [i for i, edge in enumerate(ring) if _first(edge).IsSame(last)]
        if start == stop:
            raise ValueError("The contour cannot partition a face at a single regular trim anchor.")
        wings = [_travel(ring, start, stop) + _reverse(path), _travel(ring, stop, start) + path]
        for i, perimeter in enumerate(wings, 1):
            face = make_trimmed_face(source, perimeter)
            if not all(valid(face)):
                raise ValueError(f"The exact contour does not partition original native face {index}.")
            domains.append((index, i, face))
    return ShellPartition(tuple(domains), rim)


def _components(count, edge_faces):
    neighbors = defaultdict(set)
    for attached in edge_faces.values():
        for face in attached:
            neighbors[face].update(attached - {face})
    components, pending = [], set(range(count))
    while pending:
        component, active = set(), [min(pending)]
        while active:
            face = active.pop()
            if face in pending:
                pending.remove(face)
                component.add(face)
                active.extend(neighbors[face] & pending)
        components.append(component)
    return components


def footprint_components(solid, partition, perimeter):
    """Discover the native shell components delimited by the exact physical perimeter."""
    edges = indexed(solid, TopAbs_EDGE)
    border = {edges.Add(e) for e in perimeter}
    incident = defaultdict(set)
    faces = partition.face_domains
    for i, (_, _, face) in enumerate(faces):
        for edge in subshapes(face, TopAbs_EDGE):
            eid = edges.Add(edge)
            if eid not in border:
                incident[eid].add(i)
    return _components(len(faces), incident), edges


def replace_partition(solid, partition, perimeter, removed_domains, patches):
    """Verify one bounded shell footprint, then orient and attach its replacement supports."""
    faces = partition.face_domains
    requested = set(removed_domains)
    components, edges = footprint_components(solid, partition, perimeter)
    footprints = [ids for ids in components if {(faces[i][0], faces[i][1]) for i in ids} == requested]
    if len(components) != 2 or len(footprints) != 1:
        raise ValueError("The measured signed footprint does not delimit one closed shell component.")
    removed = footprints[0]
    retained = [face for i, (_, _, face) in enumerate(faces) if i not in removed]

    def incidence(items):
        result = defaultdict(list)
        for face in items:
            for edge in subshapes(face, TopAbs_EDGE):
                result[edges.Add(edge)].append(edge.Orientation())
        return result

    old_uses = incidence(retained)
    for patch in patches:
        alignment = {orientations[0] != old_uses[index][0]
                     for index, orientations in incidence([patch]).items()
                     if len(orientations) == 1 and len(old_uses[index]) == 1}
        if len(alignment) != 1:
            raise ValueError("A replacement support has no consistent orientation on the shell perimeter.")
        retained.append(patch if True in alignment else TopoDS.Face(patch.Reversed()))
    for index, orientations in incidence(retained).items():
        if BRep_Tool.Degenerated_s(TopoDS.Edge(edges.FindKey(index))):
            continue
        if len(orientations) != 2 or orientations[0] == orientations[1]:
            raise ValueError("The natural-interface replacement has an open or misoriented coedge.")
    builder, shell = BRep_Builder(), TopoDS_Shell()
    builder.MakeShell(shell)
    for face in retained:
        builder.Add(shell, face)
    shell.Closed(True)
    output = TopoDS_Solid()
    builder.MakeSolid(output)
    builder.Add(output, shell)
    if not all(valid(output)):
        raise ValueError("The complete locally edited solid failed ordinary or exact native validation.")
    return output
