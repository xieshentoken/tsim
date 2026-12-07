"""Pursue measured independent STEP failures without leaving the verified native lineage."""

from dataclasses import dataclass, field, replace
from collections import defaultdict

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_step import subshapes
from cad_reconstruction import topology_copy, trial_reconstruction
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim, edge_range, fit_trim, interval_samples
from reconstruction_reference_strip import interpolate_strip_samples
from reconstruction_retained_guide import refit_retained_guides
from reconstruction_retained_parameters import align_retained_parameters
from reconstruction_same_support import merge_coincident_support_faces, same_cylinder_support
from reconstruction_stock_analytic import (
    analytic_boundary_batch, analytic_stock_rows, paired_terminal_stock_batch, paired_terminal_stock_rows,
)
from reconstruction_stock_batch import (
    certify_regenerated_edges, introduced_stock_issues, recover_trace_batch, stock_families,
    stock_edit_regressions,
)
from reconstruction_stock_guide_custody import correct_stock_guide_custody
from reconstruction_stock_collar import CollarTarget, measure_retained_corner, reconstruct_stock_collar
from reconstruction_stock_curve_stations import (
    retained_trim_targets, synchronize_native_curve_stations, verify_stock_trim_images,
)
from reconstruction_stock_locked_trims import verify_protected_representation
from reconstruction_stock_point_corner import (
    point_corners, rebuild_measured_point_corner, split_point_corner_residual,
    verify_point_corner_exchange,
)
from reconstruction_support_domain import continue_support_boundary
from reconstruction_transverse import transverse_boundary
from worker_progress import progress


_RETAINED_AUXILIARY_GUIDES = {"stock-guide-from-retained-trim-images", "stock-retained-parameter-alignment"}


@dataclass
class StockNeighborhood:
    shape: object
    snapshot: object
    source_faces: dict
    changed_source: set
    changed_current: set
    protected: set
    locked: set
    generated_faces: dict[int, list[int]] = field(default_factory=dict)


def _shape_ids(shape):
    return indexed(shape,TopAbs_EDGE), indexed(shape,TopAbs_FACE)


def _as_edge(edge_map, i):
    return TopoDS.Edge(edge_map.FindKey(i).Oriented(TopAbs_FORWARD))


def _standalone_ok(candidate, native):
    return (native["standard"] and native["exact"] and native["nativeTolerancesPreserved"]
            and native["sourceVerticesPreserved"] and native["protectedSupportGeometryPreserved"]
            and native["protectedTrimGeometryPreserved"] and native["signedVolumeMm3"] > 0
            and (native["modifiedEdgeIndices"] or native["modifiedFaceIndices"]))


def _edits_without_topology(candidate, changed_faces, physical, previous, method):
    edges,faces = _shape_ids(candidate)
    return {"method": method, "affectedFaceIndicesBefore": tuple(changed_faces),
            "faceIndexMap": {i:i for i in range(1,faces.Extent()+1)},
            "edgeIndexMap": {i:i for i in range(1,edges.Extent()+1)},
            "nativeEvidence": physical, "priorNativeEdge": previous}


def _feature_vertices(shape, faces, protected):
    index = indexed(shape, TopAbs_VERTEX)
    return index, {index.FindIndex(v) for i in protected
                   for v in subshapes(faces.FindKey(i), TopAbs_VERTEX)}


def _edge_anchor_ids(edge, index):
    return {index.FindIndex(v) for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))}


def _fit_fixed_support_edge(edge, row, face_map):
    trims = [Trim.from_face(i,edge,TopoDS.Face(face_map.FindKey(i))) for i in row["incidentFaceIndices"]]
    return transverse_boundary(edge,trims,min(4e-8,row["fitTargetMm"]),BRep_Tool.Tolerance_s(edge))


def _write_fixed_support_edge(builder, edge, guide, row, face_map):
    _,first,last = edge_range(edge)
    builder.UpdateEdge(edge,guide.curve,TopLoc_Location(),0.)
    builder.Range(edge,first,last,True)
    for i,updated in zip(row["incidentFaceIndices"],guide.trims):
        face = TopoDS.Face(face_map.FindKey(i))
        builder.UpdateEdge(edge,updated.curve,face,0.)
        builder.Range(edge,face,first,last)


def _fixed_support_edges(source, rows, protected):
    shape,_ = topology_copy(source)
    edge_map,face_map = _shape_ids(shape)
    vertex_map, vertices_used = _feature_vertices(shape, face_map, protected)
    faces_used = set()
    native = []
    builder = BRep_Builder()
    for row in rows:
        indices = set(row["incidentFaceIndices"])
        if len(indices)!=2 or indices.intersection(protected|faces_used):
            continue
        edge = _as_edge(edge_map,row["edgeIndex"])
        ends = _edge_anchor_ids(edge, vertex_map)
        if len(ends) != 2 or ends.intersection(vertices_used | {0}):
            continue
        try:
            guide,proof = _fit_fixed_support_edge(edge,row,face_map)
        except NATIVE_ERRORS:
            if len(rows)==1:
                raise
            continue
        _write_fixed_support_edge(builder,edge,guide,row,face_map)
        native.append({"edgeIndex":row["edgeIndex"],"incidentFaceIndices":sorted(indices),"proof":proof})
        faces_used.update(indices)
        vertices_used.update(ends)
    if not native or not all(analyzer(shape,exact).IsValid() for exact in (False,True)):
        raise BoundaryError("The physically shared station fit did not preserve an exact native solid.")
    method = "stock-independent-transverse-batch" if len(native)>1 else "stock-transverse-edge"
    receipt = _edits_without_topology(shape, sorted(faces_used), native, native[0]["edgeIndex"], method)
    receipt["regeneratedEdgeIndices"] = [item["edgeIndex"] for item in native]
    return shape, receipt


def _unchanged_curves_trim_batch(source, rows, protected):
    """Fit measured disjoint trims against unchanged 3D curves and raw supports."""
    shape, _ = topology_copy(source)
    edge_map, face_map = _shape_ids(shape)
    builder = BRep_Builder()
    vertex_map, vertices_used = _feature_vertices(shape, face_map, protected)
    affected, repaired = set(), []
    for row in rows:
        incident = set(row["incidentFaceIndices"])
        if row["category"] != "trim-projection" or len(incident)!=2 or incident.intersection(affected|protected):
            continue
        edge = _as_edge(edge_map,row["edgeIndex"])
        ends = _edge_anchor_ids(edge, vertex_map)
        if len(ends) != 2 or ends.intersection(vertices_used | {0}):
            continue
        adaptor, first, last = edge_range(edge)
        curve = BRep_Tool.Curve_s(edge,first,last)
        trims = [Trim.from_face(i,edge,TopoDS.Face(face_map.FindKey(i))) for i in sorted(incident)]
        if any(BRep_Tool.IsClosed_s(edge,trim.face) for trim in trims):
            continue
        try:
            fits = [fit_trim(curve,adaptor,trim,first,last,row["fitTargetMm"]) for trim in trims]
        except NATIVE_ERRORS:
            continue
        if not all(fits) or not any(fit.curve is not None for fit in fits):
            continue
        stations = interval_samples(first, last, 129)
        max_trim_change = max(
            trim.surface.Value(*fit.curve.Value(t).Coord()).Distance(
                trim.surface.Value(*trim.pcurve.Value(t).Coord()))
            for fit, trim in zip(fits, trims) if fit.curve is not None
            for t in stations
        )
        native_budget = BRep_Tool.Tolerance_s(edge)
        if max_trim_change > native_budget:
            continue
        for fit, trim in zip(fits,trims):
            if fit.curve is not None:
                builder.UpdateEdge(edge,fit.curve,trim.face,0.)
                builder.Range(edge,trim.face,first,last)
        affected.update(incident)
        vertices_used.update(ends)
        repaired.append({"edgeIndex": row["edgeIndex"], "trims": [fit.distance for fit in fits],
                         "sourceEdgeToleranceMm": native_budget,
                         "maxSampledLiftedTrimChangeMm": max_trim_change,
                         "sourceCurveAndSupportsRetained": True})
        if len(repaired)>=24:
            break
    if not repaired or not all(analyzer(shape,exact).IsValid() for exact in (False,True)):
        raise BoundaryError("The disjoint trim refit did not preserve a native ordinary- and exact-valid solid.")
    receipt = _edits_without_topology(shape, sorted(affected), repaired, repaired[0]["edgeIndex"],
                                      "stock-disjoint-trim-refit")
    receipt["regeneratedEdgeIndices"] = [item["edgeIndex"] for item in repaired]
    return shape, receipt


def _native_trial(source, index, protected, locked, target, fit):
    candidate, receipt = trial_reconstruction(source,protected,index,locked,fit_targets={target:fit})
    if not _standalone_ok(candidate,receipt):
        raise BoundaryError("This exchange-guided edge fit did not preserve the complete native occurrence.")
    return candidate,_edits_without_topology(candidate,receipt["modifiedFaceIndices"],
        {key:receipt[key] for key in ("modifiedEdgeIndices","reconstructedEdges","reconstructedSupports","updatedTrims",
                                      "maxEdgeDisplacementMm","exchangeFitFailures")},
        target,"stock-guided-local-edge")




def _partition_retained_trace(source, row):
    """Preserve the same two physically valid trims under finer exchange topology."""
    i = row["edgeIndex"]
    measured = row["maxReceiverResidualMm"]
    receiver_budget = row["receiverToleranceMm"]
    native_budget = row["stagedToleranceMm"]
    if not 0 < receiver_budget < measured <= native_budget:
        raise BoundaryError("The failed receiver relation cannot be bounded by its unmodified native trace.")
    receipt = _edits_without_topology(source, row["incidentFaceIndices"], {
        "sourceTraceResidualMm": measured, "receiverToleranceMm": receiver_budget,
        "sourceToleranceMm": native_budget,
    }, i, "stock-retained-trace-partition")
    receipt.update(regeneratedEdgeIndices=[i], newSharedEdgeIndices=[], twoRealEndpointsMm=[],
                   vertexIndexMap={j: j for j in range(1, indexed(source, TopAbs_VERTEX).Extent() + 1)})
    witness = {"edgeIndex": i, "localExactAndNoGrowth": False, "residualsMm": [measured],
               "receiverToleranceMm": receiver_budget}
    return split_point_corner_residual(source, receipt, [witness])


def _anchor_retained_coedge(source, row, protected, locked):
    """Close a measured endpoint in an unchanged, support-locked UV chart."""
    shape, _ = topology_copy(source)
    edges, faces = _shape_ids(shape)
    edge = _as_edge(edges, row["edgeIndex"])
    first, last = BRep_Tool.Range_s(edge)
    limit = BRep_Tool.Tolerance_s(edge)
    changed, proof = set(), []
    builder = BRep_Builder()
    for i in sorted(set(row["failedFaceIndices"]).intersection(locked) - protected):
        face = TopoDS.Face(faces.FindKey(i))
        trim = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        if trim is None or BRep_Tool.IsClosed_s(edge, face):
            continue
        support = BRep_Tool.Surface_s(face)
        endpoints = [measure_retained_corner(edge, face, start) for start in (True, False)]
        updates = []
        for endpoint in endpoints:
            if not endpoint:
                updates.append((0., 0.))
                continue
            original, neighbor, movement, old_error, new_error = endpoint
            if 1e-8 < movement <= limit and new_error < min(1e-7, old_error / 2):
                updates.append(tuple(b-a for a,b in zip(original, neighbor)))
            else:
                updates.append((0., 0.))
        if not any(delta != (0., 0.) for delta in updates):
            continue

        def blend(t):
            q = (t-first)/(last-first)
            weight = q**3*(10.+q*(-15.+6.*q))
            uv = trim.Value(t).Coord()
            return tuple(v+(1.-weight)*a+weight*b for v,a,b in zip(uv,*updates))

        for count in (65, 129, 257):
            knots = interval_samples(first, last, count)
            fitted = interpolate_strip_samples(knots, [blend(t) for t in knots], uv=True)
            displacement = max(support.Value(*fitted.Value(t).Coord()).Distance(
                support.Value(*trim.Value(t).Coord())) for t in interval_samples(first, last, 513))
            if displacement > limit:
                continue
            builder.UpdateEdge(edge, fitted, face, 0.)
            builder.Range(edge,face,first,last)
            measured = curve_deviation(edge,face)
            if measured and measured["maxDeviationMm"] <= limit:
                changed.add(i)
                proof.append({"faceIndex": i, "preservesNativeSupport": True,
                              "maxPhysicalTrimChangeMm": displacement, "sourceEdgeToleranceMm": limit,
                              "residualMm": measured["maxDeviationMm"], "alignedCorners": endpoints})
                break
            builder.UpdateEdge(edge,trim,face,0.)
            builder.Range(edge,face,first,last)

    if not changed or not all(analyzer(shape, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("No bounded locked-support coedge alignment closes the native corner.")
    return shape, _edits_without_topology(shape, changed, proof, row["edgeIndex"], "stock-retained-coedge-corner")


def _analytic_union_neighbor(shape, focus, seam, locked):
    edges,faces = _shape_ids(shape)
    target_edge = _as_edge(edges,seam)
    target_ends = (TopExp.FirstVertex_s(target_edge),TopExp.LastVertex_s(target_edge))
    editable = TopoDS.Face(faces.FindKey(focus))
    support = BRep_Tool.Surface_s(editable)
    registered = defaultdict(list)
    for i in range(1,faces.Extent()+1):
        surface = TopoDS.Face(faces.FindKey(i))
        for edge in subshapes(surface,TopAbs_EDGE):
            registered[edges.FindIndex(edge)].append(i)
    for common in subshapes(editable,TopAbs_EDGE):
        line = TopoDS.Edge(common.Oriented(TopAbs_FORWARD))
        if line.IsSame(target_edge) or not any(v.IsSame(endpoint) for v in
                (TopExp.FirstVertex_s(line),TopExp.LastVertex_s(line)) for endpoint in target_ends):
            continue
        associated = [i for i in registered[edges.FindIndex(line)] if i!=focus]
        if len(associated)!=1 or associated[0] in locked:
            continue
        other, = associated
        basis = BRep_Tool.Surface_s(TopoDS.Face(faces.FindKey(other)))
        if same_cylinder_support(support,basis):
            yield other


def _preferred_collars(shape, boundary, protected, locked):
    pair = boundary["incidentFaceIndices"]
    if len(pair)!=2 or protected.intersection(pair):
        return ()
    edges,faces = _shape_ids(shape)
    edge = _as_edge(edges,boundary["edgeIndex"])
    measures = {}
    for i in pair:
        result = curve_deviation(edge,TopoDS.Face(faces.FindKey(i)))
        measures[i] = result["maxDeviationMm"] if result else float("inf")
    roles = sorted(pair,key=lambda i:(i not in locked,measures[i],i))
    station = []
    for retained,editable in (roles,roles[::-1]):
        if editable in locked:
            continue
        face = TopoDS.Face(faces.FindKey(retained))
        corner = measure_retained_corner(edge,face)
        align = (corner is not None and 1e-7 < corner[2] <= BRep_Tool.Tolerance_s(edge)
                 and corner[4] < corner[3] * .5)
        station.append(CollarTarget(boundary["edgeIndex"],editable,retained,synchronize_corner_uv=align))
    return station


def _compose(first, second):
    edges = {i: second["edgeIndexMap"][j] for i,j in first["edgeIndexMap"].items() if j in second["edgeIndexMap"]}
    faces = {i: second["faceIndexMap"][j] for i,j in first["faceIndexMap"].items()}
    affected = set(first["affectedFaceIndicesBefore"]) | {
        i for i,j in first["faceIndexMap"].items() if j in second["affectedFaceIndicesBefore"]}
    return {**second, "edgeIndexMap": edges, "faceIndexMap": faces,
            "affectedFaceIndicesBefore": sorted(affected), "preparatoryEdit": first}


def _choice_is_improvement(old, candidate, receipt):
    before, after = old.report, candidate.report
    topology_unchanged = before["beforeCounts"] == after["beforeCounts"]
    if not after["standard"] or "receiverOnlyFailedFaceIndices" in after:
        return False
    if after["transportIssues"] or after["toleranceIncreases"] or after["displacedTraces"]:
        bounded_subdivision = receipt.get("method") in {
            "measured-nondegenerate-native-corner", "stock-disjoint-retained-trace-partitions",
            "stock-retained-trace-partition", "stock-retained-parameter-alignment",
        } and receipt.get("freshEdgeProof")
        if ((not topology_unchanged and not bounded_subdivision)
                or set(after["transportIssues"]) - set(before["transportIssues"])):
            return False
        if introduced_stock_issues(before, after, receipt):
            return False
    if candidate.clear and not old.clear:
        return True
    removed = receipt["faceIndexMap"]
    mapped = {removed[i] for i in before["failedFaceIndices"] if i in removed}
    fails = set(after["failedFaceIndices"])
    before_count, after_count = (len(mapped), len(old.failures)), (len(fails), len(candidate.failures))
    if not fails <= mapped:
        return False
    if after_count < before_count:
        return True
    if receipt.get("method") == "stock-native-guide-custody" and after_count == before_count:
        return len(after["toleranceIncreases"]) < len(before["toleranceIncreases"])
    return False


def _remap_state(current, candidate, snapshot, receipt):
    mapping = receipt["faceIndexMap"]
    added = {receipt["newFaceIndex"]} if "newFaceIndex" in receipt else set()
    touched = set(receipt["affectedFaceIndicesBefore"])
    immutable = current.protected | current.generated_faces.keys()
    verified = {row["faceIndex"] for row in receipt.get("protectedRepresentationProof", ())}
    if (not (immutable | current.locked | touched) <= mapping.keys()
            or touched.intersection(immutable) - verified):
        raise BoundaryError("The stock recovery touched a protected trim or lost protected topology.")
    method = receipt.get("method")
    if method == "stock-shared-curve-stations" or method in _RETAINED_AUXILIARY_GUIDES:
        touched = set()
    affected = {i for i,j in current.source_faces.items() if j in touched}
    generated = {mapping[i]: lineage for i, lineage in current.generated_faces.items()}
    if len(generated) != len(current.generated_faces):
        raise BoundaryError("The stock recovery merged two separately generated reference faces.")
    return StockNeighborhood(candidate,snapshot,{i:mapping[j] for i,j in current.source_faces.items()},
        current.changed_source|affected,{mapping[i] for i in current.changed_current|touched}|added,
        {mapping[i] for i in current.protected}|added,{mapping[i] for i in current.locked}|added,generated)


def _compact_edit(receipt):
    value = {key:item for key,item in receipt.items() if key not in ("faceIndexMap", "edgeIndexMap", "vertexIndexMap", "preparatoryEdit")}
    if "preparatoryEdit" in receipt:
        value["preparatoryEdit"] = _compact_edit(receipt["preparatoryEdit"])
    return value


def recover_stock_neighborhoods(current, body_index, measure, *, retain_trim_geometry=False):
    """Advance only a strictly improving, independently read stock lineage."""
    evidence, failures = [], []
    attempted = set()
    rejected_partition_anchors = set()
    step = 0

    def inspect_trial(tag, builder):
        nonlocal step
        step += 1
        try:
            candidate, receipt = builder()
            stats = measure(candidate, f"neighborhood-{step}-{tag}", {receipt["faceIndexMap"][i] for i in current.locked})
            if receipt.get("regeneratedEdgeIndices"):
                receipt["regressedSourceEdges"] = stock_edit_regressions(
                    candidate, current.snapshot.report, stats.report, receipt)
                proof, bad = certify_regenerated_edges(candidate, stats, receipt)
                retained = retained_trim_targets(receipt)
                if retained:
                    images, moved = verify_stock_trim_images(candidate, stats, retained)
                    receipt["freshTrimImages"] = images
                    bad = sorted(set(bad) | set(moved))
                if receipt.get("protectedRepresentationFaceIndices"):
                    protected, rejected = verify_protected_representation(
                        current.shape, candidate, stats, receipt["affectedFaceIndicesBefore"])
                    receipt["protectedRepresentationProof"] = protected
                    receipt["protectedRepresentationRejections"] = rejected
                    bad = sorted(set(bad) | {row["edgeIndex"] for row in retained
                                             if set(row["incidentFaceIndices"]).intersection(rejected)})
                if receipt.get("method") in _RETAINED_AUXILIARY_GUIDES:
                    partitions = receipt.get("partitions")
                    domains, rejected = verify_protected_representation(
                        current.shape, candidate, stats, receipt["affectedFaceIndicesBefore"],
                        lineage=receipt if partitions else None)
                    receipt["retainedAffectedDomainProof"] = domains
                    receipt["retainedDomainRejections"] = rejected
                    unmapped = {receipt["faceIndexMap"][i] for i in rejected}
                    bad = sorted(set(bad) | {row["edgeIndex"] for row in retained
                                             if set(row["incidentFaceIndices"]).intersection(unmapped)})
                receipt["freshEdgeProof"] = proof
                if not proof or bad:
                    receipt["failedRegeneratedEdges"] = bad
                    failures.append({"strategy": tag, "reason": "Fresh STEP failed individually verified CAD boundaries.",
                                     "failedRegeneratedEdges": receipt["failedRegeneratedEdges"],
                                     "regressedSourceEdges": receipt["regressedSourceEdges"],
                                     "protectedRepresentationRejections": receipt.get("protectedRepresentationRejections"),
                                     "retainedDomainRejections": receipt.get("retainedDomainRejections"),
                                     "partitions": receipt.get("partitions")})
                    return None, receipt, stats
            improved = _choice_is_improvement(current.snapshot,stats,receipt)
            if improved:
                updated = _remap_state(current,candidate,stats,receipt)
                evidence.append({"strategy": tag, "stock": stats.report, "edit": _compact_edit(receipt)})
                if retain_trim_geometry:
                    progress("reconstruction-postcut-stock", bodyIndex=body_index,
                             remainingMeasuredEdges=len(stats.failures), acceptedPrivateEdits=len(evidence))
                attempted.clear()
                if receipt.get("method") != "stock-disjoint-retained-trace-partitions":
                    rejected_partition_anchors.clear()
                return updated, receipt, stats
            failures.append({"strategy":tag,"sourceEdgeIndex":receipt.get("sourceEdgeIndex",receipt.get("priorNativeEdge")),
                             "afterFailureCount":len(stats.failures),"transportIssues":stats.report["transportIssues"],
                             "regressedSourceEdges": receipt.get("regressedSourceEdges", [])})
            return None,receipt,stats
        except NATIVE_ERRORS as error:
            failures.append({"strategy":tag,"reason":str(error) or type(error).__name__})
            return None,None,None

    def measure_corner(shape, receipt):
        nonlocal step
        step += 1
        locks = {receipt["faceIndexMap"][i] for i in current.locked}
        snapshot = measure(shape, f"neighborhood-{step}-physical-point-corner", locks)
        proof = verify_point_corner_exchange(shape, snapshot.shape, receipt, edge_map=snapshot.edge_map)
        drift = {row["edgeIndex"] for row in snapshot.report["displacedTraces"]}
        if drift.intersection(receipt["regeneratedEdgeIndices"]):
            raise BoundaryError("Fresh STEP moved one of the regenerated corner boundaries.")
        return snapshot, proof

    if not retain_trim_geometry and not current.snapshot.clear:
        for definition in point_corners(current.shape, current.protected):
            if definition.face in current.locked:
                continue
            try:
                shape, receipt = rebuild_measured_point_corner(current.shape, definition)
                snapshot, proof = measure_corner(shape, receipt)
                if not all(row["localExactAndNoGrowth"] for row in proof):
                    shape, receipt = split_point_corner_residual(shape, receipt, proof)
                    snapshot, proof = measure_corner(shape, receipt)
                if not all(row["localExactAndNoGrowth"] for row in proof):
                    raise BoundaryError("The fresh STEP still fails a regenerated physical corner edge.")
                receipt["freshEdgeProof"] = proof
                if not _choice_is_improvement(current.snapshot, snapshot, receipt):
                    raise BoundaryError("The independently reread corner introduced a whole-solid stock regression.")
                current = _remap_state(current, shape, snapshot, receipt)
                evidence.append({"strategy": "physical-point-corner", "stock": snapshot.report,
                                 "edit": _compact_edit(receipt)})
                break
            except NATIVE_ERRORS as error:
                failures.append({"strategy": "physical-point-corner", "sourceEdgeIndex": definition.point_edge,
                                 "reason": str(error) or type(error).__name__})

    if not retain_trim_geometry and current.snapshot.report["toleranceIncreases"]:
        updated, _, _ = inspect_trial("native-guide-custody", lambda: correct_stock_guide_custody(
            current.shape, current.snapshot.report["toleranceIncreases"], current.locked))
        if updated:
            current = updated

    def try_fixed_family(tag, repair, rows):
        queue = [rows]
        previously_verified = set()
        for _ in range(4):
            if not queue:
                break
            group = queue.pop(0)
            if not group:
                continue
            updated, receipt, _ = inspect_trial(tag, lambda: repair(current.shape, group, current.locked))
            if updated:
                return updated
            details = receipt or {}
            descendants = set(details.get("failedRegeneratedEdges", ()))
            independent_passes = {row["edgeIndex"] for row in details.get("freshEdgeProof", ())
                                  if row["localExactAndNoGrowth"] and row["edgeIndex"] not in descendants}
            if details.get("partitions"):
                planned = {row["sourceEdgeIndex"] for row in details["partitions"]}
                bad = {row["sourceEdgeIndex"] for row in details["partitions"]
                       if descendants.intersection(row["subcurveEdgeIndices"])}
                passed = {row["sourceEdgeIndex"] for row in details["partitions"]
                          if set(row["subcurveEdgeIndices"]) <= independent_passes}
            else:
                planned = set(details.get("regeneratedEdgeIndices", ()))
                bad, passed = descendants, independent_passes
            bad.update(details.get("regressedSourceEdges", ()))
            if bad:
                previously_verified.difference_update(bad)
                previously_verified.update(passed - bad)
                survivors = [row for row in group if row["edgeIndex"] in previously_verified]
                if len(survivors) == 1 and receipt.get("nativeSupportEdits"):
                    survivors = []
                if survivors:
                    queue.insert(0, survivors)
            elif receipt and len(group) >= 4:
                active = [row for row in group if row["edgeIndex"] in planned]
                if len(active) >= 4:
                    middle = len(active) // 2
                    queue.extend((active[:middle], active[middle:]))
        return None

    while current.snapshot.failures and not current.snapshot.clear:
        advanced = False
        independent = tuple(row for row in current.snapshot.failures
                            if len(row["incidentFaceIndices"])==2 and
                            not current.protected.intersection(row["incidentFaceIndices"]))
        many = len(independent) > 32
        if many or retain_trim_geometry:
            station_fit = try_fixed_family("synchronized-source-curve-stations", synchronize_native_curve_stations,
                                           list(independent))
            if station_fit:
                current = station_fit
                continue
            updated = recover_trace_batch(current, independent, inspect_trial, rejected_partition_anchors)
            if updated:
                current = updated
                continue
            batch = () if retain_trim_geometry else (
                ("paired-terminal-support-batch", paired_terminal_stock_batch,
                 paired_terminal_stock_rows(current.shape, independent, current.locked)),
                ("native-spline-analytic-batch", analytic_boundary_batch,
                 list(analytic_stock_rows(current.shape, independent))),
                ("disjoint-trim-batch", _unchanged_curves_trim_batch,
                 [row for row in independent if row["category"] == "trim-projection"]),
                ("independent-transverse-batch", _fixed_support_edges,
                 [row for row in independent if row["category"] == "common-curve-or-support"]),
            )
            for tag, repair, rows in batch:
                updated = try_fixed_family(tag, repair, rows)
                if updated:
                    current, advanced = updated, True
                    break
        elif len(independent) >= 8:
            for tag, repair in (("disjoint-trim-batch", _unchanged_curves_trim_batch),
                                ("independent-transverse-batch", _fixed_support_edges)):
                updated, _, _ = inspect_trial(tag, lambda: repair(current.shape, independent, current.protected))
                if updated:
                    current, advanced = updated, True
                    break
        if advanced:
            continue
        for tag, repair in (("auxiliary-guide-from-retained-trims", refit_retained_guides),
                            ("align-retained-trim-parameters", align_retained_parameters)):
            retained = try_fixed_family(tag, repair, list(independent))
            if retained:
                current, advanced = retained, True
                break
        if advanced:
            continue
        matched_protected = [
            row for row in current.snapshot.failures
            if len(row["incidentFaceIndices"]) == 2 and current.locked.intersection(row["incidentFaceIndices"])
        ]
        representation = try_fixed_family(
            "retained-protected-curve-stations",
            lambda shape, rows, locks: synchronize_native_curve_stations(
                shape, rows, locks, keep_protected_geometry=True),
            matched_protected,
        )
        if representation:
            current = representation
            continue
        if retain_trim_geometry:
            break
        families = stock_families(current.shape, current.snapshot.failures) if many else {}
        representatives = (
            [representative for rows in families.values()
             if (representative := next((row for row in rows
                 if len(row["incidentFaceIndices"]) == 2
                 and not current.protected.intersection(row["incidentFaceIndices"])), None)) is not None]
            if many else current.snapshot.failures
        )
        for row in representatives:
            index = row["edgeIndex"]
            if len(row["incidentFaceIndices"])!=2 or current.protected.intersection(row["incidentFaceIndices"]):
                continue
            progress("reconstruction-stock-boundary-neighborhood",bodyIndex=body_index,edgeIndex=index,
                     remainingMeasuredEdges=len(current.snapshot.failures))
            root_attempts = [
                ("trim-fit",lambda: _native_trial(current.shape,body_index,current.protected,current.locked,index,
                     row["fitTargetMm"])),
                ("fixed-support-stations",lambda: _fixed_support_edges(current.shape,(row,),current.protected)),
                ("bounded-terminal-branch",lambda: _terminal_branch(current,row)),
            ]
            if (current.locked - current.protected).intersection(row["failedFaceIndices"]):
                root_attempts[0:0] = [
                    ("retained-trace-partition", lambda: _partition_retained_trace(current.shape, row)),
                    ("retained-coedge-corner", lambda: _anchor_retained_coedge(
                        current.shape, row, current.protected, current.locked)),
                ]
            if row["fitTargetMm"] > 8e-8:
                root_attempts.append(("strict-physical-refit",lambda:
                    _native_trial(current.shape,body_index,current.protected,current.locked,index,8e-8)))
            for tag,make in root_attempts:
                updated,_,_ = inspect_trial(tag,make)
                if updated:
                    current,advanced=updated,True
                    break
            if advanced:
                break
            for target in _preferred_collars(current.shape,row,current.protected,current.locked):
                base = current
                variants = (target,) if many else (
                    target, replace(target, sample_count=1025),
                    replace(target, synchronize_corner_uv=not target.synchronize_corner_uv),
                    replace(target, endpoint_fraction=1e-4),
                )
                for recipe in variants:
                    updated,receipt,stats = inspect_trial("support-collar",lambda: reconstruct_stock_collar(base.shape,recipe))
                    if updated:
                        current,advanced=updated,True
                        break
                    if receipt is None or not stats.report["toleranceIncreases"]:
                        continue
                    reverse = {j:i for i,j in receipt["edgeIndexMap"].items()}
                    neighboring = [reverse[g["index"]] for g in stats.report["toleranceIncreases"]
                                   if g["kind"]=="edge" and g["index"] in reverse]
                    for related in neighboring:
                        if (recipe,related) in attempted:
                            continue
                        attempted.add((recipe,related))
                        updated,_,_ = inspect_trial("corner-coedge-and-collar",lambda: _coedge_then_collar(
                            base,body_index,recipe,related))
                        if updated:
                            current,advanced=updated,True
                            break
                    if advanced:
                        break
                if advanced:
                    break
                for adjacent in _analytic_union_neighbor(base.shape,target.editable_face,index,base.locked):
                    updated,_,_ = inspect_trial("same-cylinder-union-and-collar",lambda:_merge_then_collar(base,target,adjacent))
                    if updated:
                        current,advanced=updated,True
                        break
                if advanced:
                    break
            if advanced:
                break
        if not advanced:
            if families:
                failures.append({"strategy": "remaining-stock-support-families",
                    "families": [{"category": category, "supportKinds": kinds,
                                  "relationCount": len(rows), "representativeEdgeIndex": rows[0]["edgeIndex"]}
                                 for (category, kinds), rows in sorted(families.items())]})
            break
    return current,evidence,failures[-96:]


def _terminal_branch(current,row):
    candidate, receipt = continue_support_boundary(current.shape,row["edgeIndex"],sorted(current.locked),
                                                    fit_mm=4e-8,allow_measured_branch=True)
    if not all(analyzer(candidate,exact).IsValid() for exact in (False,True)):
        raise BoundaryError("The bounded terminal branch did not preserve an exact native solid.")
    return candidate,_edits_without_topology(candidate,row["incidentFaceIndices"],receipt,row["edgeIndex"],
                                             "stock-terminal-support-continuation")


def _merge_then_collar(base,target,neighbor):
    first,merged = merge_coincident_support_faces(base.shape,(target.editable_face,neighbor))
    rebased = replace(target,edge_index=merged["edgeIndexMap"][target.edge_index],
                      editable_face=merged["faceIndexMap"][target.editable_face],
                      retained_face=merged["faceIndexMap"][target.retained_face])
    candidate,patch = reconstruct_stock_collar(first,rebased)
    return candidate,_compose(merged,patch)


def _coedge_then_collar(base,body_index,target,neighbor):
    first,refit = _native_trial(base.shape,body_index,base.protected,base.locked,neighbor,8e-8)
    candidate,patch = reconstruct_stock_collar(first,replace(target,synchronize_corner_uv=True))
    return candidate,_compose(refit,patch)
