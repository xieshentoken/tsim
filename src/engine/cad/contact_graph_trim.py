"""Full native UV trim exclusion using rational Bernstein curve hulls.

A single native IN witness labels a connected rectangle only after every
oriented trim curve is proved disjoint from that complete rectangle.
"""
from math import comb
from OCP.BRep import BRep_Tool
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.TopAbs import TopAbs_EDGE,TopAbs_IN
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.Geom2d import Geom2d_BSplineCurve,Geom2d_Line,Geom2d_TrimmedCurve,Geom2d_Circle
from OCP.gp import gp_Pnt2d
from contact_bernstein import Q,rational,active_basis,inverse_bernstein


def split_curve(controls):
    levels=[controls]
    while len(levels[-1])>1:
        values=levels[-1];levels.append([tuple((a+b)/2 for a,b in zip(values[i],values[i+1])) for i in range(len(values)-1)])
    return [level[0] for level in levels],[level[-1] for level in reversed(levels)]


def excludes(controls,rectangle,depth=20):
    if isinstance(controls,(CircleHull,CoordinateRailHull)):return controls.excludes(rectangle)
    xs=[p[0]/p[2] for p in controls];ys=[p[1]/p[2] for p in controls]
    u0,u1,v0,v1=rectangle
    if max(xs)<u0 or min(xs)>u1 or max(ys)<v0 or min(ys)>v1:return True
    if depth<=0:return False
    if u0<=min(xs)<=max(xs)<=u1 and v0<=min(ys)<=max(ys)<=v1:return False
    a,b=split_curve(controls)
    return excludes(a,rectangle,depth-1) and excludes(b,rectangle,depth-1)


class CircleHull:
    """A whole-circle enclosure safely covers any trimmed native circle arc."""
    def __init__(self,curve):
        circle=curve.Circ2d();self.centre=tuple(map(rational,circle.Location().Coord()))
        axes=[tuple(map(rational,d.Coord())) for d in (circle.Axis().XDirection(),circle.Axis().YDirection())]
        norms=[sum(d*d for d in axis) for axis in axes];cross=abs(sum(a*b for a,b in zip(*axes)));radius=rational(circle.Radius())**2
        self.radius_squared_bounds=(radius*(min(norms)-cross),radius*(max(norms)+cross))

    def excludes(self,rectangle):
        u0,u1,v0,v1=map(rational,rectangle);squared=[]
        for centre,lo,hi in zip(self.centre,(u0,v0),(u1,v1)):
            squared.append((Q(0) if lo<=centre<=hi else min((lo-centre)**2,(hi-centre)**2),max((lo-centre)**2,(hi-centre)**2)))
        return sum(p[0] for p in squared)>self.radius_squared_bounds[1] or sum(p[1] for p in squared)<self.radius_squared_bounds[0]


class CoordinateRailHull:
    """An exact constant coordinate excludes a trim, including its end extension.

    Equal persisted polynomial poles give a constant coordinate in every
    terminal polynomial, including native nonperiodic extrapolation. No
    endpoint clamping or native tolerance is used. Touching stays unresolved.
    """
    def __init__(self,coordinates):
        self.coordinates=coordinates

    def excludes(self,rectangle):
        return any(value<rectangle[axis*2] or value>rectangle[axis*2+1]
                   for axis,value in self.coordinates)


def trim_enclosures(curve,first,last):
    if isinstance(curve,Geom2d_TrimmedCurve):return trim_enclosures(curve.BasisCurve(),first,last)
    if isinstance(curve,Geom2d_Circle):return [CircleHull(curve)]
    if isinstance(curve,Geom2d_BSplineCurve) and not curve.IsPeriodic() and not curve.IsRational():
        # Some original STEP trims extend beyond their stored knot domain.
        # A constant-coordinate identity remains exact there; other curves
        # keep the existing fail-closed Bernstein domain check.
        if first<curve.FirstParameter() or last>curve.LastParameter():
            poles=[tuple(map(rational,curve.Pole(i).Coord())) for i in range(1,curve.NbPoles()+1)]
            fixed=[(axis,poles[0][axis]) for axis in range(2)
                   if all(p[axis]==poles[0][axis] for p in poles)]
            if fixed:
                return [CoordinateRailHull(fixed)]
    return list(curve_beziers(curve,first,last))


def curve_beziers(curve,first,last):
    first,last=map(rational,(first,last))
    if isinstance(curve,Geom2d_TrimmedCurve):
        yield from curve_beziers(curve.BasisCurve(),first,last)
        return
    if isinstance(curve,Geom2d_Line):
        line=curve.Lin2d();origin=tuple(map(rational,line.Location().Coord()));direction=tuple(map(rational,line.Direction().Coord()))
        yield [tuple(p+t*d for p,d in zip(origin,direction))+(Q(1),) for t in (first,last)]
        return
    if not isinstance(curve,Geom2d_BSplineCurve) or curve.IsPeriodic():
        raise ValueError("A trim needs a separately certified non-B-spline/periodic curve enclosure: "+type(curve).__name__)
    degree,count=curve.Degree(),curve.NbPoles()
    knots=tuple(rational(curve.Knot(i)) for i in range(1,curve.NbKnots()+1) for _ in range(curve.Multiplicity(i)))
    controls=[]
    for i in range(1,count+1):
        weight=rational(curve.Weight(i))
        if weight<=0:raise ValueError("A trim has a nonpositive rational weight")
        controls.append(tuple(rational(c)*weight for c in curve.Pole(i).Coord())+(weight,))
    cuts=sorted({first,last}|{k for k in knots if first<k<last});inverse=inverse_bernstein(degree)
    for a,b in zip(cuts,cuts[1:]):
        values=[]
        for j in range(degree+1):
            t=a+(b-a)*Q(j,degree) if degree else a;basis=active_basis(knots,degree,count,t)
            values.append(tuple(sum(value*controls[i][c] for i,value in basis) for c in range(3)))
        result=[tuple(sum(inverse[i][j]*values[j][c] for j in range(degree+1)) for c in range(3)) for i in range(degree+1)]
        if any(p[2]<=0 for p in result):raise ValueError("A trim denominator lacks a positive Bernstein enclosure")
        yield result


class NativeTrimDomain:
    def __init__(self,face):
        self.face=face;self.edges=[];explorer=TopExp_Explorer(face,TopAbs_EDGE)
        while explorer.More():
            edge=TopoDS.Edge(explorer.Current());first,last=BRep_Tool.Range_s(edge,face)
            curve=BRep_Tool.CurveOnSurface_s(edge,face,first,last)
            if curve is None:raise ValueError("Native trim pcurve is missing")
            self.edges.append(trim_enclosures(curve,first,last));explorer.Next()
        if not self.edges:raise ValueError("Source face has no complete trim perimeter")

    def certify(self,rectangle):
        rectangle=tuple(map(rational,rectangle));middle=(float((rectangle[0]+rectangle[1])/2),float((rectangle[2]+rectangle[3])/2))
        if BRepClass_FaceClassifier(self.face,gp_Pnt2d(*middle),1e-12).State()!=TopAbs_IN:
            return {'passed':False,'reason':'native-uv-interior-witness-unresolved'}
        for count,pieces in enumerate(self.edges):
            if not all(excludes(piece,rectangle) for piece in pieces):
                return {'passed':False,'reason':'complete-native-trim-intersects-or-cannot-exclude-rectangle','edge':count}
        return {'passed':True,'nativeTrimEdges':len(self.edges),'bezierPieces':sum(map(len,self.edges)),'method':'exact-rational-pcurve-hulls-and-connected-native-uv-interior'}


def certify_trim_rectangle(face,rectangle):
    try:return NativeTrimDomain(face).certify(rectangle)
    except ValueError as error:return {'passed':False,'reason':str(error)}
