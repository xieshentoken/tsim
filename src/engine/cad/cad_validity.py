"""Scoped validity evidence from the native STEP representation, in millimetres."""
import math

import OCP
from OCP.Adaptor3d import Adaptor3d_CurveOnSurface
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepCheck import BRepCheck_Analyzer, BRepCheck_Edge
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
from OCP.GeomLib import GeomLib_CheckCurveOnSurface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopExp import TopExp
from OCP.collections import IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher
from OCP.TopoDS import TopoDS

from assembly_step import bounds, gmsh_inventory, inventory, metrics, read_step, same_metrics, subshapes
from geometry_diagnostics import source_info
from worker_progress import progress
from analytic_support_evidence import measure_support_distance

ANALYSIS_VERSION = 1
MAX_BODIES = 8
MAX_FACES = 2048
MAX_RELATIONS = 8192
MAX_ISSUES = 2048
MAX_PCURVE_RELATIONS = 16
NO_ERROR = "BRepCheck_NoError"
CURVE_FAILURES = {"BRepCheck_InvalidCurveOnSurface", "BRepCheck_InvalidSameParameterFlag"}


class CadValidityError(ValueError):
    def __init__(self, message, evidence):
        super().__init__(message)
        self.geometry_details = {"cadValidity": evidence}


def analyzer(shape, exact):
    return BRepCheck_Analyzer(shape, True, False, exact)


def selected_occurrences(formal, names, instances, records, indices):
    """A unique label can locate an occurrence for diagnosis, never for editing."""
    selected = []
    for index in indices:
        matches = [i for i, row in enumerate(records) if same_metrics(formal[index], row, gmsh=True)]
        identity = "geometry"
        if len(matches) != 1:
            matches = [i for i, instance in enumerate(instances) if instance.path[-1].split(": ", 1)[-1] == names[index]]
            identity = "label-only"
        if len(matches) != 1:
            raise ValueError("Source XDE/Gmsh reconciliation: ambiguous identities for the selected bodies.")
        selected.append((matches[0], identity))
    if len({i for i, _ in selected}) != len(indices):
        raise ValueError("Two selected source bodies map to the same XDE occurrence.")
    return selected


def indexed(shape, kind):
    result = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
    TopExp.MapShapes_s(shape, kind, result)
    return result


def status_codes(values):
    return [str(code).split(".")[-1] for code in values if str(code).split(".")[-1] != NO_ERROR]


def geometry_kind(adaptor):
    return str(adaptor.GetType()).split(".")[-1].removeprefix("GeomAbs_")


def curve_deviation(edge, face):
    """Numerical maximum reported by OCCT for equal-range, equal-parameter curves."""
    if not BRep_Tool.SameRange_s(edge) or not BRep_Tool.SameParameter_s(edge) or BRep_Tool.Degenerated_s(edge):
        return None
    try:
        curve = BRepAdaptor_Curve(edge)
        pcurve = BRepAdaptor_Curve2d(edge, face)
        if (not curve.Is3DCurve() or (curve.FirstParameter(), curve.LastParameter()) !=
                (pcurve.FirstParameter(), pcurve.LastParameter())):
            return None
        surface = BRepAdaptor_Surface(face, False)
        check = GeomLib_CheckCurveOnSurface(curve)
        check.Perform(Adaptor3d_CurveOnSurface(pcurve, surface))
        if not check.IsDone() or check.ErrorStatus() != 0:
            return None
        parameter, distance = check.MaxParameter(), check.MaxDistance()
        if (not math.isfinite(distance) or distance < 0 or
                not curve.FirstParameter() <= parameter <= curve.LastParameter()):
            return None
        point = curve.Value(parameter)
        witness = surface.Value(*pcurve.Value(parameter).Coord()).Distance(point)
        if not math.isfinite(witness) or not math.isclose(witness, distance, abs_tol=1e-12, rel_tol=1e-6):
            return None
        result = {"method": "occt-curve-on-surface", "maxDeviationMm": distance,
                  "parameter": parameter, "pointMm": point.Coord()}
        # These distances are to the unrestricted support. Above tolerance, even
        # the untrimmed surface has no admissible point on the shared 3D edge.
        if surface.GetType() == GeomAbs_Plane:
            result["supportDistanceAtWitnessMm"] = surface.Plane().Distance(point)
        elif surface.GetType() == GeomAbs_Cylinder:
            cylinder = surface.Cylinder()
            axis = cylinder.Axis()
            origin, direction = axis.Location().Coord(), axis.Direction().Coord()
            vector = [a - b for a, b in zip(point.Coord(), origin)]
            along = math.fsum(a * b for a, b in zip(vector, direction))
            radial = math.hypot(*(a - along * b for a, b in zip(vector, direction)))
            result["supportDistanceAtWitnessMm"] = abs(radial - cylinder.Radius())
        if not all(math.isfinite(x) for x in (*result["pointMm"], result.get("supportDistanceAtWitnessMm", 0))):
            return None
        return result
    except (TypeError, RuntimeError):
        return None


def relation(edge, face, native_status):
    seam = BRep_Tool.IsClosed_s(edge, face)
    directions = (edge, TopoDS.Edge(edge.Reversed())) if seam else (edge,)
    tolerance = BRep_Tool.Tolerance_s(edge)
    data = []
    for direction in directions:
        measurement = curve_deviation(direction, face)
        if measurement is not None:
            data.append(measurement)
    deviation = max(data, key=lambda row: row["maxDeviationMm"], default=None)
    if native_status:
        check = BRepCheck_Edge(edge)
        check.SetExactMethod(True)
        check.InContext(face)
        codes = status_codes(check.StatusOnShape(face)) if check.IsStatusOnShape(face) else []
    else:
        codes = (["curve-on-surface-tolerance-exceeded"]
                 if deviation is not None and deviation["maxDeviationMm"] > tolerance else [])
    return codes, deviation, seam, tolerance, len(data) == len(directions)


def policy(identity, standard, exact, faces, complete):
    if exact and standard:
        return {"status": "valid", "reason": "Both native validity modes passed."}
    if any((e["analyticSupport"]["lowerBoundMm"] > e["toleranceMm"] if "analyticSupport" in e else
            e.get("deviation", {}).get("supportDistanceAtWitnessMm", 0) > e["toleranceMm"] + 1e-12)
           for face in faces for e in face["edges"]):
        return {"status": "requires_reconstruction", "reason": "A measured point on a shared 3D edge lies beyond its native tolerance from the untrimmed support surface. Rebuilding the face or common edge is required at that point."}
    if not standard:
        return {"status": "review_required", "reason": "Standard native validity failed. The supported pcurve projection requires standard validity before editing."}
    if identity != "geometry" or not complete:
        return {"status": "review_required", "reason": "Repair needs independently matched occurrences and complete scoped evidence."}
    if sum(len(face["edges"]) for face in faces) > MAX_PCURVE_RELATIONS:
        return {"status": "review_required", "reason": f"The selected body exceeds the {MAX_PCURVE_RELATIONS}-relationship pcurve repair limit."}
    if not faces or any(not row["edges"] or row["surfaceKind"] not in ("Plane", "Cylinder") or
                        any(edge["seam"] or not edge["sameParameter"] or not edge["sameRange"] or
                            edge["curveKind"] not in ("Line", "Circle") or
                            edge.get("deviation", {}).get("maxDeviationMm", 0) <= edge["toleranceMm"] or
                            set(edge["statuses"]) - (CURVE_FAILURES | {"curve-on-surface-tolerance-exceeded"})
                            for edge in row["edges"]) for row in faces):
        return {"status": "review_required", "reason": "The observed relationships need a native CAD review. The supported pcurve projection cannot establish preservation for this topology or surface."}
    return {"status": "pcurve_reprojection_possible", "reason": "The measured failures qualify for a bounded projection attempt. Native validity and STEP exchange must independently accept the result."}


def edge_curve_kind(edge):
    try:
        curve = BRepAdaptor_Curve(edge)
        return geometry_kind(curve) if curve.Is3DCurve() else "Unavailable"
    except (TypeError, RuntimeError):
        return "Unavailable"


def diagnostic_bounds(shape, reasons):
    try:
        return bounds(shape)
    except (ValueError, RuntimeError, TypeError):
        reasons.add("unavailable-bounds")
        return None


def inspect_body(shape, identity, budget, checks=None):
    standard, exact = checks if checks is not None else (analyzer(shape, False), analyzer(shape, True))
    standard_valid, exact_valid = standard.IsValid(), exact.IsValid()
    faces = indexed(shape, TopAbs_FACE)
    edges = indexed(shape, TopAbs_EDGE)
    rows = []
    reasons = set()
    failed_count = 0
    scanned_relations = 0
    native_status = True
    # OCP 8.0.1.1 does not expose this native status-list return type.
    try:
        status_codes(exact.Result(shape).Status())
    except (TypeError, RuntimeError, IndexError):
        native_status = False
    if not (standard_valid and exact_valid):
        unexplained = 0
        for face_index in range(1, faces.Size() + 1):
            if budget["faces"] == 0:
                reasons.add("face-limit")
                break
            budget["faces"] -= 1
            face = TopoDS.Face(faces.FindKey(face_index))
            face_standard, face_exact = standard.IsValid(face), exact.IsValid(face)
            if face_exact and face_standard:
                continue
            failed_count += 1
            status = status_codes(exact.Result(face).Status()) if native_status else []
            face_edges = []
            unknown = False
            for item in subshapes(face, TopAbs_EDGE):
                if budget["relations"] == 0 or budget["issues"] == 0:
                    reasons.add("edge-face-limit")
                    break
                budget["relations"] -= 1
                scanned_relations += 1
                edge = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
                codes, deviation, seam, tolerance, measured = relation(edge, face, native_status)
                if not measured and (codes or not native_status) and not BRep_Tool.Degenerated_s(edge):
                    unknown = True
                if not codes:
                    continue
                budget["issues"] -= 1
                support, support_error = None, None
                try:
                    support = measure_support_distance(edge, face, tolerance,
                        legacy_parameter=deviation["parameter"] if deviation else None)
                except (TypeError, RuntimeError, ValueError, OverflowError) as error:
                    support_error = (f"{type(error).__name__}: {error}" or "Native support witness unavailable")[:512]
                face_edges.append({"edgeIndex": edges.FindIndex(edge), "statuses": codes, "toleranceMm": tolerance,
                                   "boundsMm": diagnostic_bounds(edge, reasons), "seam": seam,
                                   "curveKind": edge_curve_kind(edge),
                                   "sameParameter": BRep_Tool.SameParameter_s(edge), "sameRange": BRep_Tool.SameRange_s(edge),
                                   **({"deviation": deviation} if deviation is not None else {}),
                                   **({"analyticSupport": support} if support is not None else {}),
                                   **({"analyticSupportUnavailableReason": support_error} if support_error else {})})
            if unknown or not face_edges:
                unexplained += 1
            rows.append({"faceIndex": face_index, "standard": face_standard, "exact": face_exact,
                         "statuses": status, "surfaceKind": geometry_kind(BRepAdaptor_Surface(face)),
                         "toleranceMm": BRep_Tool.Tolerance_s(face), "boundsMm": diagnostic_bounds(face, reasons),
                         "edges": face_edges})
        if unexplained or not failed_count:
            reasons.add("unattributed-native-failure")
    return {"standard": standard_valid, "exact": exact_valid,
            "nativeStatusCodesAvailable": native_status, "faceCount": faces.Size(), "edgeCount": edges.Size(),
            "failedFacesObserved": failed_count, "relationsScanned": scanned_relations,
            "coverage": {"complete": not reasons, "reasons": sorted(reasons)},
            "policy": policy(identity, standard_valid, exact_valid, rows, not reasons), "faces": rows}


def diagnose_loaded(source, names, formal, instances, selected, indices, checks=None):
    budget = {"faces": MAX_FACES, "relations": MAX_RELATIONS, "issues": MAX_ISSUES}
    result = []
    for offset, (index, (position, identity)) in enumerate(zip(indices, selected)):
        instance = instances[position]
        progress("cad-validity-detail", bodyIndex=index, completedBodies=offset, requestedBodies=len(indices))
        details = inspect_body(instance.shape, identity, budget, checks[offset] if checks else None)
        result.append({"bodyIndex": index, "name": names[index], "instancePath": instance.path, "identity": identity,
                       "signedVolumeMm3": formal[index].volume, **details})
    reasons = sorted({reason for body in result for reason in body["coverage"]["reasons"]})
    return {"schemaVersion": 1, "analysisVersion": ANALYSIS_VERSION, "source": source, "lengthUnit": "mm",
            "reference": "xde-occurrence-face-edge-1-based", "kernelVersion": OCP.__version__,
            "coverageScope": "selected-bodies",
            "coverage": {"complete": not reasons, "reasons": reasons},
            "assemblyBodyCount": len(formal), "bodies": result}


def require_source(path, source_sha, length_unit):
    source = source_info(path, length_unit)
    if source["sha256"] != source_sha:
        raise ValueError("The STEP changed since it was identified. Inspect it again.")
    if source["lengthUnit"] != "mm":
        raise ValueError("Native CAD validity inspection requires a STEP with millimetre length units.")
    return source


def diagnose(job, gmsh, load, length_unit):
    path, indices = job["file"], job["bodyIndices"]
    if (not isinstance(indices, list) or not 0 < len(indices) <= MAX_BODIES or
            any(type(i) is not int or i < 0 for i in indices) or len(set(indices)) != len(indices)):
        raise ValueError(f"Select one to {MAX_BODIES} distinct source body indices.")
    progress("cad-validity-source")
    source = require_source(path, job["sourceSha256"], length_unit)
    gmsh.option.setNumber("General.NumThreads", 1)
    names, formal = gmsh_inventory(gmsh, path, load)
    if max(indices) >= len(formal):
        raise ValueError(f"A selected index is outside the {len(formal)} imported STEP bodies.")
    progress("cad-validity-xde", bodyCount=len(formal))
    doc = read_step(path)
    _, instances, _ = inventory(doc)
    records = [metrics(instance.shape) for instance in instances]
    selected = selected_occurrences(formal, names, instances, records, indices)
    result = diagnose_loaded(source, names, formal, instances, selected, indices)
    if "smallFeatureMm" in job:
        from cad_topology_scan import scan
        limit = job["smallFeatureMm"]
        if type(limit) not in (int, float) or not math.isfinite(limit) or not 0 < limit <= 10:
            raise ValueError("The small-feature threshold must be greater than 0 and at most 10 mm.")
        for body, (position, _) in zip(result["bodies"], selected):
            body["topology"] = scan(instances[position].shape, limit)
    if job.get("includeDisplayFaces") is True:
        from cad_validity_preview import face_triangles
        remaining, attempts = 10800, 12
        for body, (position, identity) in zip(result["bodies"], selected):
            if identity != "geometry" or not body["faces"]:
                continue
            faces = indexed(instances[position].shape, TopAbs_FACE)
            for row in body["faces"]:
                if attempts <= 0 or remaining < 9:
                    break
                attempts -= 1
                points = face_triangles(faces.FindKey(row["faceIndex"]), row["boundsMm"], remaining)
                if points:
                    row["displayTrianglesMm"] = points
                    remaining -= len(points)
            if attempts <= 0 or remaining < 9:
                break
    if job.get("compareDefaultStep") is True:
        from cad_default_step import compare_default_step
        result["defaultStepComparison"] = compare_default_step(result, instances, selected, job.get("comparisonDirectory"))
    if require_source(path, job["sourceSha256"], length_unit) != source:
        raise ValueError("The STEP source changed during native validity inspection.")
    return result
