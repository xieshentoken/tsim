"""Fit a real bounded support collar between a measured boundary and its original skin."""

from dataclasses import dataclass
from bisect import bisect_left
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_SHELL, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Face, TopoDS_Shell, TopoDS_Solid, TopoDS_Vertex
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec, gp_Vec2d

from assembly_step import bounds, subshapes
from cad_reconstruction import same_support, topology_copy
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import (
    BoundaryError, Trim, deviation_witness, edge_range, fit_trim, interval_samples, refined_projection_parameters,
)
from reconstruction_isoparametric import trimming_line
from reconstruction_reference_strip import (
    fit_strip_support, interpolate_strip_samples, make_strip_wire, replace_strip_boundary_chain,
)


@dataclass(frozen=True)
class CollarTarget:
    edge_index: int
    editable_face: int
    retained_face: int
    endpoint_fraction: float = 2e-5
    resolution_mm: float = 8e-8
    sample_count: int = 129
    width_scale: float = 1.
    synchronize_corner_uv: bool = False


def _require(test, reason):
    if not test:
        raise BoundaryError(reason)


def _smooth(q):
    q = min(1., max(0., q))
    return q**3 * (10. + q*(-15. + 6.*q))


def _edge_vertices(edge):
    return TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)


def measure_retained_corner(edge, face, start=True):
    """Find the unique adjacent trim at the same original material vertex."""
    first, last = BRep_Tool.Range_s(edge,face)
    vertex = _edge_vertices(edge)[0 if start else 1]
    original = BRep_Tool.CurveOnSurface_s(edge,face,first,last)
    if original is None:
        return None
    endpoints = []
    for part in subshapes(face,TopAbs_EDGE):
        other = TopoDS.Edge(part.Oriented(TopAbs_FORWARD))
        if other.IsSame(edge) or BRep_Tool.IsClosed_s(other,face):
            continue
        limits = BRep_Tool.Range_s(other,face)
        for parameter, anchor in zip(limits,_edge_vertices(other)):
            if anchor.IsSame(vertex):
                curve = BRep_Tool.CurveOnSurface_s(other,face,*limits)
                if curve is not None:
                    endpoints.append(curve.Value(parameter).Coord())
    if len(endpoints) != 1:
        return None
    new, = endpoints
    source = original.Value(first if start else last).Coord()
    support = BRep_Tool.Surface_s(face)
    old_point,new_point = support.Value(*source),support.Value(*new)
    anchor = BRep_Tool.Pnt_s(vertex)
    return source,new,old_point.Distance(new_point),old_point.Distance(anchor),new_point.Distance(anchor)


@dataclass
class BoundaryChart:
    conflict: Trim
    retained: Trim
    lower: float
    upper: float
    width_mm: float
    taper: float

    def coefficients(self, t):
        uv, tangent_uv = gp_Pnt2d(), gp_Vec2d()
        self.conflict.pcurve.D1(t, uv, tangent_uv)
        original, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
        self.conflict.adaptor.D1(*uv.Coord(), original, du, dv)
        tangent = du.Multiplied(tangent_uv.X()).Added(dv.Multiplied(tangent_uv.Y()))
        normal = du.Crossed(dv)
        _require(min(tangent.Magnitude(), normal.Magnitude()) > 1e-12,
                 "The measured boundary has no regular local strip chart.")
        tangent.Normalize()
        normal.Normalize()
        transverse = tangent.Crossed(normal)
        p, q, r = du.Dot(du), du.Dot(dv), dv.Dot(dv)
        determinant = p*r - q*q
        _require(determinant > 1e-20, "The boundary support chart is singular.")
        a, b = transverse.Dot(du), transverse.Dot(dv)
        shift_u, shift_v = self.width_mm*(r*a-q*b)/determinant, self.width_mm*(p*b-q*a)/determinant
        interior = [sign for sign in (-1, 1) if BRepClass_FaceClassifier(
            self.conflict.face, gp_Pnt2d(uv.X()+sign*shift_u, uv.Y()+sign*shift_v), 1e-10).State() == TopAbs_IN]
        _require(len(interior) == 1, "The collar cannot determine the original material side.")
        sign, = interior
        x, y = sign*shift_u, sign*shift_v
        backing_uv = (uv.X()+x, uv.Y()+y)
        backing, du, dv, duu, dvv, duv = gp_Pnt(), *(gp_Vec() for _ in range(5))
        self.conflict.adaptor.D2(*backing_uv, backing, du, dv, duu, dvv, duv)
        first = du.Multiplied(x).Added(dv.Multiplied(y))
        second = duu.Multiplied(x*x).Added(duv.Multiplied(2*x*y)).Added(dvv.Multiplied(y*y))
        wanted = self.retained.adaptor.Value(*self.retained.pcurve.Value(t).Coord())
        weight = _smooth(min(t - self.lower, self.upper - t) / self.taper)
        lift = gp_Vec(original, wanted).Multiplied(weight)
        center = original.Translated(lift)
        powers = []
        for old, new, back, d1, d2 in zip(original.Coord(), center.Coord(), backing.Coord(),
                                         first.Coord(), second.Coord()):
            span, delta = back-old, new-old
            cubic = span-d1+.5*d2
            quadratic = .5*d2-3.*cubic
            powers.append((new, span-quadratic-cubic, quadratic, cubic-10.*delta, 15.*delta, -6.*delta))
        poles = [gp_Pnt(*(math.fsum(math.comb(i,j) / math.comb(5,j) * column[j] for j in range(i+1))
                          for column in powers)) for i in range(6)]
        return poles, backing_uv, lift.Magnitude(), sign, uv.Coord()


def _checked_fit(edge, chart, first, last, original_pc, target):
    source_curve = BRep_Tool.Curve_s(edge, first, last)
    lo, hi = chart.lower, chart.upper
    center = (lo + chart.taper, hi - chart.taper)
    parameters = {lo, hi, *interval_samples(lo, hi, target.sample_count),
                  *interval_samples(lo, center[0], 9), *interval_samples(center[1], hi, 9)}
    for trim in (chart.retained, chart.conflict):
        parameters.update(refined_projection_parameters(source_curve, trim, lo, hi))
    for _ in range(46):
        samples = [lo]
        for t in sorted(parameters):
            if min(t-samples[-1], hi-t) > (hi-lo)*1e-10:
                samples.append(t)
        samples.append(hi)
        _require(len(samples) <= 4100, "The physical collar requires too many distinct knot spans.")
        rows = [chart.coefficients(t) for t in samples]
        _require(len({row[3] for row in rows}) == 1, "The measured collar reverses across its source skin.")
        support = fit_strip_support(samples, rows)
        guide, backing = support.VIso(0.), support.VIso(1.)
        back_trim = interpolate_strip_samples(samples, [row[1] for row in rows], uv=True)
        back_residual = deviation_witness(GeomAdaptor_Curve(backing, lo, hi),
                                          Geom2dAdaptor_Curve(back_trim, lo, hi), chart.conflict.adaptor)
        full = deviation_witness(GeomAdaptor_Curve(guide, lo, hi),
                                 Geom2dAdaptor_Curve(original_pc, lo, hi), chart.retained.adaptor)
        measures = (full, back_residual)
        if max(full[0], back_residual[0]) < target.resolution_mm:
            return support, original_pc, back_trim, None, measures, max(row[2] for row in rows)
        tighter = fit_trim(guide, GeomAdaptor_Curve(guide, *center), chart.retained,
                           *center, target.resolution_mm*.75)
        if tighter is not None:
            central_trim = tighter.curve if tighter.curve is not None else original_pc
            if back_residual[0] < target.resolution_mm:
                return support, central_trim, back_trim, center, ((tighter.distance, None), back_residual), max(row[2] for row in rows)
            measures = ((tighter.distance, None), back_residual)
        else:
            central = deviation_witness(GeomAdaptor_Curve(guide, *center),
                                        Geom2dAdaptor_Curve(original_pc, *center), chart.retained.adaptor)
            if max(central[0], back_residual[0]) < target.resolution_mm:
                return support, original_pc, back_trim, center, (central, back_residual), max(row[2] for row in rows)
            measures = (central, back_residual)
        previous = len(parameters)
        for residual, station in measures:
            if residual < target.resolution_mm or station is None:
                continue
            i = bisect_left(samples, station)
            left, right = max(0, i-8), min(len(samples)-1, i+8)
            parameters.update((samples[j]+samples[j+1])/2 for j in range(left,right))
        if len(parameters) == previous:
            break
    raise BoundaryError("The bounded collar cannot match both physical boundary rails.")


def _skin_displacements(chart, support):
    """Measure the changed skin itself, including regions away from both rails."""
    parameters = set(interval_samples(chart.lower,chart.upper,129))
    parameters.update(support.UKnot(i) for i in range(1,support.NbUKnots()+1))
    ordered = sorted(parameters)
    parameters.update((a+b)/2 for a,b in zip(ordered,ordered[1:]))
    samples = 0
    maximum, outward, inward, pointwise = 0., 0., 0., 0.
    witness = None
    old = chart.conflict
    for t in sorted(parameters):
        _, backing, _, _, first = chart.coefficients(t)
        for radial in (.0625,.125,.25,.5,.75,.875,.9375,1.):
            seed = gp_Pnt2d(*(a+radial*(b-a) for a,b in zip(first,backing)))
            point = support.Value(t,radial)
            pointwise = max(pointwise,point.Distance(old.adaptor.Value(*seed.Coord())))
            uv = old.projector.NextValueOfUV(seed,point,1e-12,1e-8)
            on_source, du, dv = gp_Pnt(),gp_Vec(),gp_Vec()
            old.adaptor.D1(*uv.Coord(),on_source,du,dv)
            normal = du.Crossed(dv)
            _require(normal.Magnitude() > 1e-14,"The original collar interior normal is unresolved.")
            normal.Normalize()
            if old.face.Orientation() != TopAbs_FORWARD:
                normal.Reverse()
            signed = normal.Dot(gp_Vec(on_source,point))
            outward,inward = max(outward,signed),min(inward,signed)
            distance = point.Distance(on_source)
            if distance > maximum:
                maximum = distance
                witness = {"sourcePointMm":on_source.Coord(),"pointMm":point.Coord(),
                           "coordinatesInPatch":(t,radial)}
            samples += 1
    return {"sampledSkinDisplacementMm":maximum,"sampledPointwiseSkinDisplacementMm":pointwise,
            "sampledOutwardSkinDisplacementMm":outward,"sampledInwardSkinDisplacementMm":inward,
            "skinDisplacementWitness":witness,"skinSamples":samples}


class CollarSplice:
    def __init__(self, chart, support, budget):
        self.chart, self.support, self.budget = chart, support, budget
        self.builder = BRep_Builder()
        self.location = TopLoc_Location()
        self.new_vertices = []

    def vertex(self, point, limit=1e-7):
        _require(limit <= self.budget, "A new corner exceeds its measured source edge budget.")
        vertex = TopoDS_Vertex()
        self.builder.MakeVertex(vertex, point, limit)
        self.new_vertices.append(vertex)
        return vertex

    def edge(self, curve, lo, hi, vertices=None):
        args = (lo, hi) if vertices is None else (*vertices, lo, hi)
        maker = BRepBuilderAPI_MakeEdge(curve, *args)
        _require(maker.IsDone(), "The collar cannot retain its original vertex anchors.")
        return maker.Edge()

    def register(self, edge, trim, support, lo, hi):
        if isinstance(support, TopoDS_Face):
            self.builder.UpdateEdge(edge, trim, support, 0.)
            self.builder.Range(edge, support, lo, hi)
        else:
            self.builder.UpdateEdge(edge, trim, support, self.location, 0.)
            self.builder.Range(edge, support, self.location, lo, hi)
        self.builder.SameParameter(edge, True)
        self.builder.SameRange(edge, True)

    def iso_on_support(self, edge, u, orientation, lo, hi):
        coordinates = ((lo,u),(hi,u)) if orientation == 0 else ((u,lo),(u,hi))
        self.register(edge, trimming_line(lo, hi, coordinates), self.support, lo, hi)

    def _taper_segments(self, guide, limits, vertices, trim, retained):
        lo, hi = limits
        edge = self.edge(guide, lo, hi, vertices)
        self.register(edge, trim, retained, lo, hi)
        self.iso_on_support(edge, 0., 0, lo, hi)
        witness = curve_deviation(edge, retained)
        _require(witness is not None and witness["maxDeviationMm"] <= self.budget,
                 "The physical corner taper leaves its source residual envelope.")
        residual, cut = witness["maxDeviationMm"], witness["parameter"]
        if residual <= 1e-7:
            return [edge]
        if lo+(hi-lo)*1e-5 < cut < hi-(hi-lo)*1e-5:
            middle = self.vertex(guide.Value(cut), residual*1.00001)
            edges = []
            for a,b,x,y in ((lo,cut,vertices[0],middle),(cut,hi,middle,vertices[1])):
                segment = self.edge(guide, a, b, (x,y))
                self.register(segment, trim, retained, a, b)
                self.iso_on_support(segment, 0., 0, a, b)
                self.builder.UpdateEdge(segment, self.budget)
                edges.append(segment)
            return edges
        self.builder.UpdateEdge(edge, self.budget)
        return [edge]

    def _connect_vertex_uv(self, edge, trim, face, vertex, lo, hi):
        witness = measure_retained_corner(edge,face)
        _require(witness is not None, "A retained native coedge corner has no unique adjacent trim.")
        _,native_uv,_,_,_ = witness
        du = tuple(a-b for a,b in zip(native_uv,trim.Value(lo).Coord()))
        ts = interval_samples(lo, hi, 65)
        points = [tuple(value + delta*(1.-_smooth((t-lo)/(hi-lo))) for value,delta in zip(trim.Value(t).Coord(),du))
                  for t in ts]
        surface = self.chart.retained.adaptor
        drift = max(surface.Value(*p).Distance(surface.Value(*trim.Value(t).Coord())) for t,p in zip(ts,points))
        _require(drift <= self.budget, "A synchronized coedge leaves the original native corner envelope.")
        return interpolate_strip_samples(ts, points, uv=True), drift

    def circumscribe(self, edge, adaptor, first, last, center, new_pc, back_pc, move_corner_uv):
        f0, f1 = self.chart.conflict.face, self.chart.retained.face
        lo, hi = self.chart.lower, self.chart.upper
        original = BRep_Tool.Curve_s(edge, first, last)
        pc = BRep_Tool.CurveOnSurface_s(edge, f1, first, last)
        head, tail = [self.vertex(self.support.Value(t,0.), max(1e-7,1.0002*max(
            adaptor.Value(t).Distance(self.support.Value(t,0.)),
            self.chart.retained.adaptor.Value(*pc.Value(t).Coord()).Distance(self.support.Value(t,0.)))))
                      for t in (lo,hi)]
        guide, backing = self.support.VIso(0.), self.support.VIso(1.)
        if center is not None:
            p,q = center
            a,b = [self.vertex(guide.Value(t)) for t in center]
            middle = self.edge(guide,p,q,(a,b))
            self.register(middle,new_pc,f1,p,q)
            self.iso_on_support(middle,0.,0,p,q)
            seam = [*self._taper_segments(guide,(lo,p),(head,a),pc,f1), middle,
                    *self._taper_segments(guide,(q,hi),(b,tail),pc,f1)]
        else:
            middle = self.edge(guide,lo,hi,(head,tail))
            self.register(middle,new_pc,f1,lo,hi)
            self.iso_on_support(middle,0.,0,lo,hi)
            seam = [middle]
        back = self.edge(backing,lo,hi)
        self.new_vertices.extend(_edge_vertices(back))
        self.register(back,back_pc,f0,lo,hi)
        self.iso_on_support(back,1.,0,lo,hi)
        outer, anchor_moves = [], []
        old_head, old_tail = _edge_vertices(edge)
        for a,b,v0,v1 in ((first,lo,old_head,head),(hi,last,tail,old_tail)):
            preserved = original
            if a == first:
                correction = gp_Vec(adaptor.Value(a),BRep_Tool.Pnt_s(v0))
                if correction.Magnitude() > 1e-7:
                    _require(correction.Magnitude() <= self.budget, "A native corner exceeds its original edge envelope.")
                    ts = interval_samples(a,b,65)
                    preserved = interpolate_strip_samples(ts,[adaptor.Value(t).Translated(
                        correction.Multiplied(1.-_smooth((t-a)/(b-a)))) for t in ts])
                    anchor_moves.append(correction.Magnitude())
            subedge = self.edge(preserved,a,b,(v0,v1))
            self.builder.UpdateEdge(subedge,self.budget)
            for face in (f0,f1):
                trim = BRep_Tool.CurveOnSurface_s(edge,face,first,last)
                if move_corner_uv and face.IsSame(f1) and a == first:
                    trim, drift = self._connect_vertex_uv(edge,trim,face,v0,a,b)
                    anchor_moves.append(drift)
                self.register(subedge,trim,face,a,b)
            outer.append(subedge)
        caps = []
        for station,v0,v1 in zip((lo,hi),(head,tail),_edge_vertices(back)):
            curve = self.support.UIso(station)
            end = self.edge(curve,0.,1.,(v0,v1))
            times = interval_samples(0.,1.,33)
            seed = self.chart.conflict.pcurve.Value(station)
            charts = [self.chart.conflict.projector.NextValueOfUV(seed,curve.Value(t),1e-12,1e-8).Coord()
                      for t in times]
            self.register(end,interpolate_strip_samples(times,charts,uv=True),f0,0.,1.)
            self.iso_on_support(end,station,1,0.,1.)
            caps.append(end)
        all_edges = (*outer,*seam,back,*caps)
        for vertex in self.new_vertices:
            errors = []
            for item in all_edges:
                if not any(vertex.IsSame(v) for v in _edge_vertices(item)):
                    continue
                for face in (f0,f1):
                    witness = curve_deviation(item,face)
                    if witness:
                        errors.append(witness["maxDeviationMm"])
            limit = max(BRep_Tool.Tolerance_s(vertex), 1.0002*max(errors,default=0.))
            _require(limit <= self.budget, "A new collar station leaves the measured source edge envelope.")
            self.builder.UpdateVertex(vertex,limit)
        patch = TopoDS_Face()
        self.builder.MakeFace(patch,self.support,self.location,1e-7)
        self.builder.Add(patch,make_strip_wire(self.builder,(*seam,caps[1],back.Reversed(),caps[0].Reversed())))
        use, = [item for item in subshapes(f1,TopAbs_EDGE) if item.IsSame(edge)]
        if use.Orientation() == TopAbs_FORWARD:
            patch.Reverse()
        conflict = replace_strip_boundary_chain(self.builder,f0,edge,(outer[0],caps[0],back,caps[1].Reversed(),outer[1]))
        retained = replace_strip_boundary_chain(self.builder,f1,edge,(outer[0],*seam,outer[1]))
        return (conflict,retained),patch,middle,all_edges,anchor_moves


def reconstruct_stock_collar(source, target: CollarTarget):
    """Construct one exact native collar. Independent stock readback still governs acceptance."""
    if not 0 < target.endpoint_fraction < .1 or not 0 < target.resolution_mm < 1e-7 or target.sample_count < 33:
        raise BoundaryError("A measured stock collar needs bounded station and fit parameters.")
    solid, maps = topology_copy(source)
    old_faces, old_edges, old_vertices = [group[1] for group in maps]
    edge = TopoDS.Edge(old_edges[target.edge_index-1].Oriented(TopAbs_FORWARD))
    ids = (target.editable_face,target.retained_face)
    incident = [i for i,face in enumerate(old_faces,1) if any(item.IsSame(edge) for item in subshapes(face,TopAbs_EDGE))]
    _require(len(incident)==2 and set(incident)==set(ids), "The stock failure no longer has its two measured incident faces.")
    faces = [old_faces[i-1] for i in ids]
    _require(not BRep_Tool.Degenerated_s(edge) and BRep_Tool.SameParameter_s(edge)
             and BRep_Tool.SameRange_s(edge) and all(face.Location().IsIdentity()
             and not BRep_Tool.IsClosed_s(edge,face) for face in faces),
             "The stock collar needs one regular edge and two world-space trims.")
    trims = [Trim.from_face(i,edge,face) for i,face in zip(ids,faces)]
    adaptor,first,last = edge_range(edge)
    length = last-first
    lo,hi = first+length*target.endpoint_fraction, last-length*target.endpoint_fraction
    budget = BRep_Tool.Tolerance_s(edge)
    _require(budget > target.resolution_mm, "The stock collar would exceed its original physical edge envelope.")
    width = min(.15,max(.005,8*budget)) * target.width_scale
    chart = BoundaryChart(*trims,lo,hi,width,(hi-lo)*1e-4)
    pc = BRep_Tool.CurveOnSurface_s(edge,trims[1].face,first,last)
    support,guide_pc,back_pc,center,relations,lift = _checked_fit(edge,chart,first,last,pc,target)
    guide = support.VIso(0.)
    drift = max(adaptor.Value(t).Distance(guide.Value(t)) for t in interval_samples(lo,hi,257))
    _require(max(drift,lift) <= budget, "The collar displaces the native edge beyond its frozen source budget.")
    skin = _skin_displacements(chart,support)
    _require(skin["sampledSkinDisplacementMm"] <= budget,
             "The generated collar interior exceeds its measured native boundary envelope.")
    splice = CollarSplice(chart,support,budget)
    changed,patch,middle,new_edges,corners = splice.circumscribe(edge,adaptor,first,last,center,guide_pc,back_pc,
                                                               target.synchronize_corner_uv)
    shells = subshapes(solid,TopAbs_SHELL)
    _require(len(shells)==1, "The stock collar needs one closed source shell.")
    shell = TopoDS_Shell()
    splice.builder.MakeShell(shell)
    for candidate in subshapes(shells[0],TopAbs_FACE):
        if candidate.IsSame(faces[0]):
            splice.builder.Add(shell,changed[0])
            splice.builder.Add(shell,patch)
        elif candidate.IsSame(faces[1]):
            splice.builder.Add(shell,changed[1])
        else:
            splice.builder.Add(shell,candidate)
    shell.Closed(True)
    received = TopoDS_Solid()
    splice.builder.MakeSolid(received)
    splice.builder.Add(received,shell)
    _require(all(analyzer(received,exact).IsValid() for exact in (False,True)),
             "The physical collar does not produce one exact and ordinary-valid native solid.")
    result_f,result_e,result_v = (indexed(received,kind) for kind in (TopAbs_FACE,TopAbs_EDGE,TopAbs_VERTEX))
    face_map = {i:result_f.FindIndex(face) for i,face in enumerate(old_faces,1)}
    face_map.update({i:result_f.FindIndex(new) for i,new in zip(ids,changed)})
    edge_map = {i:result_e.FindIndex(item) for i,item in enumerate(old_edges,1) if i!=target.edge_index}
    maximum_tolerances = [BRep_Tool.Tolerance_s(item) for item in new_edges]
    _require(all(face_map.values()) and all(edge_map.values()) and all(
        result_v.Contains(v) and BRep_Tool.Pnt_s(v).Coord()==BRep_Tool.Pnt_s(raw).Coord()
        and BRep_Tool.Tolerance_s(v)==BRep_Tool.Tolerance_s(raw) for v,raw in zip(old_vertices,maps[2][0]))
        and all(same_support(old,new) for old,new in zip(faces,changed))
        and max(maximum_tolerances) <= budget,
        "The stock collar lost native lineage, an original vertex budget, or one retained support.")
    return received, {
        "affectedFaceIndicesBefore": ids, "faceIndexMap": face_map, "edgeIndexMap": edge_map,
        "newFaceIndex": result_f.FindIndex(patch), "sourceEdgeIndex": target.edge_index,
        "newCentralEdgeIndex": result_e.FindIndex(middle),
        "edgeDescendants": [result_e.FindIndex(item) for item in new_edges],
        "boundsMm": bounds(patch), "widthMm": width, "physicalEdgeDriftMm": drift,
        "physicalLiftMm":lift,"boundedCornerDisplacementsMm": corners,
        "sourceEdgeToleranceMm":budget,"nativeFitResidualMm": [pair[0] for pair in relations], **skin,
    }
