"""Topology-preserving reconstruction of selected native solid occurrences."""
from collections import defaultdict
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve2d
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepGProp import BRepGProp
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_step import metrics, subshapes
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import (
    BoundaryError, NATIVE_ERRORS, Trim, common_edge, deviation, edge_range, endpoint_deviation, fit_trim,
    interval_samples,
)
from reconstruction_cylinder_sections import fit_existing_cylinder_boundary
from reconstruction_ruled_cylinder import fit_ruled_cylinder_boundary
from reconstruction_plane_boundary import fit_plane_terminal_boundary
from reconstruction_isoparametric import synchronize_edge_supports
from reconstruction_surfaces import reconstruct_support
from reconstruction_spline_terminal import fit_spline_terminal_boundary
from reconstruction_transverse import transverse_boundary
from reconstruction_wire_closure import restore_wire_endpoints
from worker_progress import progress


class ReconstructionError(ValueError):
    def __init__(self, message, evidence):
        super().__init__(message)
        self.geometry_details = {"cadReconstruction": evidence}


def topology_copy(source):
    clone = BRepBuilderAPI_Copy(source, False, False)

    def same_placement(first, second):
        if first.IsEqual(second):
            return True
        # Copy can canonicalize an explicit identity datum chain on a vertex.
        # TopLoc equality compares that representation, not its effective map.
        # No numerical tolerance is allowed for this representational exception.
        a, b = first.Transformation(), second.Transformation()
        return all(math.isfinite(a.Value(i, j)) and a.Value(i, j) == b.Value(i, j)
                   for i in range(1, 4) for j in range(1, 5))

    def correspondence(kind, cast):
        before = [cast(item) for item in subshapes(source, kind)]
        after = [cast(item) for item in subshapes(clone.Shape(), kind)]
        if len(before) != len(after) or any(
                not replacement.IsSame(clone.ModifiedShape(original))
                or replacement.Orientation() != original.Orientation()
                or not same_placement(replacement.Location(), original.Location())
                or BRep_Tool.Tolerance_s(replacement) != BRep_Tool.Tolerance_s(original)
                for original, replacement in zip(before, after)):
            raise BoundaryError("The private reconstruction copy changed native topology or ordering.")
        if kind == TopAbs_VERTEX and any(BRep_Tool.Pnt_s(a).Coord() != BRep_Tool.Pnt_s(b).Coord()
                                        for a, b in zip(before, after)):
            raise BoundaryError("The private reconstruction copy changed a source vertex.")
        return before, after

    faces = correspondence(TopAbs_FACE, TopoDS.Face)
    edges = correspondence(TopAbs_EDGE, TopoDS.Edge)
    vertices = correspondence(TopAbs_VERTEX, TopoDS.Vertex)
    for parents, child_kind in ((faces, TopAbs_EDGE), (edges, TopAbs_VERTEX)):
        before_map, after_map = indexed(source, child_kind), indexed(clone.Shape(), child_kind)
        for old, new in zip(*parents):
            def incidence(parent, mapping):
                result = [(mapping.FindIndex(child), child.Orientation())
                          for child in subshapes(parent, child_kind)]
                if any(index == 0 for index, _ in result):
                    raise BoundaryError("The private reconstruction copy lost a native boundary identity.")
                return result
            if incidence(old, before_map) != incidence(new, after_map):
                raise BoundaryError("The private reconstruction copy changed native boundary incidence.")
    return clone.Shape(), (faces, edges, vertices)


def write_trim(builder, old_edge, edge, trim, face, result, first, last, *, common_curve_changed):
    pcurve = result.curve
    if pcurve is None:
        if not common_curve_changed:
            return
        pcurve = BRep_Tool.CurveOnSurface_s(old_edge, trim.face, first, last)
    if pcurve is None:
        raise BoundaryError("The rebuilt common boundary requires each original incident trim.")
    builder.UpdateEdge(edge, pcurve, face, 0.)
    builder.Range(edge, face, first, last)


def available(edge, trim):
    return not BRep_Tool.IsClosed_s(edge, trim.face) and BRep_Tool.SameParameter_s(edge) and BRep_Tool.SameRange_s(edge)


def same_support(old_face, new_face):
    old_location, new_location = TopLoc_Location(), TopLoc_Location()
    return (BRep_Tool.Surface_s(old_face, old_location) is BRep_Tool.Surface_s(new_face, new_location)
            and old_location.IsEqual(new_location))


def protected_unchanged(indices, faces, new_faces, edges, new_edges, face_edges):
    """Verify protected supports and the parametric image of each incident trim."""
    for i in sorted(indices):
        old_face, new_face = faces[i - 1], new_faces[i - 1]
        if not same_support(old_face, new_face):
            return False
        for j in face_edges[i]:
            old_edge, new_edge = edges[j - 1], new_edges[j - 1]
            directions = (old_edge.Orientation(), old_edge.Reversed().Orientation()) if (
                BRep_Tool.IsClosed_s(old_edge, old_face)) else (TopAbs_FORWARD,)
            for direction in directions:
                a = BRepAdaptor_Curve2d(TopoDS.Edge(old_edge.Oriented(direction)), old_face)
                b = BRepAdaptor_Curve2d(TopoDS.Edge(new_edge.Oriented(direction)), new_face)
                first, last = a.FirstParameter(), a.LastParameter()
                if (first, last) != (b.FirstParameter(), b.LastParameter()) or any(
                        a.Value(t).Distance(b.Value(t)) > 1e-12 for t in interval_samples(first, last, 33)):
                    return False
    return True


def adaptive_signed_volume(shape):
    props = GProp_GProps()
    estimate = BRepGProp.VolumeProperties_s(shape, props, 1e-7, True, False)
    return {"volumeMm3": props.Mass(), "relativeErrorEstimate": estimate}


def verified_relation_deviation(edge, face):
    try:
        adaptor, _, _ = edge_range(edge)
        trim = Trim.from_face(0, edge, face)
        return deviation(adaptor, trim.pcurve, trim.adaptor) if available(edge, trim) else math.inf
    except NATIVE_ERRORS:
        return math.inf


def synchronize_exchange_boundaries(candidate, fit_targets, protected, incidence):
    supports, failures = [], {}
    for edge_index, target in sorted(fit_targets.items()):
        face_indices = incidence[edge_index]
        if len(face_indices) != 2 or protected.intersection(face_indices):
            continue
        native_faces = subshapes(candidate, TopAbs_FACE)
        edges = subshapes(candidate, TopAbs_EDGE)
        edge = TopoDS.Edge(edges[edge_index - 1].Oriented(TopAbs_FORWARD))
        faces = [TopoDS.Face(native_faces[i - 1]) for i in face_indices]
        if all(verified_relation_deviation(edge, face) < target for face in faces):
            continue
        try:
            adjusted, rows = synchronize_edge_supports(candidate, edge, faces, target)
        except NATIVE_ERRORS as exc:
            failures[edge_index] = str(exc) or type(exc).__name__
            continue
        candidate = adjusted
        supports.extend({"faceIndex": i, "boundaryEdgeIndices": [edge_index], **row}
                        for i, row in zip(face_indices, rows))
    return candidate, supports, failures


def trial_reconstruction(source, protected, body_index, protected_supports=(), *, fit_targets=None):
    """Return an isolated native trial plus its gates, including failed trials."""
    if source.ShapeType() != TopAbs_SOLID:
        raise BoundaryError("Native reconstruction requires a single solid occurrence.")
    original_metrics = metrics(source)
    if original_metrics.volume <= 0:
        raise BoundaryError("The selected occurrence has non-positive source signed volume.")
    standard, exact = analyzer(source, False), analyzer(source, True)
    candidate, ((faces, new_faces), (edges, new_edges), (vertices, new_vertices)) = topology_copy(source)
    protected_supports = set(protected_supports).union(protected)
    if any(type(index) is not int or not 1 <= index <= len(faces) for index in protected_supports):
        raise BoundaryError("A protected face index leaves the selected occurrence.")
    fit_targets = {} if fit_targets is None else fit_targets
    if any(type(i) is not int or not 1 <= i <= len(edges) or type(target) not in (int, float) or
           not math.isfinite(target) or not 0 < target <= BRep_Tool.Tolerance_s(edges[i - 1])
           for i, target in fit_targets.items()):
        raise BoundaryError("An exchange fit target must be positive and within its source native edge tolerance.")
    edge_map = indexed(source, TopAbs_EDGE)
    incident = defaultdict(list)
    face_edges = {}
    for face_index, face in enumerate(faces, 1):
        face_edges[face_index] = [edge_map.FindIndex(item) for item in subshapes(face, TopAbs_EDGE)]
        for edge_index in face_edges[face_index]:
            incident[edge_index].append(face_index)
    failed_faces = {i for i, face in enumerate(faces, 1) if not (standard.IsValid(face) and exact.IsValid(face))}
    builder = BRep_Builder()
    changes, supports, edits, unresolved = [], [], [], {}
    scoped_edges = {i for face_index in failed_faces for i in face_edges[face_index]}
    for edge_index in sorted(scoped_edges | fit_targets.keys()):
        old = TopoDS.Edge(edges[edge_index - 1].Oriented(TopAbs_FORWARD))
        new = TopoDS.Edge(new_edges[edge_index - 1].Oriented(TopAbs_FORWARD))
        if BRep_Tool.Degenerated_s(old):
            continue
        face_indices = incident[edge_index]
        bad_faces = sorted(failed_faces.intersection(face_indices))
        try:
            adaptor, first, last = edge_range(old)
            curve = BRep_Tool.Curve_s(old, first, last)
            native_tolerance = BRep_Tool.Tolerance_s(old)
            tolerance = fit_targets.get(edge_index, native_tolerance)
            trims = [Trim.from_face(i, old, faces[i - 1], i in protected, fit_targets.get(edge_index))
                     for i in face_indices]
            if any(not available(old, trim) for trim in trims):
                for trim in trims:
                    if trim.face_index in bad_faces and deviation(adaptor, trim.pcurve, trim.adaptor) > tolerance:
                        unresolved[(trim.face_index, edge_index)] = "unsupported seam or inconsistent parameter range"
                continue
            trims_after, projection_errors = [], {}
            for trim in trims:
                try:
                    trims_after.append(fit_trim(curve, adaptor, trim, first, last, tolerance))
                except NATIVE_ERRORS as exc:
                    # A failing direct projection can still have a common
                    # boundary. Keep the original failure for diagnostics.
                    trims_after.append(None)
                    projection_errors[trim.face_index] = str(exc) or type(exc).__name__
            boundary, transverse_evidence, ruled_evidence, terminal_evidence = None, None, None, None
            if not all(trims_after):
                boundary = common_edge(old, adaptor, first, last, trims, tolerance) if len(trims) == 2 else None
                if boundary is None and not protected_supports.intersection(face_indices):
                    try:
                        section = fit_ruled_cylinder_boundary(old, trims, tolerance)
                        if section is not None:
                            from reconstruction_support_domain import migrate_trim_support
                            target = next(trim for trim in trims if trim.face_index == section.face_index)
                            if section.continued_domain != target.surface.Bounds():
                                private_trim = Trim.from_face(section.face_index, new,
                                    new_faces[section.face_index - 1], fit_tolerance_mm=fit_targets.get(edge_index))
                                migration = migrate_trim_support(builder, private_trim, section.continued_domain)
                                section.evidence["appliedContinuation"] = migration
                            boundary, ruled_evidence = section.boundary, section.evidence
                    except NATIVE_ERRORS as exc:
                        for trim in trims:
                            projection_errors.setdefault(trim.face_index, str(exc) or type(exc).__name__)
                if boundary is None and not protected_supports.intersection(face_indices):
                    try:
                        terminal_fit = fit_plane_terminal_boundary(old, trims, tolerance)
                        if terminal_fit is not None:
                            boundary, terminal_evidence = terminal_fit
                    except NATIVE_ERRORS as exc:
                        for trim in trims:
                            projection_errors.setdefault(trim.face_index, str(exc) or type(exc).__name__)
                if boundary is None and not protected_supports.intersection(face_indices):
                    try:
                        boundary = fit_spline_terminal_boundary(old, trims, tolerance)
                    except NATIVE_ERRORS as exc:
                        for trim in trims:
                            projection_errors.setdefault(trim.face_index, str(exc) or type(exc).__name__)
                if (boundary is None and len(trims) == 2
                        and all(trim.adaptor.GetType() == GeomAbs_Cylinder and not trim.protected for trim in trims)):
                    try:
                        boundary = fit_existing_cylinder_boundary(old, curve, trims, first, last, tolerance,
                                                                  4 * native_tolerance)
                    except NATIVE_ERRORS as exc:
                        for trim in trims:
                            projection_errors.setdefault(trim.face_index, str(exc) or type(exc).__name__)
                if (boundary is None and len(trims) == 2 and edge_index in fit_targets and tolerance < 1e-7
                        and not protected_supports.intersection(face_indices)):
                    try:
                        boundary, transverse_evidence = transverse_boundary(
                            old, trims, fit_mm=tolerance, search_radius_mm=4 * native_tolerance)
                    except NATIVE_ERRORS as exc:
                        for face_index in face_indices:
                            projection_errors.setdefault(face_index, str(exc) or type(exc).__name__)
                if boundary:
                    builder.UpdateEdge(new, boundary.curve, TopLoc_Location(), 0.)
                    builder.Range(new, first, last, True)
                    trims_after = boundary.trims
                    changes.append({"edgeIndex": edge_index, "incidentFaceIndices": face_indices,
                                    "method": boundary.method, "toleranceMm": native_tolerance,
                                    "designFitMm": tolerance,
                                    "sampledDisplacementMm": boundary.sampled_displacement,
                                    "sampledNearestTraceDistanceMm": boundary.sampled_trace_displacement,
                                    "maxVertexDeviationMm": endpoint_deviation(old, boundary.curve, first, last),
                                    "maxIncidentDeviationMm": max(r.distance for r in trims_after),
                                    **({"ruledCylinderEvidence": ruled_evidence} if ruled_evidence else {}),
                                    **({"terminalBoundaryEvidence": terminal_evidence} if terminal_evidence else {}),
                                    **({"transverseEvidence": transverse_evidence} if transverse_evidence else {})})
            for trim, result in zip(trims, trims_after):
                if not result:
                    unresolved[(trim.face_index, edge_index)] = projection_errors.get(
                        trim.face_index, "no common curve on both original supports")
                else:
                    write_trim(builder, old, new, trim, new_faces[trim.face_index - 1], result, first, last,
                               common_curve_changed=boundary is not None)
                    if result.curve is not None:
                        edits.append({"edgeIndex": edge_index, "faceIndex": trim.face_index,
                                      "method": result.method, "maxDeviationMm": result.distance})
        except NATIVE_ERRORS as exc:
            for face_index in bad_faces:
                unresolved[(face_index, edge_index)] = str(exc) or type(exc).__name__
        if edge_index % 80 == 0:
            progress("cad-reconstruction-boundaries", bodyIndex=body_index, edgeIndex=edge_index,
                     rebuiltEdges=len(changes), unresolvedRelations=len(unresolved))
    for face_index in sorted({i for i, _ in unresolved}):
        if face_index in protected_supports:
            continue
        face = new_faces[face_index - 1]
        try:
            relations = []
            for i in face_edges[face_index]:
                edge = TopoDS.Edge(new_edges[i - 1].Oriented(TopAbs_FORWARD))
                trim = Trim.from_face(face_index, edge, face, fit_tolerance_mm=fit_targets.get(i))
                if BRep_Tool.Degenerated_s(edge) or not available(edge, trim):
                    raise BoundaryError("Support reconstruction requires nondegenerate, unambiguous trim edges.")
                relations.append((edge, trim))
            surface, fitted, report = reconstruct_support(face, relations)
            # Keep the support's old pcurve for any curve that was already valid
            # on the new patch. UpdateFace changes its representation key.
            ranges = [BRep_Tool.Range_s(edge) for edge, _ in relations]
            preserved = [BRep_Tool.CurveOnSurface_s(edge, face, *range_)
                         for (edge, _), range_ in zip(relations, ranges)]
            if any(result.curve is None and old is None for result, old in zip(fitted, preserved)):
                raise BoundaryError("The fitted support lost a boundary trim representation.")
            builder.UpdateFace(face, surface, TopLoc_Location(), 0.)
            for (edge, _), result, old, (first, last) in zip(relations, fitted, preserved, ranges):
                builder.UpdateEdge(edge, result.curve if result.curve is not None else old, face, 0.)
                builder.Range(edge, face, first, last)
            for pair in [key for key in unresolved if key[0] == face_index]:
                del unresolved[pair]
            supports.append({"faceIndex": face_index, "boundaryEdgeIndices": face_edges[face_index], **report})
        except NATIVE_ERRORS as exc:
            for key in [key for key in unresolved if key[0] == face_index]:
                unresolved[key] = str(exc) or type(exc).__name__
        if face_index % 20 == 0:
            progress("cad-reconstruction-supports", bodyIndex=body_index, faceIndex=face_index,
                     rebuiltSupports=len(supports), unresolvedRelations=len(unresolved))
    candidate, synchronized, synchronization_failures = synchronize_exchange_boundaries(
        candidate, fit_targets, protected_supports, incident)
    if synchronized:
        supports.extend(synchronized)
        new_faces = [TopoDS.Face(f) for f in subshapes(candidate, TopAbs_FACE)]
        new_edges = [TopoDS.Edge(e) for e in subshapes(candidate, TopAbs_EDGE)]
        new_vertices = [TopoDS.Vertex(v) for v in subshapes(candidate, TopAbs_VERTEX)]
        if any(len(before) != len(after)
               for before, after in ((faces, new_faces), (edges, new_edges), (vertices, new_vertices))):
            raise BoundaryError("Boundary synchronization did not preserve native topology.")
    standard_after, exact_after = analyzer(candidate, False), analyzer(candidate, True)
    invalid_after = [i for i, face in enumerate(new_faces, 1)
                     if not (standard_after.IsValid(face) and exact_after.IsValid(face))]
    restored_trims, wire_closure_issues = [], []
    for face_index in invalid_after:
        source_face, face = faces[face_index - 1], new_faces[face_index - 1]
        if face_index in protected_supports or not same_support(source_face, face):
            continue
        try:
            repaired_trims = restore_wire_endpoints(source_face, face, face_edges[face_index],
                                                    edges, new_edges, fit_targets)
        except NATIVE_ERRORS as exc:
            wire_closure_issues.append({"faceIndex": face_index, "reason": str(exc) or type(exc).__name__})
            continue
        restored_trims.extend({**edit, "faceIndex": face_index} for edit in repaired_trims)
    if restored_trims:
        edits.extend(restored_trims)
        standard_after, exact_after = analyzer(candidate, False), analyzer(candidate, True)
        invalid_after = [i for i, face in enumerate(new_faces, 1)
                         if not (standard_after.IsValid(face) and exact_after.IsValid(face))]
    limits_ok = all(BRep_Tool.Tolerance_s(old) == BRep_Tool.Tolerance_s(new)
                    for before, after in ((faces, new_faces), (edges, new_edges), (vertices, new_vertices))
                    for old, new in zip(before, after))
    vertices_ok = all(BRep_Tool.Pnt_s(old).Coord() == BRep_Tool.Pnt_s(new).Coord()
                      for old, new in zip(vertices, new_vertices))
    protection_ok = protected_unchanged(protected, faces, new_faces, edges, new_edges, face_edges)
    support_protection_ok = all(same_support(faces[i - 1], new_faces[i - 1]) for i in protected_supports)
    final_metrics = metrics(candidate)
    remaining = []
    for (face_index, edge_index), reason in sorted(unresolved.items()):
        if face_index not in invalid_after:
            continue
        edge = TopoDS.Edge(new_edges[edge_index - 1].Oriented(TopAbs_FORWARD))
        measurement = curve_deviation(edge, new_faces[face_index - 1])
        remaining.append({"faceIndex": face_index, "edgeIndex": edge_index, "reason": reason,
                          "edgeToleranceMm": BRep_Tool.Tolerance_s(edge),
                          "remainingDeviationMm": None if measurement is None else measurement["maxDeviationMm"]})
    failed_targets = []
    for i, target in sorted(fit_targets.items()):
        edge = TopoDS.Edge(new_edges[i - 1].Oriented(TopAbs_FORWARD))
        for face_index in incident[i]:
            measured = verified_relation_deviation(edge, new_faces[face_index - 1])
            if measured >= target:
                failed_targets.append({"edgeIndex": i, "faceIndex": face_index, "designFitMm": target,
                                       "remainingDeviationMm": measured if math.isfinite(measured) else None,
                                       "synchronizationFailure": synchronization_failures.get(i)})
    report = {"bodyIndex": body_index, "sourceStandard": standard.IsValid(), "sourceExact": exact.IsValid(),
              "standard": standard_after.IsValid(), "exact": exact_after.IsValid(),
              "sourceFailedFaceCount": len(failed_faces), "failedFaceIndices": invalid_after,
              "nativeTolerancesPreserved": limits_ok, "sourceVerticesPreserved": vertices_ok,
              "protectedTrimGeometryPreserved": protection_ok, "protectedSupportGeometryPreserved": support_protection_ok,
              "protectedSupportFaceIndices": sorted(protected_supports),
              "protectedFaceIndices": sorted(protected),
              "modifiedEdgeIndices": [item["edgeIndex"] for item in changes],
              "modifiedFaceIndices": sorted({item["faceIndex"] for item in edits + supports}
                                            | {i for item in changes for i in item["incidentFaceIndices"]}),
              "reconstructedEdges": changes, "reconstructedSupports": supports, "updatedTrims": edits,
              "unresolved": remaining, "exchangeFitFailures": failed_targets,
              "exchangeFitTargetCount": len(fit_targets),
              "sourceSignedVolumeMm3": original_metrics.volume, "signedVolumeMm3": final_metrics.volume,
              "adaptiveSourceSignedVolume": adaptive_signed_volume(source),
              "adaptiveSignedVolume": adaptive_signed_volume(candidate),
              "sourceBoundsMm": original_metrics.box, "boundsMm": final_metrics.box,
              "maxEdgeDisplacementMm": max((row["sampledDisplacementMm"] for row in changes), default=0.)}
    if wire_closure_issues:
        report["wireClosureIssues"] = wire_closure_issues
    accepted = (report["standard"] and report["exact"] and not remaining and not failed_targets and limits_ok
                and vertices_ok and protection_ok and support_protection_ok and final_metrics.volume > 0)
    report["nativeAccepted"] = accepted
    return candidate, report


def reconstruct_body(source, protected, body_index, protected_supports=(), *, fit_targets=None):
    candidate, report = trial_reconstruction(source, protected, body_index, protected_supports, fit_targets=fit_targets)
    return candidate if report["nativeAccepted"] else None, report


def rebuild_selected(shapes, *, protection=None, support_protection=None, fit_targets=None):
    """Return all accepted occurrence replacements or fail without publishing any."""
    if not shapes:
        raise ValueError("Select native solid occurrences for reconstruction.")
    protection = {} if protection is None else protection
    support_protection = {} if support_protection is None else support_protection
    fit_targets = {} if fit_targets is None else fit_targets
    if (protection.keys() | support_protection.keys() | fit_targets.keys()) - shapes.keys():
        raise ValueError("Protect faces only on selected occurrences.")
    candidates = {}
    evidence = {"schemaVersion": 1, "lengthUnit": "mm", "reference": "xde-occurrence-face-edge-1-based",
                "bodies": []}
    for index, shape in shapes.items():
        progress("cad-reconstruction-body", bodyIndex=index)
        try:
            replacement, report = reconstruct_body(shape, set(protection.get(index, ())), index,
                                                   support_protection.get(index, ()),
                                                   fit_targets=fit_targets.get(index))
        except NATIVE_ERRORS as exc:
            evidence["bodies"].append({"bodyIndex": index, "reason": str(exc) or type(exc).__name__})
            continue
        evidence["bodies"].append(report)
        if replacement is not None:
            candidates[index] = replacement
    if len(candidates) != len(shapes):
        raise ReconstructionError("Native reconstruction could not verify every selected occurrence.", evidence)
    return candidates, evidence
