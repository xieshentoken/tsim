"""Recover the real boundary of a physically extended edge stored as a point."""

from dataclasses import dataclass
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.BRepTools import BRepTools, BRepTools_ReShape, BRepTools_WireExplorer
from OCP.Geom import Geom_BSplineCurve, Geom_BSplineSurface
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SHELL, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape, TopoDS_Shell, TopoDS_Solid, TopoDS_Vertex
from OCP.gp import gp_Vec

from assembly_step import subshapes
from cad_reconstruction import same_support, topology_copy
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim, edge_range, fit_trim, interval_samples
from reconstruction_reference_strip import interpolate_strip_samples, make_strip_wire
from reconstruction_stock_inspection import edge_correspondence, vertex_correspondence
from reconstruction_surfaces import coefficients, corrections, knots


def _require(test, message):
    if not test:
        raise BoundaryError(message)


def _forward(shape):
    return TopoDS.Edge(shape.Oriented(TopAbs_FORWARD))


def _ends(edge):
    return TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)


def _ring(face):
    forward = TopoDS.Face(face.Oriented(TopAbs_FORWARD))
    wire = BRepTools.OuterWire_s(forward)
    cursor = BRepTools_WireExplorer(wire,forward)
    ordered = []
    while cursor.More():
        ordered.append(cursor.Current())
        cursor.Next()
    _require(len(ordered) == len(subshapes(face,TopAbs_EDGE)),
             "The point-corner footprint has an ambiguous original wire.")
    return ordered


def _pcurve(edge,face):
    lo, hi = BRep_Tool.Range_s(edge,face)
    pc = BRep_Tool.CurveOnSurface_s(edge,face,lo,hi)
    _require(pc is not None,"The point-corner footprint lacks its original trim.")
    return pc,lo,hi


@dataclass(frozen=True)
class PointCorner:
    face: int
    point_edge: int
    cap_ends: tuple[int, int]
    outside_faces: tuple[int, int]
    shared_runs: tuple[int, int]
    retained_face: int


def point_corners(shape: TopoDS_Shape, protected: set[int]):
    edges, faces = indexed(shape,TopAbs_EDGE), indexed(shape,TopAbs_FACE)
    graph = {}
    for i,item in enumerate(subshapes(shape,TopAbs_FACE),1):
        for edge in subshapes(item,TopAbs_EDGE):
            graph.setdefault(edges.FindIndex(edge),set()).add(i)
    for i,item in enumerate(subshapes(shape,TopAbs_FACE),1):
        if i in protected:
            continue
        face = TopoDS.Face(item)
        pieces = subshapes(face,TopAbs_EDGE)
        if len(pieces)!=3 or not isinstance(BRep_Tool.Surface_s(face),Geom_BSplineSurface):
            continue
        if sum(BRep_Tool.Degenerated_s(TopoDS.Edge(edge)) for edge in pieces)!=1:
            continue
        try:
            ring = _ring(face)
            n, = [j for j,edge in enumerate(ring) if BRep_Tool.Degenerated_s(edge)]
            point = ring[n]
            lead, trail = (_forward(ring[(n+idx)%3]) for idx in (1,-1))
            if point.Orientation()!=TopAbs_FORWARD or not _ends(lead)[1].IsSame(_ends(trail)[0]):
                continue
            vertex = _ends(lead)[1]
            if any(not anchor.IsSame(vertex) for anchor in _ends(point)):
                continue
            pc,lo,hi = _pcurve(point,face)
            support = BRep_Tool.Surface_s(face)
            p0,p1 = [support.Value(*pc.Value(t).Coord()) for t in (lo,hi)]
            if p0.Distance(p1)<=BRep_Tool.Tolerance_s(point):
                continue
            sides, runs, receivers = [], [], []
            for edge in (lead,trail):
                adjacent = graph[edges.FindIndex(edge)]-{i}
                _require(len(adjacent)==1,"The coedge at the point corner is ambiguous.")
                side, = adjacent
                side_face = TopoDS.Face(faces.FindKey(side))
                choices = [edges.FindIndex(other) for other in subshapes(side_face,TopAbs_EDGE)
                           if not other.IsSame(edge) and any(v.IsSame(vertex) for v in _ends(_forward(other)))]
                _require(len(choices)==1,"The observed corner does not have a unique exterior guide.")
                side_edge, = choices
                sides.append(side);runs.append(side_edge)
                receivers.append(graph[side_edge]-{side})
            common = receivers[0]&receivers[1]
            _require(len(common)==1,"The original point corner lacks two sides on the same retained support.")
            carrier, = common
            if protected.intersection((*sides,carrier)):
                continue
            yield PointCorner(i,edges.FindIndex(point),(edges.FindIndex(lead),edges.FindIndex(trail)),
                              tuple(sides),tuple(runs),carrier)
        except NATIVE_ERRORS:
            continue


def _guide(edge):
    adaptor,lo,hi = edge_range(edge)
    return BRep_Tool.Curve_s(edge,lo,hi),lo,hi


def _shape_bump(curve, original_trim, endpoint, uv, lo,hi,fraction):
    displacement = gp_Vec(curve.Value(lo), endpoint)
    movement = tuple(b-a for a,b in zip(original_trim.Value(lo).Coord(),uv))
    grid = sorted({*interval_samples(lo,hi,513),*interval_samples(lo,lo+fraction*(hi-lo),97),
                  *(curve.Knot(i) for i in range(1,curve.NbKnots()+1) if lo<curve.Knot(i)<hi)})
    stations = [grid[0]]
    for value in grid[1:]:
        if value-stations[-1]>1e-10:
            stations.append(value)
    def envelope(t):
        q = min(1.,max(0.,(t-lo)/(fraction*(hi-lo))))
        return 1.-q**3*(10.+q*(-15.+6.*q))
    points = [curve.Value(t).Translated(displacement.Multiplied(envelope(t))) for t in stations]
    trims = [tuple(a+b*envelope(t) for a,b in zip(original_trim.Value(t).Coord(),movement)) for t in stations]
    return interpolate_strip_samples(stations,points),interpolate_strip_samples(stations,trims,uv=True)


def _locally_move_cap(surface, cap_trim, interval, rails):
    native = surface.Copy()
    u0,u1,v0,v1 = surface.Bounds()
    first,last = [cap_trim.Value(t) for t in interval]
    # These bounds follow the two physical endpoints of the recovered rail.
    _require(max(first.X(),last.X())-min(first.X(),last.X()) <= (u1-u0)*.001
             and first.Y()>last.Y() and v1-first.Y() < .01*(v1-v0),
             "The observed point edge has no compact one-sided terminal support.")
    u_limit = min(u1,max(first.X(),last.X()) + (u1-u0)*.0058)
    v_limit = max(v0,last.Y()-(first.Y()-last.Y())*.013)
    for u in (*interval_samples(u0,u_limit,12)[1:-1],first.X(),last.X(),u_limit):
        native.InsertUKnot(u,1,1e-13)
    for v in (*interval_samples(v_limit,v1,13)[1:-1],v_limit):
        native.InsertVKnot(v,1,1e-13)
    ku = knots(native.NbUKnots(),native.UKnot,native.UMultiplicity)
    kv = knots(native.NbVKnots(),native.VKnot,native.VMultiplicity)
    inside = {(i,j) for i in range(1,native.NbUPoles()+1) for j in range(1,native.NbVPoles()+1)
              if ku[i+native.UDegree()]<=u_limit+1e-13 and kv[j-1]>=v_limit-1e-13}
    observations = []
    for curve,pc,lo,hi in rails:
        for t in interval_samples(lo,hi,129):
            u,v = pc.Value(t).Coord()
            basis = [(key,w) for key,w in coefficients(native,ku,kv,u,v) if key in inside]
            if basis:
                observations.append((basis,gp_Vec(native.Value(u,v),curve.Value(t)).Coord(),1.))
    _require(observations,"The real cap has no localized native support basis.")
    offsets = corrections(observations,1e-4)
    measured = max(math.hypot(*xyz) for _,xyz,_ in observations)
    bound = max(v.Magnitude() for v in offsets.values())
    _require(bound <= 2*measured,"The native support correction grew beyond the measured cap discrepancy.")
    for (i,j),offset in offsets.items():
        native.SetPole(i,j,native.Pole(i,j).Translated(offset))
    exterior = max(native.Value(u,v).Distance(surface.Value(u,v))
                   for u in interval_samples(u0,u1,41) for v in interval_samples(v0,v1,29)
                   if u>=u_limit or v<=v_limit)
    _require(exterior<=1e-9,"The support correction moved the retained cap exterior.")
    return native,{"maxPoleDisplacementMm":bound,"sampledOutsideDisplacementMm":exterior,
                   "compactParametricBounds":(u0,u_limit,v_limit,v1)}


class CornerBuilder:
    def __init__(self):
        self.builder = BRep_Builder()

    def vertex(self, point, limit=1e-7):
        v = TopoDS_Vertex()
        self.builder.MakeVertex(v, point, limit)
        return v

    def make(self,curve,lo,hi,first,last,limit):
        made = BRepBuilderAPI_MakeEdge(curve,first,last,lo,hi)
        _require(made.IsDone(),"The physical corner edge could not retain its exact original anchors.")
        edge = made.Edge()
        self.builder.UpdateEdge(edge,limit)
        return edge

    def trim(self,edge,face,curve,lo,hi):
        self.builder.UpdateEdge(edge,curve,face,0.)
        self.builder.Range(edge,face,lo,hi)
        self.builder.SameRange(edge,True)
        self.builder.SameParameter(edge,True)

    def face(self,original,replacements):
        chain = []
        for edge in _ring(original):
            values = next((replacement for before,replacement in replacements if edge.IsSame(before)),None)
            if values is None:
                chain.append(edge)
            else:
                chain.extend(values if edge.Orientation()==TopAbs_FORWARD else
                             tuple(e.Reversed() for e in reversed(values)))
        copied = TopoDS.Face(original.Oriented(TopAbs_FORWARD).EmptyCopied())
        self.builder.Add(copied,make_strip_wire(self.builder,chain))
        copied.Orientation(original.Orientation())
        return copied


def _improve_trim(corner, edge, face, face_index):
    trim = Trim.from_face(face_index, edge, face)
    adaptor, first, last = edge_range(edge)
    guide = BRep_Tool.Curve_s(edge, first, last)
    corrected = fit_trim(guide, adaptor, trim, first, last, 8.5e-8)
    if not corrected or corrected.curve is None:
        return None
    change = max(trim.surface.Value(*corrected.curve.Value(t).Coord()).Distance(
        trim.surface.Value(*trim.pcurve.Value(t).Coord())) for t in interval_samples(first, last, 513))
    _require(change <= BRep_Tool.Tolerance_s(edge),
             "The recovered pcurve moved beyond the active source edge budget.")
    corner.trim(edge, face, corrected.curve, first, last)
    return {"faceIndex": face_index, "maxSampledTraceChangeMm": change,
            "nativeResidualMm": corrected.distance, "method": corrected.method}


def rebuild_measured_point_corner(source: TopoDS_Shape, definition: PointCorner):
    """Replace a proved false point with its original physical two-segment corner."""
    shape,maps = topology_copy(source)
    edge_index,face_index = indexed(shape,TopAbs_EDGE),indexed(shape,TopAbs_FACE)
    cap,left,right,carrier = [TopoDS.Face(face_index.FindKey(i)) for i in
        (definition.face,*definition.outside_faces,definition.retained_face)]
    point,lower,upper,low_run,high_run = [_forward(edge_index.FindKey(i)) for i in
        (definition.point_edge,*definition.cap_ends,*definition.shared_runs)]
    c0,lo,t0 = _guide(low_run)
    c1,t1,hi = _guide(high_run)
    n0,a0,b0 = _guide(lower)
    n1,a1,b1 = _guide(upper)
    _require(all(isinstance(x,Geom_BSplineCurve) for x in (n0,n1))
             and _ends(low_run)[1].IsSame(_ends(high_run)[0]),
             "The point corner does not have regular anchored continuation curves.")
    anchor = _ends(low_run)[1]
    xyz = BRep_Tool.Pnt_s(anchor)
    _require(max(c0.Value(t0).Distance(xyz),c1.Value(t1).Distance(xyz))<=1e-9,
             "The retained 3D carriers disagree at their original anchor.")
    growth = BRep_Tool.Tolerance_s(anchor)
    upper_pc,_,_ = _pcurve(high_run,right)
    right_support = BRep_Tool.Surface_s(right)
    junctions = (n0.Value(b0),right_support.Value(*upper_pc.Value(t1).Coord()))
    raw_cap = BRep_Tool.Surface_s(cap)
    cap_pc,p0,p1 = _pcurve(point,cap)
    observed = tuple(raw_cap.Value(*cap_pc.Value(t).Coord()) for t in (p1,p0))
    _require(all(p.Distance(q)<=growth for p,q in zip(junctions,observed)),
             "The real cap endpoints are not supported by the original point-edge trace.")
    project = (GeomAPI_ProjectPointOnCurve(junctions[0],c0,lo,t0),
               GeomAPI_ProjectPointOnCurve(junctions[1],c1,t1,hi))
    _require(all(p.NbPoints() and p.LowerDistance()<1e-9 for p in project),
             "The actual neighboring edge endpoints are not on both retained 3D carriers.")
    cut0,cut1 = [p.LowerDistanceParameter() for p in project]
    _require(lo<cut0<t0 and t1<cut1<hi,"The real cap does not enclose its retained vertex.")
    origin,end = [p.NearestPoint() for p in project]
    corner = CornerBuilder()
    c_vertex,p_vertex = corner.vertex(origin),corner.vertex(end)
    x0 = corner.make(c0,lo,cut0,_ends(low_run)[0],c_vertex,BRep_Tool.Tolerance_s(low_run))
    x1 = corner.make(c0,cut0,t0,c_vertex,anchor,1e-7)
    x2 = corner.make(c1,t1,cut1,anchor,p_vertex,1e-7)
    x3 = corner.make(c1,cut1,hi,p_vertex,_ends(high_run)[1],BRep_Tool.Tolerance_s(high_run))
    for edge,old,l,h in ((x0,low_run,lo,cut0),(x1,low_run,cut0,t0),
                         (x2,high_run,t1,cut1),(x3,high_run,cut1,hi)):
        corner.trim(edge,carrier,_pcurve(old,carrier)[0],l,h)
    corner.trim(x0,left,_pcurve(low_run,left)[0],lo,cut0)
    choices = interval_samples(cut1,hi,129)
    corner.trim(x3,right,interpolate_strip_samples(choices,[upper_pc.Value(
        t1+(t-cut1)*(hi-t1)/(hi-cut1)).Coord() for t in choices],uv=True),cut1,hi)
    head = _ends(lower)[0]
    neighbor, = [edge for edge in _ring(left) if not edge.IsSame(lower)
                 and any(x.IsSame(head) for x in _ends(_forward(edge)))]
    neighbor = _forward(neighbor)
    p,l,h = _pcurve(neighbor,left)
    uv = p.Value(l if _ends(neighbor)[0].IsSame(head) else h).Coord()
    _require(BRep_Tool.Pnt_s(head).Distance(n0.Value(a0)) <= BRep_Tool.Tolerance_s(head)
             and end.Distance(n1.Value(a1))<=BRep_Tool.Tolerance_s(upper),
             "A repaired cap endpoint exceeds its original physical boundary envelope.")
    r0,p_left = _shape_bump(n0,_pcurve(lower,left)[0],BRep_Tool.Pnt_s(head),uv,a0,b0,.005)
    r1,p_right = _shape_bump(n1,_pcurve(upper,right)[0],end,upper_pc.Value(t1).Coord(),a1,b1,.02)
    edge_left = corner.make(r0,a0,b0,head,c_vertex,BRep_Tool.Tolerance_s(lower))
    edge_right = corner.make(r1,a1,b1,p_vertex,_ends(upper)[1],BRep_Tool.Tolerance_s(upper))
    corner.trim(edge_left,left,p_left,a0,b0)
    corner.trim(edge_right,right,p_right,a1,b1)
    old_lower = _pcurve(lower,cap)[0]
    old_upper = _pcurve(upper,cap)[0]
    _,p_lower = _shape_bump(n0,old_lower,BRep_Tool.Pnt_s(head),old_upper.Value(b1).Coord(),a0,b0,.005)
    corner.trim(edge_left,cap,p_lower,a0,b0)
    corner.trim(edge_right,cap,old_upper,a1,b1)

    def retained_uv(target,t):
        if t==cut0:
            return cap_pc.Value(p1).Coord()
        if t==cut1:
            return cap_pc.Value(p0).Coord()
        left, right = p0,p1
        for _ in range(46):
            p,q = (2*left+right)/3,(left+2*right)/3
            first,second = [raw_cap.Value(*cap_pc.Value(s).Coord()).Distance(target) for s in (p,q)]
            if first<second:
                right=q
            else:
                left=p
        return cap_pc.Value((left+right)/2).Coord()
    rail_geometry = []
    for edge,curve,a,b in ((x1,c0,cut0,t0),(x2,c1,t1,cut1)):
        times = interval_samples(a,b,129)
        pc = interpolate_strip_samples(times,[retained_uv(curve.Value(t),t) for t in times],uv=True)
        corner.trim(edge,cap,pc,a,b)
        rail_geometry.append((curve,pc,a,b))

    rewritten = (
        corner.face(cap,((lower,(edge_left,)),(upper,(edge_right,)),(point,(x2.Reversed(),x1.Reversed())))),
        corner.face(left,((lower,(edge_left,)),(low_run,(x0,)))),
        corner.face(right,((upper,(edge_right,)),(high_run,(x3,)))),
        corner.face(carrier,((low_run,(x0,x1)),(high_run,(x2,x3)))),
    )
    support,audit = _locally_move_cap(raw_cap,cap_pc,(p0,p1),rail_geometry)
    corner.builder.UpdateFace(rewritten[0],support,TopLoc_Location(),0.)
    for edge,pc,a,b in ((edge_left,p_lower,a0,b0),(edge_right,old_upper,a1,b1),
                       (x1,rail_geometry[0][1],cut0,t0),(x2,rail_geometry[1][1],t1,cut1)):
        corner.trim(edge,rewritten[0],pc,a,b)
    projected = [record for face, idx in zip((rewritten[1], rewritten[0]),
                                              (definition.outside_faces[0], definition.face))
                 if (record := _improve_trim(corner, edge_left, face, idx)) is not None]

    shell = TopoDS_Shell()
    corner.builder.MakeShell(shell)
    ids = (definition.face,*definition.outside_faces,definition.retained_face)
    changed = dict(zip(ids,rewritten))
    shells = subshapes(shape,TopAbs_SHELL)
    _require(len(shells)==1,"A measured point corner needs one selected closed shell.")
    for face in subshapes(shells[0],TopAbs_FACE):
        corner.builder.Add(shell,changed.get(face_index.FindIndex(face),face))
    shell.Closed(True)
    result = TopoDS_Solid()
    corner.builder.MakeSolid(result)
    corner.builder.Add(result,shell)
    _require(all(analyzer(result,exact).IsValid() for exact in (False,True)),
             "The physical point-corner recovery did not close one exact native solid.")
    final_f,final_e,final_v = [indexed(result,k) for k in (TopAbs_FACE,TopAbs_EDGE,TopAbs_VERTEX)]
    _require(all(final_v.Contains(v) and BRep_Tool.Tolerance_s(v)==BRep_Tool.Tolerance_s(old)
                 for v,old in zip(maps[2][1],maps[2][0]))
             and all(same_support(old,new) for old,new in zip((left,right,carrier),rewritten[1:])),
             "The real point-corner recovery changed a source vertex or retained support.")
    new_faces = {i:final_f.FindIndex(changed.get(i,face)) for i,face in enumerate(maps[0][1],1)}
    new_edges = {i:final_e.FindIndex(edge) for i,edge in enumerate(maps[1][1],1)}
    new_edges = {i:j for i,j in new_edges.items() if j}
    new_vertices = {i:final_v.FindIndex(vertex) for i,vertex in enumerate(maps[2][1],1)}
    all_regenerated = [final_e.FindIndex(edge) for edge in (x0,x1,x2,x3,edge_left,edge_right)]
    return result,{"method":"measured-nondegenerate-native-corner","sourceEdgeIndex":definition.point_edge,
        "faceIndexMap":new_faces,"edgeIndexMap":new_edges,"vertexIndexMap":new_vertices,
        "affectedFaceIndicesBefore":ids,"supportChangedFaceIndices":[definition.face],
        "regeneratedEdgeIndices":all_regenerated,"nativeProjectionEvidence":projected,
        "retainedVertexMm":xyz.Coord(),"twoRealEndpointsMm":[origin.Coord(),end.Coord()],
        "newSharedEdgeIndices":[final_e.FindIndex(x) for x in (x1,x2)],
        "capResidualsMm":[curve_deviation(x,rewritten[0])["maxDeviationMm"] for x in (x1,x2)],**audit}


def verify_point_corner_exchange(native, received, receipt, *, edge_map=None):
    """Match every regenerated coedge in the fresh reader's actual topology."""
    source_edges, receiver_edges = [subshapes(shape, TopAbs_EDGE) for shape in (native, received)]
    targets = set(receipt["regeneratedEdgeIndices"])
    if edge_map is None:
        vertices = [subshapes(shape, TopAbs_VERTEX) for shape in (native, received)]
        received_vertex_map = vertex_correspondence(*vertices)
        source_vm, received_vm = [indexed(shape, TopAbs_VERTEX) for shape in (native, received)]
        edge_map, drift = edge_correspondence(source_edges, receiver_edges,
                                              source_vm, received_vm, received_vertex_map)
        _require(not any(row["edgeIndex"] in targets for row in drift),
                 "The stock reader moved a regenerated trace.")
    _require(targets <= set(edge_map.values()), "The stock reader did not uniquely retain every regenerated trace.")
    edge_ids = indexed(received, TopAbs_EDGE)
    receiver_ids = {j for j, i in edge_map.items() if i in targets}
    adjacent = {j: [] for j in receiver_ids}
    for f in subshapes(received, TopAbs_FACE):
        for edge in subshapes(f, TopAbs_EDGE):
            j = edge_ids.FindIndex(edge)
            if j in adjacent:
                adjacent[j].append(TopoDS.Face(f))
    measured = []
    for j, i in edge_map.items():
        if i not in targets:
            continue
        edge = _forward(receiver_edges[j - 1])
        faces = adjacent[j]
        limit = BRep_Tool.Tolerance_s(edge)
        native_limit = BRep_Tool.Tolerance_s(TopoDS.Edge(source_edges[i - 1]))
        residuals = [curve_deviation(edge, face)["maxDeviationMm"] for face in faces]
        _require(len(residuals) == 2 and all(math.isfinite(r) for r in residuals),
                 "A fresh stock corner edge lacks both incident physical surface traces.")
        measured.append({"edgeIndex": i, "receiverEdgeIndex": j, "receiverToleranceMm": limit,
                         "nativeToleranceMm": native_limit, "residualsMm": residuals,
                         "anchorsMm": [BRep_Tool.Pnt_s(vertex).Coord() for vertex in _ends(edge)],
                         "localExactAndNoGrowth": max(residuals) <= limit <= native_limit + 1e-12})
    return sorted(measured, key=lambda row: row["edgeIndex"])


def _prepare_trace_partition(edge, faces, corner, terminal_anchors=(), *, isolate_original_budgets=False):
    """Prepare unchanged trace segments without changing the source topology in place."""
    curve, first, last = _guide(edge)
    limit = BRep_Tool.Tolerance_s(edge)
    _require(isinstance(curve, Geom_BSplineCurve) and not curve.IsPeriodic(),
             "The measured remaining corner edge is not an open B-spline.")
    measurements = [curve_deviation(edge, face) for face in faces]
    peak = max(measurements, key=lambda row: row["maxDeviationMm"])
    parameter, seam_deviation = peak["parameter"], peak["maxDeviationMm"]
    _require(first + 1e-10 < parameter < last - 1e-10 and seam_deviation < limit,
             "The receiver residual has no valid internal physical split under the original edge budget.")
    inherited = max(1e-7, seam_deviation * 1.0002)
    _require(inherited <= limit, "The new split anchor exceeds the original edge budget.")
    anchors = dict(zip((first, last), _ends(edge)))
    original_terminal_parameters = {t for t, vertex in anchors.items()
                                    if BRep_Tool.Tolerance_s(vertex) < inherited} if isolate_original_budgets else set()
    if original_terminal_parameters:
        terminal_anchors = [*terminal_anchors,
                            *(BRep_Tool.Pnt_s(anchors[t]).Coord() for t in original_terminal_parameters)]
    terminals = []
    # Keep freshly recovered physical endpoints independent of a distant
    # interior tube. Otherwise the STEP reader can copy the large interval
    # budget onto a well-anchored endpoint despite its small measured error.
    mapped_trims = [(face, BRep_Tool.Surface_s(face), _pcurve(edge, face)[0]) for face in faces]
    for endpoint, vertex in anchors.items():
        point = BRep_Tool.Pnt_s(vertex).Coord()
        tight = BRep_Tool.Tolerance_s(vertex)
        if (tight >= inherited or
                not any(math.dist(point, anchor) <= 1e-9 for anchor in terminal_anchors)):
            continue
        target = 0.8 * tight

        def residual(t):
            source = curve.Value(t)
            return max(source.Distance(surface.Value(*trim.Value(t).Coord())) for _, surface, trim in mapped_trims)

        good, bad = endpoint, parameter
        if residual(good) >= target:
            continue
        for _ in range(36):
            station = (good + bad) / 2
            if residual(station) < target:
                good = station
            else:
                bad = station
        if abs(good - endpoint) <= 1e-10:
            continue
        low, high = sorted((endpoint, good))
        sampled = max(residual(t) for t in interval_samples(low, high, 129))
        if sampled >= target:
            continue
        terminals.append((low, high, tight, sampled))
    isolated = {first if low == first else last for low, _, _, _ in terminals}
    _require(original_terminal_parameters <= isolated,
             "The original tight endpoint has no measured nonzero isolated source segment.")
    anchors[parameter] = corner.vertex(curve.Value(parameter), inherited)
    for low, high, _, _ in terminals:
        station = high if low == first else low
        anchors[station] = corner.vertex(curve.Value(station), inherited)
    params = sorted(anchors)
    segments = []
    max_trace_drift = 0.
    for start, end in zip(params, params[1:]):
        part_curve = curve.Copy()
        part_curve.Segment(start, end, 1e-12)
        local_limit = next((tight for low, high, tight, _ in terminals if (low, high) == (start, end)), limit)
        part = corner.make(part_curve, start, end, anchors[start], anchors[end], local_limit)
        for face, _, trim in mapped_trims:
            corner.trim(part, face, trim, start, end)
        drift = max(part_curve.Value(t).Distance(curve.Value(t)) for t in interval_samples(start, end, 65))
        _require(drift <= 1e-9, "The partition moved the original physical 3D boundary.")
        max_trace_drift = max(drift, max_trace_drift)
        segments.append(part)
    proof = {"splitParameter": parameter, "measuredSourceResidualMm": seam_deviation,
             "maxSampledSourceTraceDisplacementMm": max_trace_drift,
             "sourceCoedgeImagesAndSupportsRetained": True,
             "sourceEdgeToleranceMm": limit, "newInteriorAnchorBudgetMm": inherited,
             "splitAnchorMm": BRep_Tool.Pnt_s(anchors[parameter]).Coord(),
             "independentTerminalIntervals": [
                {"parameterRange": (low, high), "nativeEndpointToleranceMm": tight,
                 "maxSampledSourceResidualMm": sampled, "chordLengthMm": curve.Value(low).Distance(curve.Value(high))}
                for low, high, tight, sampled in terminals
             ]}
    return segments, proof


def _apply_trace_partitions(shape, maps, reshape):
    result = reshape.Apply(shape)
    _require(all(analyzer(result, exact).IsValid() for exact in (False, True)),
             "The representation-only partition did not retain native ordinary and exact validity.")
    new_maps = [indexed(result, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    mapped_faces, mapped_edges, mapped_vertices = [
        {j: after.FindIndex(reshape.Apply(old)) for j, old in enumerate(saved[1], 1)
         if after.Contains(reshape.Apply(old))}
        for after, saved in zip(new_maps, maps)
    ]
    _require(all(mapped_vertices.get(j) and new_maps[2].FindKey(mapped_vertices[j]).IsSame(old)
                 and BRep_Tool.Tolerance_s(TopoDS.Vertex(old)) == BRep_Tool.Tolerance_s(TopoDS.Vertex(original))
                 for j, (old, original) in enumerate(zip(maps[2][1], maps[2][0]), 1)),
             "The representation-only partition moved or widened an original vertex.")
    return result, tuple((mapped_faces, mapped_edges, mapped_vertices)), new_maps[1]


def split_point_corner_residual(native, receipt, measured):
    """Split a proved high-residual coedge without modifying either trim image."""
    failing = [row for row in measured if not row["localExactAndNoGrowth"]]
    _require(len(failing) == 1, "No unique regenerated physical edge has an independent stock split witness.")
    witness, = failing
    i = witness["edgeIndex"]
    _require(max(witness["residualsMm"]) > witness["receiverToleranceMm"],
             "Subdivision cannot resolve a loss of physical tolerance custody.")
    shape, maps = topology_copy(native)
    edge = _forward(maps[1][1][i - 1])
    faces = [TopoDS.Face(face) for face in maps[0][1]
             if any(edge.IsSame(raw) for raw in subshapes(face, TopAbs_EDGE))]
    corner, reshape = CornerBuilder(), BRepTools_ReShape()
    segments, proof = _prepare_trace_partition(edge, faces, corner, receipt["twoRealEndpointsMm"])
    reshape.Replace(edge, make_strip_wire(corner.builder, segments))
    result, lineage, new_edges = _apply_trace_partitions(shape, maps, reshape)
    revised = dict(receipt)
    for key, index in zip(("faceIndexMap", "edgeIndexMap", "vertexIndexMap"), lineage):
        revised[key] = {j: index[k] for j, k in receipt[key].items() if k in index}
    mapped_edges = lineage[1]
    revised["newSharedEdgeIndices"] = [mapped_edges[j] for j in receipt["newSharedEdgeIndices"]]
    part_ids = [new_edges.FindIndex(part) for part in segments]
    revised["regeneratedEdgeIndices"] = [mapped_edges[j] for j in receipt["regeneratedEdgeIndices"] if j != i] + part_ids
    revised["representationOnlySplit"] = {**proof, "sourceRegeneratedEdgeIndex": i, "subcurveEdgeIndices": part_ids}
    return result, revised


def partition_trace_batch(native, rows, excluded):
    """Apply independent measured partitions in one native copy and verify one full shell."""
    shape, maps = topology_copy(native)
    eids, vids = [indexed(shape, kind) for kind in (TopAbs_EDGE, TopAbs_VERTEX)]
    boundary = {row["edgeIndex"]: [] for row in rows}
    feature_anchors = set()
    for i, raw in enumerate(maps[0][1], 1):
        if i in excluded:
            feature_anchors.update(vids.FindIndex(v) for v in subshapes(raw, TopAbs_VERTEX))
        for bound in subshapes(raw, TopAbs_EDGE):
            idx = eids.FindIndex(bound)
            if idx in boundary:
                boundary[idx].append((i, TopoDS.Face(raw)))
    corner, reshape = CornerBuilder(), BRepTools_ReShape()
    touched, edits, rejects = set(), [], []
    for row in rows:
        i = row["edgeIndex"]
        incident = boundary[i]
        ids = {j for j, _ in incident}
        if (len(incident) != 2 or excluded.intersection(ids) or touched.intersection(ids)
                or ids != set(row["incidentFaceIndices"])):
            continue
        edge = _forward(maps[1][1][i - 1])
        vertices = {vids.FindIndex(v) for v in _ends(edge)}
        if len(vertices) != 2 or vertices.intersection(feature_anchors | {0}):
            continue
        try:
            segments, proof = _prepare_trace_partition(edge, [f for _, f in incident], corner,
                                                        isolate_original_budgets=True)
            reshape.Replace(edge, make_strip_wire(corner.builder, segments))
        except NATIVE_ERRORS as error:
            rejects.append({"sourceEdgeIndex": i, "reason": str(error) or type(error).__name__})
            continue
        touched.update(ids)
        feature_anchors.update(vertices)
        edits.append((i, ids, segments, proof))
    if len(edits) < 2:
        raise BoundaryError("The overlapping or ineligible native traces could not form a disjoint batch.")
    result, lineage, out_edges = _apply_trace_partitions(shape, maps, reshape)
    receipts = [{**proof, "sourceEdgeIndex": i, "incidentFaceIndices": sorted(ids),
                 "subcurveEdgeIndices": [out_edges.FindIndex(part) for part in segments]}
                for i, ids, segments, proof in edits]
    return result, {"method": "stock-disjoint-retained-trace-partitions",
        **dict(zip(("faceIndexMap", "edgeIndexMap", "vertexIndexMap"), lineage)),
        "affectedFaceIndicesBefore": sorted(touched), "partitions": receipts, "skippedPartitions": rejects,
        "regeneratedEdgeIndices": [i for child in receipts for i in child["subcurveEdgeIndices"]]}
