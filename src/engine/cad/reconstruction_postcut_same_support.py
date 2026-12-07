"""Remove only verified interior seams within an unchanged native material footprint."""

from OCP.BRep import BRep_Tool
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_OUT
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt2d, gp_Vec2d

from cad_validity import indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS
from reconstruction_same_support import merge_coincident_support_faces, same_finite_spline_support
from reconstruction_stock_locked_trims import verify_protected_representation
from worker_progress import progress


STRATEGY = "postcut-identical-support-seam-union"


def natural_cut_occurrences(contours):
    """Limit seam removal to occurrences participating in an approved natural ownership cut."""
    return {index for contour in contours for index in contour["bodyIndices"]}


def _partition_sides(before, candidate, receipt):
    faces = indexed(before, TopAbs_FACE)
    a, b = (TopoDS.Face(faces.FindKey(i)) for i in receipt["affectedFaceIndicesBefore"])
    merged = TopoDS.Face(indexed(candidate, TopAbs_FACE).FindKey(
        receipt["faceIndexMap"][receipt["affectedFaceIndicesBefore"][0]]))
    edge = TopoDS.Edge(indexed(before, TopAbs_EDGE).FindKey(receipt["removedInternalEdgeIndex"]))
    low, high = BRep_Tool.Range_s(edge, a)
    trace = BRep_Tool.CurveOnSurface_s(edge, a, low, high)
    checks = 0
    for fraction in (.09, .21, .37, .51, .64, .79, .92):
        uv, tangent = gp_Pnt2d(), gp_Vec2d()
        trace.D1(low + (high - low) * fraction, uv, tangent)
        if tangent.Magnitude() <= 1e-14:
            raise BoundaryError("The coincident seam has an unresolved local trim side.")
        normal = gp_Vec2d(-tangent.Y(), tangent.X()).Normalized()
        for offset in (1e-8, 1e-7, 1e-6, 1e-5):
            samples = [uv.Translated(normal.Multiplied(offset * direction)) for direction in (-1, 1)]
            left, right, joined = ([BRepClass_FaceClassifier(face, p, 1e-11).State() for p in samples]
                                   for face in (a, b, merged))
            if set(left) != {TopAbs_IN, TopAbs_OUT} or set(right) != {TopAbs_IN, TopAbs_OUT}:
                continue
            if left == right or joined != [TopAbs_IN, TopAbs_IN]:
                raise BoundaryError("The original coedges do not separate complementary material domains.")
            checks += len(samples)
            break
        else:
            raise BoundaryError("Both original material domains could not be resolved around their common seam.")
    return checks


def _preserved_stock(before, after, receipt):
    if (not after.report["standard"] or before.edge_map is None or after.edge_map is None
            or after.report["transportIssues"] or after.report["toleranceIncreases"] or after.report["displacedTraces"]
            or after.report["unattributedFaceIndices"]):
        return False
    known = {row["edgeIndex"] for row in before.failures}
    removed = receipt["removedInternalEdgeIndex"]
    remapped = {receipt["edgeIndexMap"][i] for i in known - {removed}}
    observed = {row["edgeIndex"] for row in after.failures}
    previous_faces = {receipt["faceIndexMap"][i] for i in before.report["failedFaceIndices"]}
    return (removed in known and len(after.failures) < len(before.failures) and observed <= remapped
            and set(after.report["failedFaceIndices"]) <= previous_faces)


def recover_postcut_internal_seams(shape, snapshot, protected, measure, body_index):
    """Independently qualify each changed union without loosening the whole-solid gate."""
    protected = set(protected)
    accepted, refused = [], []
    attempt = 0
    while snapshot.edge_map is not None and not snapshot.clear:
        faces = indexed(shape, TopAbs_FACE)
        moved = False
        for row in snapshot.failures:
            pair = row["incidentFaceIndices"]
            if len(pair) != 2 or protected.intersection(pair):
                continue
            left, right = (TopoDS.Face(faces.FindKey(i)) for i in pair)
            if not same_finite_spline_support(left, right):
                continue
            attempt += 1
            try:
                candidate, receipt = merge_coincident_support_faces(shape, pair)
                if receipt["removedInternalEdgeIndex"] != row["edgeIndex"]:
                    raise BoundaryError("The measured relation is not the proposed internal seam.")
                receipt["complementaryOccupancyChecks"] = _partition_sides(shape, candidate, receipt)
                mapping = receipt["faceIndexMap"]
                mapped_locks = {mapping[i] for i in protected}
                fresh = measure(candidate, f"{STRATEGY}-{attempt}", mapped_locks)
                if not _preserved_stock(snapshot, fresh, receipt):
                    raise BoundaryError("The independent STEP receiver did not preserve all remaining original boundaries.")
                footprint, blocked = verify_protected_representation(
                    candidate, candidate, fresh, [mapping[pair[0]]])
                if blocked or len(footprint) != 1:
                    raise BoundaryError("The fresh merged face did not retain all outer world coedges and occupied sides.")
            except NATIVE_ERRORS as error:
                refused.append({"strategy": STRATEGY, "sourceEdgeIndex": row["edgeIndex"],
                                "reason": str(error) or type(error).__name__})
                continue
            summary = {key: value for key, value in receipt.items() if key not in ("edgeIndexMap", "faceIndexMap")}
            summary["candidateFaceIndex"] = mapping[pair[0]]
            summary["freshPerimeterProof"] = footprint[0]
            accepted.append({"strategy": STRATEGY, "stock": fresh.report, "edit": summary})
            shape, snapshot, protected = candidate, fresh, mapped_locks
            progress("reconstruction-postcut-stock", bodyIndex=body_index, remainingMeasuredEdges=len(fresh.failures),
                     method=STRATEGY, removedInternalEdgeIndex=row["edgeIndex"])
            moved = True
            break
        if not moved:
            break
    return shape, snapshot, accepted, refused
