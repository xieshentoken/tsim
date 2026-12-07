"""Follow a native spline against a retained analytic support while preserving its physical branch."""

from bisect import bisect_left
from dataclasses import dataclass, replace
import math
from OCP.BRep import BRep_Tool
from OCP.ElSLib import ElSLib
from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Torus
from OCP.GeomAdaptor import GeomAdaptor_Curve, GeomAdaptor_Surface
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.gp import gp_Pnt,gp_Pnt2d,gp_Vec
from reconstruction_curves import (
    BoundaryError, CommonBoundary, NATIVE_ERRORS, TrimResult, align_periodic, curve_samples, deviation_witness, edge_range,
    endpoint_deviation, interval_samples, refined_projection_parameters,
)
from reconstruction_reference_strip import interpolate_strip_samples
from reconstruction_support_domain import continue_finite_support


@dataclass(frozen=True)
class Analytic:
    geom: object
    origin: object
    normal: object
    kind: object

    @classmethod
    def for_trim(cls, trim):
        kind=trim.adaptor.GetType()
        if kind==GeomAbs_Plane:
            a=trim.adaptor.Plane()
        elif kind==GeomAbs_Cone:
            a=trim.adaptor.Cone()
        elif kind==GeomAbs_Torus:
            a=trim.adaptor.Torus()
        elif kind==GeomAbs_Cylinder:
            a=trim.adaptor.Cylinder()
        else:
            raise BoundaryError('Expected a retained plane, cylinder, cone or torus.')
        return cls(a,a.Location(),gp_Vec(a.Axis().Direction()),kind)

    def signed(self, point):
        d=gp_Vec(self.origin,point)
        z=self.normal.Dot(d)
        if self.kind==GeomAbs_Plane:
            return z
        radius=d.Subtracted(self.normal.Multiplied(z)).Magnitude()
        if self.kind == GeomAbs_Cylinder:
            return radius - self.geom.Radius()
        if self.kind==GeomAbs_Cone:
            angle=self.geom.SemiAngle()
            expectation=self.geom.RefRadius()+z*math.tan(angle)
            if expectation<=0:
                raise BoundaryError('The original coedge approaches the other cone nappe or apex.')
            return (radius-expectation)*math.cos(angle)
        return math.hypot(radius-self.geom.MajorRadius(),z)-self.geom.MinorRadius()

    def normal_at(self, point):
        if self.kind == GeomAbs_Plane:
            return self.normal
        ray = gp_Vec(self.origin, point)
        z = self.normal.Dot(ray)
        radial = ray.Subtracted(self.normal.Multiplied(z))
        radius = radial.Magnitude()
        if radius < 1e-10:
            raise BoundaryError("The original analytic gradient is singular at this physical station.")
        direction = radial.Multiplied(1. / radius)
        if self.kind == GeomAbs_Cylinder:
            return direction
        if self.kind == GeomAbs_Cone:
            angle = self.geom.SemiAngle()
            return direction.Multiplied(math.cos(angle)).Subtracted(self.normal.Multiplied(math.sin(angle)))
        tube = direction.Multiplied(radius - self.geom.MajorRadius()).Added(self.normal.Multiplied(z))
        if tube.Magnitude() < 1e-10:
            raise BoundaryError("The original toroidal gradient is singular at this physical station.")
        return tube.Normalized()


def _analytic_pairs(trims):
    kinds = [trim.adaptor.GetType() for trim in trims]
    analytics = {GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Torus}
    if kinds.count(GeomAbs_BSplineSurface) == 1:
        i = kinds.index(GeomAbs_BSplineSurface)
        return [(i, trims[i], trims[1 - i], Analytic.for_trim(trims[1 - i]))]
    if all(kind in analytics for kind in kinds):
        return [(i, trims[i], trims[1 - i], Analytic.for_trim(trims[1 - i])) for i in (0, 1)]
    raise BoundaryError("The two incident native supports have no supported implicit constraint.")


def _station(adaptor, free, analytic, implicit, t, movement, axis, limits=None):
    if axis is None:
        return _minimal_tangent_station(adaptor, free, analytic, implicit, t, movement, limits)
    xyz=adaptor.Value(t)
    uv0=free.pcurve.Value(t).Coord()
    bounds = list(limits) if limits is not None else list(free.surface.Bounds())
    # Analytic periodic supports admit the same lifted chart on either
    # side of their canonical wrap. Preserve the original stored coedge.
    for j, periodic in enumerate((free.surface.IsUPeriodic(), free.surface.IsVPeriodic())):
        if periodic and free.adaptor.GetType() != GeomAbs_BSplineSurface:
            bounds[2 * j:2 * j + 2] = [-math.inf, math.inf]
    if any(not bounds[2*j]-1e-12 <= x <= bounds[2*j+1]+1e-12 for j,x in enumerate(uv0)):
        raise BoundaryError('The stored trim needs a justified mathematical domain extension.')
    point=gp_Pnt();du,dv=gp_Vec(),gp_Vec()
    free.adaptor.D1(*uv0,point,du,dv)
    before=gp_Pnt(*point.Coord())
    sigma=implicit.signed(before)
    root=uv0[axis]
    if abs(sigma)>2e-11:
        derivative=(du,dv)[axis].Magnitude()
        if derivative<1e-12:
            raise BoundaryError('The original spline chart is singular along this coedge.')
        # A parameter corridor slightly wider than its pointwise allowable drift
        # helps locate a root on differently scaled spline charts.
        delta=2.0*movement/derivative
        lo,hi=max(bounds[2*axis],root-delta),min(bounds[2*axis+1],root+delta)
        if not lo<hi:
            raise BoundaryError('No physical parameter corridor lies inside the native support domain.')

        def eval_at(s):
            uv=list(uv0);uv[axis]=s
            return implicit.signed(free.adaptor.Value(*uv))
        grid=sorted(set(interval_samples(lo,hi,9)+[root]))
        values=[eval_at(s) for s in grid]
        brackets=[]
        for i,(a,b) in enumerate(zip(values,values[1:])):
            if a*b<=0:
                brackets.append((grid[i],grid[i+1],a,b))
        if not brackets:
            if lo==bounds[2*axis] or hi==bounds[2*axis+1]:
                raise BoundaryError('The seeded analytic root is outside the finite native support.')
            raise BoundaryError('No common analytic root exists within the bounded source branch.')
        adjacent=min(brackets,key=lambda item:min(abs(item[0]-root),abs(item[1]-root)))
        if any(a!=adjacent and all(abs(x-y)>1e-12 for x in a[:2] for y in adjacent[:2]) for a in brackets):
            raise BoundaryError('More than one distinct analytic root occurs inside the measured source corridor.')
        a,b,fa,fb=adjacent
        for _ in range(36):
            x=(a+b)*.5
            v=eval_at(x)
            if abs(v)<=1e-12:
                a=b=x;break
            if v*fa<=0:
                b,fb=x,v
            else:
                a,fa=x,v
        root=(a+b)*.5
    uv=list(uv0);uv[axis]=root
    lift=free.adaptor.Value(*uv)
    if max(lift.Distance(before), lift.Distance(xyz))>movement+1e-10:
        raise BoundaryError('The analytic support branch moves beyond the original 3D or lifted trim envelope.')
    uv_analytic=align_periodic(analytic.pcurve.Value(t),gp_Pnt2d(*ElSLib.Parameters_s(implicit.geom,lift)),analytic.adaptor)
    if analytic.adaptor.Value(*uv_analytic.Coord()).Distance(lift)>2e-9:
        raise BoundaryError('The solved point cannot be represented by the same native analytic face chart.')
    return lift,tuple(uv),uv_analytic.Coord()


def _minimal_tangent_station(adaptor, free, analytic, implicit, parameter, movement, limits):
    start = free.pcurve.Value(parameter).Coord()
    original = free.adaptor.Value(*start)
    guide = adaptor.Value(parameter)
    bounds = tuple(limits) if limits is not None else tuple(free.surface.Bounds())
    if any(not bounds[2 * i] - 1e-12 <= value <= bounds[2 * i + 1] + 1e-12
           for i, value in enumerate(start)):
        raise BoundaryError("The original chart station needs a verified finite support continuation.")
    uv = start
    for _ in range(20):
        point, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
        free.adaptor.D1(*uv, point, du, dv)
        residual = implicit.signed(point)
        if abs(residual) < 1e-11:
            break
        speed_u, speed_v = du.Magnitude(), dv.Magnitude()
        if min(speed_u, speed_v) < 1e-10:
            raise BoundaryError("The native spline tangent metric is singular.")
        tangent_u, tangent_v = du.Multiplied(1. / speed_u), dv.Multiplied(1. / speed_v)
        mixed = tangent_u.Dot(tangent_v)
        determinant = 1. - mixed * mixed
        if determinant < 1e-8:
            raise BoundaryError("The native spline derivatives do not define a stable local chart.")
        normal = implicit.normal_at(point)
        dot_u, dot_v = normal.Dot(tangent_u), normal.Dot(tangent_v)
        along_u = (dot_u - mixed * dot_v) / determinant
        along_v = (dot_v - mixed * dot_u) / determinant
        metric = dot_u * along_u + dot_v * along_v
        if metric < 1e-10:
            raise BoundaryError("The native supports are locally tangent at an unresolved station.")
        update = (-residual * along_u / (metric * speed_u), -residual * along_v / (metric * speed_v))
        for rate in (1., .5, .25, .125, .0625, .03125, .015625):
            trial = tuple(max(bounds[2 * axis], min(bounds[2 * axis + 1], value + rate * change))
                          for axis, (value, change) in enumerate(zip(uv, update)))
            proposal = free.adaptor.Value(*trial)
            if (max(proposal.Distance(original), proposal.Distance(guide)) <= movement + 1e-10
                    and abs(implicit.signed(proposal)) < abs(residual)):
                uv = trial
                break
        else:
            raise BoundaryError("No converging tangent step stays inside the original physical trim envelope.")
    else:
        raise BoundaryError("The original physical spline tangent branch did not converge.")
    if max(point.Distance(original), point.Distance(guide)) > movement + 1e-10:
        raise BoundaryError("The solved tangent branch leaves the original physical trim envelope.")
    other_uv = align_periodic(analytic.pcurve.Value(parameter),
                              gp_Pnt2d(*ElSLib.Parameters_s(implicit.geom, point)), analytic.adaptor)
    if analytic.adaptor.Value(*other_uv.Coord()).Distance(point) > 2e-9:
        raise BoundaryError("The solved point disagrees with the retained native analytic chart.")
    return point, uv, other_uv.Coord()


def _solve(edge, trims, pair, axis, target, limits=None):
    idx, free, other, implicit = pair
    reference,first,last=edge_range(edge)
    movement=BRep_Tool.Tolerance_s(edge)
    guide=BRep_Tool.Curve_s(edge,first,last)
    method = {GeomAbs_Plane: 'seeded-implicit-plane', GeomAbs_Cone: 'seeded-implicit-cone',
              GeomAbs_Torus: 'seeded-implicit-torus', GeomAbs_Cylinder: 'seeded-implicit-cylinder'}[implicit.kind]
    params=set(refined_projection_parameters(guide,free,first,last))
    guard=4e-12*max(abs(first),abs(last),last-first)
    cases={}
    for _ in range(7):
        times=[first]
        for i in sorted(params):
            if i-times[-1]>guard and last-i>guard:
                times.append(i)
        times.append(last)
        if len(times)>1400:
            raise BoundaryError('The full branch fitting exceeds its bounded knot refinement.')
        for t in times:
            if t not in cases:
                cases[t]=_station(reference,free,other,implicit,t,movement,axis,limits)
        xyz=interpolate_strip_samples(times,[cases[t][0] for t in times])
        rebuilt=[interpolate_strip_samples(times,[cases[t][k] for t in times],uv=True) for k in (1,2)]
        original=trims
        extension = None
        if limits is not None:
            proposed = _measured_domain(free, rebuilt[0], first, last)
            if proposed != tuple(free.surface.Bounds()):
                updated,extension=continue_finite_support(free.surface, proposed)
                trims=list(original);trims[idx]=replace(free, surface=updated,
                    adaptor=GeomAdaptor_Surface(updated), projector=ShapeAnalysis_Surface(updated))
        if idx: rebuilt.reverse()
        fit=GeomAdaptor_Curve(xyz,first,last)
        errors=[deviation_witness(fit,Geom2dAdaptor_Curve(c,first,last),row.adaptor) for c,row in zip(rebuilt,trims)]
        sample_grid=sorted(set(curve_samples((guide,xyz),first,last,129)
                               +[(a+b)*.5 for a,b in zip(times,times[1:])]))
        drift=max(reference.Value(t).Distance(fit.Value(t)) for t in sample_grid)
        old_lift=max((row.adaptor.Value(*row.pcurve.Value(t).Coord()).Distance(
            row.adaptor.Value(*pc.Value(t).Coord())) for pc,row in zip(rebuilt,trims) for t in sample_grid))
        if max(e[0] for e in errors)<target and max(drift,old_lift)<=movement+1e-10:
            vertex=endpoint_deviation(edge,xyz,first,last)
            proof={'family':method,'chosenFreeParameter':axis if axis is not None else "minimum-world-tangent",
                   'stations':len(times),
                   'maxCurveOnSurfaceMm':max(e[0] for e in errors),
                   'maxSourceTraceDisplacementMm':drift,'maxSourceCoedgeDisplacementMm':old_lift,
                   'maxEndpointDeviationMm':vertex,'sourceToleranceMm':movement}
            if extension:
                proof['continuedSupport']={**extension,'faceIndex':free.face_index}
            return CommonBoundary(xyz,tuple(TrimResult(c,e[0],method) for c,e in zip(rebuilt,errors)),drift,old_lift,method),proof
        trims=original
        witnesses=[t for value,t in errors if t is not None and value>=target]
        if not witnesses:
            raise BoundaryError('Whole knot-span samples exceed the native coedge displacement envelope.')
        for t in witnesses:
            i=bisect_left(times,t);a,b=times[max(0,i-1)],times[min(i,len(times)-1)]
            params.update((t,(a+t)*.5,(b+t)*.5))
    raise BoundaryError('The whole implicit branch could not fit both source coedges under the stock budget.')



def _continued_corridor(trim):
    """One original clamped spline span, a numerical search footprint only."""
    support=trim.surface
    limits=list(support.Bounds())
    for axis in (0,1):
        knot=support.UKnot if not axis else support.VKnot
        multiplicity=support.UMultiplicity if not axis else support.VMultiplicity
        count=support.NbUKnots() if not axis else support.NbVKnots()
        degree=support.UDegree() if not axis else support.VDegree()
        periodic=support.IsUPeriodic() if not axis else support.IsVPeriodic()
        if count<2 or periodic:
            continue
        if multiplicity(1)==degree+1:
            limits[2*axis] -= knot(2)-knot(1)
        if multiplicity(count)==degree+1:
            limits[2*axis+1] += knot(count)-knot(count-1)
    return tuple(limits)


def _measured_domain(trim, guide, first, last):
    original=tuple(trim.surface.Bounds())
    # The candidate UV curve's positive B-spline control hull contains its
    # entire chart footprint, not just the sampled panel.
    seeds=[guide.Pole(i).Coord() for i in range(1,guide.NbPoles()+1)]
    seeds.extend(trim.pcurve.Value(t).Coord() for t in interval_samples(first,last,129))
    needed=list(original)
    for axis in (0,1):
        low=min(x[axis] for x in seeds)
        high=max(x[axis] for x in seeds)
        if low < original[2*axis]-1e-12:
            needed[2*axis]=low-3e-12
        if high > original[2*axis+1]+1e-12:
            needed[2*axis+1]=high+3e-12
    return tuple(needed)



def fit_analytic_boundary(edge, trims, fit_mm=4e-8):
    """Return one common 3-D guide and native trims, with any exact domain continuation."""
    if (len(trims) != 2 or not BRep_Tool.SameParameter_s(edge) or not BRep_Tool.SameRange_s(edge)
            or any(t.protected or BRep_Tool.IsClosed_s(edge, t.face) for t in trims)):
        raise BoundaryError("A seeded analytic intersection needs two editable, non-seam native trims.")
    adaptor, first, last = edge_range(edge)
    budget = BRep_Tool.Tolerance_s(edge)
    fit_mm = min(fit_mm, 0.7 * budget)
    if not math.isfinite(fit_mm) or fit_mm <= 0:
        raise BoundaryError("The analytic boundary has no finite native fit budget.")
    failures = []
    for pair in _analytic_pairs(trims):
        _, source, retained, implicit = pair
        spline = source.adaptor.GetType() == GeomAbs_BSplineSurface
        corridors = (None, _continued_corridor(source)) if spline else (None,)
        for limits in corridors:
            for axis in ((0, 1, None) if spline else (0, 1)):
                try:
                    for t in interval_samples(first, last, 17):
                        _station(adaptor, source, retained, implicit, t, budget, axis, limits)
                    return _solve(edge, trims, pair, axis, fit_mm, limits)
                except NATIVE_ERRORS as error:
                    failures.append(str(error) or type(error).__name__)
    raise BoundaryError(" ".join(dict.fromkeys(failures)))
