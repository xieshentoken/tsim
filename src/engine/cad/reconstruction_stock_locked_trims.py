"""Establish physical equivalence before reparameterizing a protected STEP coedge."""

import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer
from OCP.Geom import (
    Geom_BSplineSurface, Geom_ConicalSurface, Geom_CylindricalSurface, Geom_Plane,
    Geom_SphericalSurface, Geom_ToroidalSurface,
)
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_OUT, TopAbs_VERTEX, TopAbs_WIRE
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt2d, gp_Vec2d

from assembly_step import subshapes
from cad_reconstruction import same_support
from cad_validity import indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS
from reconstruction_stock_curve_stations import verify_stock_trim_images
from reconstruction_stock_inspection import face_correspondence, vertex_correspondence


def _close_parameter(a, b):
    return abs(a - b) <= 2e-12 * max(1., abs(a), abs(b))


def _matched_support(native, fresh):
    a, b = (BRepAdaptor_Surface(face, False) for face in (native, fresh))
    if a.GetType() != b.GetType():
        return False
    old, new = (BRep_Tool.Surface_s(face) for face in (native, fresh))
    analytic_attributes = {
        Geom_Plane: (),
        Geom_CylindricalSurface: ("Radius",),
        Geom_ConicalSurface: ("RefRadius", "SemiAngle"),
        Geom_ToroidalSurface: ("MajorRadius", "MinorRadius"),
        Geom_SphericalSurface: ("Radius",),
    }
    if isinstance(old, Geom_BSplineSurface):
        if not isinstance(new, Geom_BSplineSurface):
            return False
        for axis in ("U", "V"):
            for name in (f"Nb{axis}Poles", f"Nb{axis}Knots", f"{axis}Degree", f"Is{axis}Periodic", f"Is{axis}Rational"):
                if getattr(old, name)() != getattr(new, name)():
                    return False
            count = getattr(old, f"Nb{axis}Knots")()
            for i in range(1, count + 1):
                left, right = (getattr(surface, f"{axis}Knot")(i) for surface in (old, new))
                if not _close_parameter(left, right):
                    return False
                if getattr(old, f"{axis}Multiplicity")(i) != getattr(new, f"{axis}Multiplicity")(i):
                    return False
        for i in range(1, old.NbUPoles() + 1):
            for j in range(1, old.NbVPoles() + 1):
                if (old.Pole(i, j).Distance(new.Pole(i, j)) > 1e-9
                        or not _close_parameter(old.Weight(i, j), new.Weight(i, j))):
                    return False
    elif type(old) == type(new) and type(old) in analytic_attributes:
        for attr in analytic_attributes[type(old)]:
            if not _close_parameter(getattr(old, attr)(), getattr(new, attr)()):
                return False
    else:
        return False
    lo_u, hi_u, lo_v, hi_v = BRepTools.UVBounds_s(native)
    if not all(math.isfinite(v) for v in (lo_u, hi_u, lo_v, hi_v)):
        return False
    for s in (.03, .18, .37, .52, .73, .96):
        u = lo_u + (hi_u - lo_u) * s
        for t in (.04, .25, .46, .62, .85, .97):
            v = lo_v + (hi_v - lo_v) * t
            if a.Value(u, v).Distance(b.Value(u, v)) > 1e-9:
                return False
    return True


def _wire_keys(face, edges, vertices, edge_lineage, vertex_lineage, *, collapse=False):
    rings = []
    for wire in subshapes(face, TopAbs_WIRE):
        cursor = BRepTools_WireExplorer(TopoDS.Wire(wire), face)
        ring = []
        while cursor.More():
            edge = cursor.Current()
            if BRep_Tool.Degenerated_s(edge):
                raise BoundaryError("An ambiguous point edge occurs in a protected trim wire.")
            start, end = (vertices.FindIndex(vertex) for vertex in
                          (TopExp.FirstVertex_s(edge, True), TopExp.LastVertex_s(edge, True)))
            i = edges.FindIndex(edge)
            ring.append((edge_lineage[i], vertex_lineage.get(start), vertex_lineage.get(end)))
            cursor.Next()
        if not ring or len(ring) != len(subshapes(wire, TopAbs_EDGE)):
            raise BoundaryError("A protected face does not expose a complete directed trim wire.")
        if collapse:
            breaks = [i for i, edge in enumerate(ring) if edge[0] != ring[i - 1][0]]
            if not breaks:
                raise BoundaryError("An original trim wire has no identifiable parent-edge transition.")
            begin = breaks[0]
            reduced = []
            for edge, start, end in ring[begin:] + ring[:begin]:
                if reduced and edge == reduced[-1][0]:
                    reduced[-1] = (edge, reduced[-1][1], end)
                else:
                    reduced.append((edge, start, end))
            ring = reduced
        if any(start is None or end is None for _, start, end in ring):
            raise BoundaryError("A protected parent trim lost its original directed endpoints.")
        begin = min(range(len(ring)), key=ring.__getitem__)
        rings.append(tuple(ring[begin:] + ring[:begin]))
    return sorted(rings)


def _adjacent_occupancy(source_face, candidate_face, receiver_face, edge):
    lower, upper = BRep_Tool.Range_s(edge, source_face)
    pcurve = BRep_Tool.CurveOnSurface_s(edge, source_face, lower, upper)
    if pcurve is None:
        raise BoundaryError("A protected original wire has no directed coedge image.")
    verified = 0
    for fraction in (.18, .37, .58, .79):
        uv, tangent = gp_Pnt2d(), gp_Vec2d()
        pcurve.D1(lower + (upper - lower) * fraction, uv, tangent)
        if tangent.Magnitude() < 1e-14:
            raise BoundaryError("The original protected trim has an unresolved domain normal.")
        transverse = gp_Vec2d(-tangent.Y(), tangent.X()).Normalized()
        for offset in (1e-7, 1e-6, 1e-8, 1e-5):
            points = [uv.Translated(transverse.Multiplied(offset * sign)) for sign in (-1, 1)]
            expected = [BRepClass_FaceClassifier(source_face, p, 1e-10).State() for p in points]
            if set(expected) != {TopAbs_IN, TopAbs_OUT}:
                continue
            for face in (candidate_face, receiver_face):
                states = [BRepClass_FaceClassifier(face, p, 1e-10).State() for p in points]
                if states != expected:
                    raise BoundaryError("The reconstructed or exchanged trim changed protected face occupancy.")
            verified += len(points)
            break
        else:
            raise BoundaryError("Both sides of an original protected trim could not be resolved.")
    return verified


def verify_protected_representation(source, candidate, snapshot, selected_faces, lineage=None):
    """Verify native and fresh support, directed trim images, and occupied trim sides."""
    if snapshot.edge_map is None:
        raise BoundaryError("Protected representation requires complete independent STEP correspondence.")
    fresh = snapshot.shape
    shapes = (source, candidate, fresh)
    faces = [subshapes(shape, TopAbs_FACE) for shape in shapes]
    edges = [indexed(shape, TopAbs_EDGE) for shape in shapes]
    vertices = [indexed(shape, TopAbs_VERTEX) for shape in shapes]
    identified = face_correspondence(faces[1], faces[2], edges[1], edges[2], snapshot.edge_map)
    face_of = {native: imported for imported, native in identified.items()}
    received_vertices = vertex_correspondence(subshapes(candidate, TopAbs_VERTEX), subshapes(fresh, TopAbs_VERTEX))
    fresh_edge = {native: received for received, native in snapshot.edge_map.items()}
    fresh_vertex = {native: received for received, native in received_vertices.items()}
    source_edges = {i: i for i in range(1, edges[0].Extent() + 1)}
    source_vertices = {i: i for i in range(1, vertices[0].Extent() + 1)}
    staged_faces = (lineage["faceIndexMap"] if lineage else
                    {i: i for i in range(1, len(faces[0]) + 1)})
    staged_vertices = lineage["vertexIndexMap"] if lineage else source_vertices
    old_edges_at_candidate = lineage["edgeIndexMap"] if lineage else source_edges
    partitions = {row["sourceEdgeIndex"]: row["subcurveEdgeIndices"] for row in lineage["partitions"]} if lineage else {}
    staged_edge_lineage = {j: i for i, j in old_edges_at_candidate.items()}
    staged_edge_lineage.update({i: parent for parent, children in partitions.items() for i in children})
    staged_vertex_lineage = {j: i for i, j in staged_vertices.items()}
    fresh_edge_lineage = {j: staged_edge_lineage[i] for j, i in snapshot.edge_map.items()}
    fresh_vertex_lineage = {j: staged_vertex_lineage[i] for j, i in received_vertices.items()
                            if i in staged_vertex_lineage}
    records, rejected = [], {}
    for i in sorted(selected_faces):
        try:
            staged = staged_faces[i]
            j = face_of[staged]
            old, proposed, new = (TopoDS.Face(rows[k - 1]) for rows, k in zip(faces, (i, staged, j)))
            if not same_support(old, proposed) or not _matched_support(proposed, new):
                raise BoundaryError("The protected original surface and fresh STEP support are not equivalent.")
            if (any(face.Orientation() != old.Orientation() for face in (proposed, new))
                    or BRep_Tool.Tolerance_s(old) != BRep_Tool.Tolerance_s(proposed)
                    or BRep_Tool.Tolerance_s(new) > BRep_Tool.Tolerance_s(old) + 1e-12):
                raise BoundaryError("The protected face orientation or nominal tolerance changed.")
            native_wire = _wire_keys(old, edges[0], vertices[0], source_edges, source_vertices)
            staged_wire = _wire_keys(proposed, edges[1], vertices[1], staged_edge_lineage, staged_vertex_lineage,
                                     collapse=bool(partitions))
            fresh_wire = _wire_keys(new, edges[2], vertices[2], fresh_edge_lineage, fresh_vertex_lineage,
                                    collapse=bool(partitions))
            if native_wire != staged_wire or native_wire != fresh_wire:
                raise BoundaryError("The native or fresh directed perimeter differs from the protected original wires.")
            boundaries = [TopoDS.Edge(e.Oriented(TopAbs_FORWARD)) for e in subshapes(old, TopAbs_EDGE)]
            perimeter = {edges[0].FindIndex(edge) for edge in boundaries}
            edge_sets = {i: partitions[i] if i in partitions else [old_edges_at_candidate[i]] for i in perimeter}
            rows = [{"edgeIndex": edge, "incidentFaceIndices": [staged]}
                    for children in edge_sets.values() for edge in children]
            images, changed = verify_stock_trim_images(candidate, snapshot, rows, face_match=identified)
            if changed:
                raise BoundaryError("Fresh STEP moved a non-target trim on a protected affected face.")
            corner_ids = {vertices[0].FindIndex(v) for v in subshapes(old, TopAbs_VERTEX)}
            for parent, children in edge_sets.items():
                old_budget = BRep_Tool.Tolerance_s(TopoDS.Edge(edges[0].FindKey(parent)))
                for edge in children:
                    a = BRep_Tool.Tolerance_s(TopoDS.Edge(edges[1].FindKey(edge)))
                    b = BRep_Tool.Tolerance_s(TopoDS.Edge(edges[2].FindKey(fresh_edge[edge])))
                    if a > old_budget + 1e-12 or b > a + 1e-12:
                        raise BoundaryError("An original or subdivided protected coedge tolerance increased.")
            for anchor in corner_ids:
                k = staged_vertices[anchor]
                original, candidate_vertex, receiver = (TopoDS.Vertex(index.FindKey(key))
                                                        for index, key in zip(vertices, (anchor, k, fresh_vertex[k])))
                a, b, c = (BRep_Tool.Tolerance_s(vertex) for vertex in (original, candidate_vertex, receiver))
                if a != b or c > a + 1e-12:
                    raise BoundaryError("An original protected vertex tolerance increased.")
                x, y, z = (BRep_Tool.Pnt_s(vertex) for vertex in (original, candidate_vertex, receiver))
                if x.Distance(y) != 0. or x.Distance(z) > 1e-9:
                    raise BoundaryError("An original protected vertex no longer occupies its source position.")
            checks = sum(_adjacent_occupancy(old, proposed, new, edge) for edge in boundaries)
            records.append({"faceIndex": i, "receiverFaceIndex": j, "verifiedTrimOccupancyPoints": checks,
                            "individuallyVerifiedVertices": len(corner_ids),
                            "individuallyVerifiedPerimeterEdges": len(perimeter),
                            "individuallyVerifiedPerimeterSegments": len(rows),
                            "sameOriginalSupportAndWires": True,
                            "maxFreshTrimDisplacementMm": max(max(row["liftedTrimDriftMm"]) for row in images)})
        except NATIVE_ERRORS as error:
            rejected[i] = str(error) or type(error).__name__
    return records, rejected
