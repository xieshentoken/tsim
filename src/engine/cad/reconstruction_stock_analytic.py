"""Batch compatible stock-sensitive coedges on native spline/analytic support pairs."""

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Torus
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_step import subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer, indexed
from reconstruction_analytic_boundary import fit_analytic_boundary
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim
from reconstruction_paired_support import fit_paired_terminal_support
from reconstruction_support_domain import migrate_trim_support


_ANALYTIC_KINDS = {GeomAbs_Plane, GeomAbs_Cone, GeomAbs_Torus}


def analytic_stock_rows(shape, rows):
    """Select measured edges with one genuine finite spline and one analytic support."""
    faces = indexed(shape, TopAbs_FACE)
    kinds = {}
    for row in rows:
        if len(row["incidentFaceIndices"]) != 2:
            continue
        for i in row["incidentFaceIndices"]:
            if i not in kinds:
                kinds[i] = BRepAdaptor_Surface(TopoDS.Face(faces.FindKey(i))).GetType()
        family = {kinds[i] for i in row["incidentFaceIndices"]}
        if GeomAbs_BSplineSurface in family and family.intersection(_ANALYTIC_KINDS):
            yield row


def analytic_boundary_batch(source, rows, excluded):
    """Prepare independently converged guides in one copy and native validation."""
    shape, _ = topology_copy(source)
    faces, edges, vertices = [indexed(shape, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    constrained_vertices = {vertices.FindIndex(v) for i in excluded
                            for v in subshapes(faces.FindKey(i), TopAbs_VERTEX)}
    affected, planned, rejected = set(), [], []
    for row in rows:
        face_ids = tuple(row["incidentFaceIndices"])
        if set(face_ids).intersection(excluded | affected):
            continue
        i = row["edgeIndex"]
        edge = TopoDS.Edge(edges.FindKey(i).Oriented(TopAbs_FORWARD))
        anchors = {vertices.FindIndex(v) for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))}
        if len(anchors) != 2 or anchors.intersection(constrained_vertices | {0}):
            continue
        trims = [Trim.from_face(j, edge, TopoDS.Face(faces.FindKey(j))) for j in face_ids]
        try:
            boundary, proof = fit_analytic_boundary(edge, trims)
        except NATIVE_ERRORS as error:
            rejected.append({"edgeIndex": i, "reason": str(error) or type(error).__name__})
            continue
        planned.append((i, edge, trims, boundary, proof))
        affected.update(face_ids)
        constrained_vertices.update(anchors)
    if not planned:
        raise BoundaryError("The measured spline and analytic supports have no certified disjoint branch fit.")

    builder = BRep_Builder()
    evidence = []
    for i, edge, trims, boundary, proof in planned:
        continuation = proof.get("continuedSupport")
        if continuation:
            target, = [trim for trim in trims if trim.face_index == continuation["faceIndex"]]
            proof["continuedSupport"] = migrate_trim_support(builder, target, continuation["continuedDomain"])
        first, last = BRep_Tool.Range_s(edge)
        builder.UpdateEdge(edge, boundary.curve, TopLoc_Location(), 0.)
        builder.Range(edge, first, last, True)
        for trim, matched in zip(trims, boundary.trims):
            builder.UpdateEdge(edge, matched.curve, trim.face, 0.)
            builder.Range(edge, trim.face, first, last)
        evidence.append({"edgeIndex": i, "incidentFaceIndices": [trim.face_index for trim in trims], **proof})
    if not all(analyzer(shape, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("The synchronized spline and analytic supports did not close the original native shell.")
    original = [subshapes(source, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    for index, (kind, cast) in enumerate(((TopAbs_FACE, TopoDS.Face),
                                          (TopAbs_EDGE, TopoDS.Edge), (TopAbs_VERTEX, TopoDS.Vertex))):
        observed = subshapes(shape, kind)
        if any(BRep_Tool.Tolerance_s(cast(before)) != BRep_Tool.Tolerance_s(cast(after))
               for before, after in zip(original[index], observed)):
            raise BoundaryError("A synchronized analytic coedge changed its native entity budget.")
    return shape, {"method": "stock-native-spline-analytic-batch",
        "faceIndexMap": {i: i for i in range(1, faces.Extent() + 1)},
        "edgeIndexMap": {i: i for i in range(1, edges.Extent() + 1)},
        "vertexIndexMap": {i: i for i in range(1, vertices.Extent() + 1)},
        "affectedFaceIndicesBefore": sorted(affected), "nativeProof": evidence, "skipped": rejected,
        "regeneratedEdgeIndices": [record["edgeIndex"] for record in evidence]}


_PAIRED_ANALYTIC_KINDS = {GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Torus}


def _paired_terminal_targets(shape, rows, excluded):
    edges, faces = [indexed(shape, kind) for kind in (TopAbs_EDGE, TopAbs_FACE)]
    members = {}
    for row in rows:
        ids = row["incidentFaceIndices"]
        if len(ids) != 2 or excluded.intersection(ids):
            continue
        neighboring = [TopoDS.Face(faces.FindKey(i)) for i in ids]
        kinds = [BRepAdaptor_Surface(face, False).GetType() for face in neighboring]
        if GeomAbs_BSplineSurface not in kinds:
            continue
        spline = kinds.index(GeomAbs_BSplineSurface)
        if kinds[1 - spline] not in _PAIRED_ANALYTIC_KINDS:
            continue
        edge = TopoDS.Edge(edges.FindKey(row["edgeIndex"]))
        face = neighboring[spline]
        if BRep_Tool.IsClosed_s(edge, face):
            continue
        support = BRep_Tool.Surface_s(face)
        low, high = support.Bounds()[2:]
        v0, v1 = BRepTools.UVBounds_s(face, edge)[2:]
        per_end = [max(abs(v0 - bound), abs(v1 - bound)) for bound in (low, high)]
        side = min(range(2), key=per_end.__getitem__)
        if per_end[side] > 2e-10:
            continue
        members.setdefault(ids[spline], {}).setdefault(side, []).append(row)
    return [(face, sides[0][0], sides[1][0]) for face, sides in members.items()
            if 0 in sides and 1 in sides and len(sides[0]) == len(sides[1]) == 1]


def paired_terminal_stock_rows(shape, rows, excluded):
    """Keep each two-sided support target together before bounding a stock batch."""
    return [row for _, first, second in _paired_terminal_targets(shape, rows, excluded) for row in (first, second)]


def paired_terminal_stock_batch(source, rows, excluded):
    """Rebuild disjoint paired supports once under the original analytic coedges."""
    edges, faces, vertices = [indexed(source, kind) for kind in (TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX)]
    constrained_vertices = {vertices.FindIndex(v) for i in excluded
                            for v in subshapes(faces.FindKey(i), TopAbs_VERTEX)}
    candidate, affected, operations, rejected = source, set(), [], []
    for face_index, first, second in _paired_terminal_targets(source, rows, excluded):
        touched_faces = {*first["incidentFaceIndices"], *second["incidentFaceIndices"]}
        if touched_faces.intersection(affected):
            continue
        targets = (first["edgeIndex"], second["edgeIndex"])
        native_edges = [TopoDS.Edge(edges.FindKey(i)) for i in targets]
        anchors = {vertices.FindIndex(v) for edge in native_edges
                    for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))}
        if len(anchors) != 4 or anchors.intersection(constrained_vertices | {0}):
            continue
        try:
            changed, proof = fit_paired_terminal_support(candidate, face_index, targets)
        except NATIVE_ERRORS as error:
            rejected.append({"sourceFaceIndex": face_index, "sourceEdgeIndices": targets,
                             "reason": str(error) or type(error).__name__})
            continue
        candidate = changed
        operations.append({"sourceFaceIndex": face_index, **proof})
        affected.update(touched_faces)
        constrained_vertices.update(anchors)
    if not operations:
        raise BoundaryError("No opposing native support pair can retain both measured analytic coedges.")
    return candidate, {"method": "stock-paired-terminal-support-batch",
        "faceIndexMap": {i: i for i in range(1, faces.Extent() + 1)},
        "edgeIndexMap": {i: i for i in range(1, edges.Extent() + 1)},
        "vertexIndexMap": {i: i for i in range(1, vertices.Extent() + 1)},
        "affectedFaceIndicesBefore": sorted(affected), "nativeSupportEdits": operations, "skipped": rejected,
        "regeneratedEdgeIndices": [i for operation in operations for i in operation["regeneratedEdgeIndices"]]}
