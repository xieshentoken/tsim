"""Inspect an original shared edge and its native wire uses without editing the STEP."""
import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAPI import GeomAPI_IntSS, GeomAPI_ProjectPointOnCurve, GeomAPI_ProjectPointOnSurf
from OCP.ShapeAnalysis import ShapeAnalysis_Wire
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_WIRE
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS

from assembly_step import bounds, gmsh_inventory, inventory, metrics, read_step, subshapes
from cad_validity import analyzer, geometry_kind, indexed, relation, require_source, selected_occurrences
from local_overlap import as_window
from reconstruction_curves import edge_range, interval_samples
from worker_progress import progress


NATIVE_ERRORS = (ValueError, RuntimeError, TypeError, Standard_Failure)


def _support_distances(edge, face, witness):
    guide, first, last = edge_range(edge)
    surface = BRep_Tool.Surface_s(face)
    parameters = interval_samples(first, last, 33)
    if witness:
        parameters.append(witness["parameter"])
    distances = []
    for t in parameters:
        projection = GeomAPI_ProjectPointOnSurf(guide.Value(t), surface)
        if projection.NbPoints() < 1:
            return None
        distance = projection.LowerDistance()
        if not math.isfinite(distance):
            return None
        distances.append((distance, t))
    maximum, parameter = max(distances)
    return {"samples": len(distances), "maxDistanceMm": maximum, "pointMm": list(guide.Value(parameter).Coord())}


def _face_use(index, raw, edge, edges, exact):
    face = TopoDS.Face(raw)
    codes, measured, seam, tolerance, complete = relation(edge, face, False)
    uses = []
    for item in subshapes(face, TopAbs_WIRE):
        members = subshapes(item, TopAbs_EDGE)
        if not any(edge.IsSame(member) for member in members):
            continue
        indices = [edges.FindIndex(member) for member in members]
        checked = "unavailable"
        try:
            wire = ShapeAnalysis_Wire(TopoDS.Wire(item), face, tolerance)
            checked = "detected" if wire.CheckSelfIntersection() else "not_detected_in_checked_edges"
        except NATIVE_ERRORS:
            pass
        uses.append({"edgeIndices": indices, "adjacentWireIntersection": checked})
    result = {"faceIndex": index, "surfaceKind": geometry_kind(BRepAdaptor_Surface(face, False)),
              "exact": exact.IsValid(face), "seam": seam, "statuses": codes, "complete": complete,
              "wires": uses}
    if measured:
        result["curveOnSurface"] = measured
    try:
        support = _support_distances(edge, face, measured)
        if support:
            result["supportSamples"] = support
    except NATIVE_ERRORS:
        pass
    return result


def _common_support(edge, left, right, tolerance):
    """Look for intersection branches close to both endpoints and the sampled original guide."""
    unavailable = {"status": "unavailable", "reason": "The native support intersection did not return a bounded result."}
    try:
        intersection = GeomAPI_IntSS(BRep_Tool.Surface_s(left), BRep_Tool.Surface_s(right), min(tolerance / 10, 1e-6))
        if not intersection.IsDone() or intersection.NbLines() > 32:
            return unavailable
        guide, first, last = edge_range(edge)
        points = [guide.Value(t) for t in interval_samples(first, last, 17)]
        retained = []
        for i in range(1, intersection.NbLines() + 1):
            line = intersection.Line(i)
            distances = []
            for point in points:
                projection = GeomAPI_ProjectPointOnCurve(point, line)
                if not projection.NbPoints() or not math.isfinite(projection.LowerDistance()):
                    return unavailable
                distances.append(projection.LowerDistance())
                if distances[-1] > tolerance:
                    break
            if len(distances) == len(points) and max(distances) <= tolerance:
                retained.append({"branchIndex": i, "maxDistanceMm": max(distances)})
        return {"status": "measured", "totalCurves": intersection.NbLines(), "samples": len(points), "nearOriginal": retained}
    except NATIVE_ERRORS:
        return unavailable


def measure(job, gmsh, load, length_unit):
    path, index = job["file"], job["bodyIndex"]
    source = require_source(path, job["sourceSha256"], length_unit)
    progress("local-boundary-source", bodyIndex=index)
    names, formal = gmsh_inventory(gmsh, path, load)
    if index >= len(formal):
        raise ValueError("The requested occurrence is outside the STEP.")
    _, instances, _ = inventory(read_step(path))
    (position, identity), = selected_occurrences(formal, names, instances, [metrics(item.shape) for item in instances], [index])
    native = instances[position]
    edges = indexed(native.shape, TopAbs_EDGE)
    faces = subshapes(native.shape, TopAbs_FACE)
    ordinary, exact = analyzer(native.shape, False), analyzer(native.shape, True)
    result = []
    for edge_index in job["edgeIndices"]:
        if not 1 <= edge_index <= edges.Size():
            raise ValueError(f"Native edge {edge_index} is outside body {index}.")
        progress("local-boundary-trim", bodyIndex=index, edgeIndex=edge_index)
        edge = TopoDS.Edge(edges.FindKey(edge_index).Oriented(TopAbs_FORWARD))
        adjacent = [(i, face) for i, face in enumerate(faces, 1)
                    if any(edge.IsSame(item) for item in subshapes(face, TopAbs_EDGE))]
        incident = [_face_use(i, face, edge, edges, exact) for i, face in adjacent]
        vertices = TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)
        tolerance = BRep_Tool.Tolerance_s(edge)
        unresolved = any(not face["complete"] or face["seam"] for face in incident)
        both_fail = len(incident) == 2 and all(
            face.get("curveOnSurface", {}).get("maxDeviationMm", -1) > tolerance for face in incident)
        takes_pair = not unresolved and both_fail and ordinary.IsValid()
        row = {"edgeIndex": edge_index, "toleranceMm": tolerance, "boundsMm": as_window(bounds(edge)),
               "endpointsMm": [list(BRep_Tool.Pnt_s(vertex).Coord()) for vertex in vertices if not vertex.IsNull()],
               "incidentFaces": incident, "pairedTrimTrialSupported": takes_pair}
        if job.get("assessCommon"):
            progress("local-boundary-support-intersection", bodyIndex=index, edgeIndex=edge_index)
            row["commonSupport"] = (_common_support(edge, *(TopoDS.Face(face) for _, face in adjacent), tolerance)
                                    if len(adjacent) == 2 and not unresolved else
                                    {"status": "unavailable", "reason": "The edge lacks two independently measured non-seam coedges."})
        result.append(row)
    if require_source(path, job["sourceSha256"], length_unit) != source:
        raise ValueError("The STEP changed during the shared-edge measurement.")
    return {"schemaVersion": 1, "source": source, "bodyIndex": index, "cadName": names[index],
            "instancePath": list(native.path), "identity": identity, "standard": ordinary.IsValid(),
            "exact": exact.IsValid(), "edges": result}
