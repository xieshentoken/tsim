"""Exact arithmetic regression, independent of CAD sampling and native runtime."""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src/engine/cad'))
from contact_bernstein import Q,RationalSurface,projected_graph_bounds,multiply,subtract,outward
from math import comb
class P:
    def __init__(self,p):self.p=p
    def Coord(self):return self.p
class Surface:
    def __init__(self,rational=False,periodic=False):self.rational=rational;self.periodic=periodic
    def UDegree(self):return 1
    def VDegree(self):return 3
    def NbUPoles(self):return 2
    def NbVPoles(self):return 4
    def NbUKnots(self):return 2
    def NbVKnots(self):return 2
    def UKnot(self,i):return i-1
    def VKnot(self,i):return i-1
    def UMultiplicity(self,i):return 2
    def VMultiplicity(self,i):return 4
    def IsUPeriodic(self):return self.periodic
    def IsVPeriodic(self):return False
    def Weight(self,i,j):return i if self.rational else 1
    def Pole(self,i,j):return P((float((Q(0),Q(0),Q(1,3),Q(1))[j-1]),i-1,(j-1)/3))
def evaluate(controls,u,v):
    p,q=len(controls)-1,len(controls[0])-1
    return tuple(sum(Q(comb(p,i))*u**i*(1-u)**(p-i)*Q(comb(q,j))*v**j*(1-v)**(q-j)*controls[i][j][c] for i in range(p+1) for j in range(q+1)) for c in range(4))
for rational in (False,True):
    surface=RationalSurface(Surface(rational))
    rect=Q(1,4),Q(3,4),Q(1,5),Q(4,5)
    parts=list(surface.bezier(rect));assert len(parts)==1
    _,controls=parts[0]
    for u,v in [(Q(0),Q(0)),(Q(1),Q(1)),(Q(1,7),Q(2,9)),(Q(3,8),Q(7,11))]:
        original=surface.value(rect[0]+u*(rect[1]-rect[0]),rect[2]+v*(rect[3]-rect[2]))
        assert original==evaluate(controls,u,v)
    point,derivatives=surface.derivatives(Q(1,2),Q(1,2))
    assert derivatives[0][1]>0 and abs(float(derivatives[1][2])-1)<1e-14
    bounds=projected_graph_bounds(surface,rect,[0,0,0],[0,0])
    assert min(bounds['jacobianMinima'])>0
    assert bounds['height'][0]<=point[0]<=bounds['height'][1]
    assert bounds['edges'][0]<bounds['edges'][1] and bounds['edges'][2]<bounds['edges'][3]
try:RationalSurface(Surface(periodic=True));raise AssertionError('Periodic support accepted without a seam proof')
except ValueError:pass
class C0Seam(Surface):
    def VDegree(self):return 1
    def NbVPoles(self):return 3
    def NbVKnots(self):return 3
    def VKnot(self,i):return (0,.5,1)[i-1]
    def VMultiplicity(self,i):return (2,1,2)[i-1]
    def Pole(self,i,j):return P((0,i-1,(0,.5,1)[j-1]))
seam=projected_graph_bounds(RationalSurface(C0Seam()),(0,1,0,1),[0,0,0],[0,0])
assert seam['patches']==2 and min(seam['nonC1StrongMonotonicityMinima'])>0
class UnboundedSymmetricSeam(C0Seam):
    def Pole(self,i,j):return P((0,i-1+(0,10,0)[j-1],(0,.5,1)[j-1]))
try:projected_graph_bounds(RationalSurface(UnboundedSymmetricSeam()),(0,1,0,1),[0,0,0],[0,0]);raise AssertionError('Non-C1 support accepted without a complete monotonicity bound')
except ValueError:pass
class Folded(Surface):
    def Pole(self,i,j):
        p=super().Pole(i,j).Coord();return P((p[0],-p[1],p[2]))
try:projected_graph_bounds(RationalSurface(Folded()),(0,1,0,1),[0,0,0],[0,0]);raise AssertionError('Negative Jacobian accepted')
except ValueError:pass
assert multiply([[Q(0)],[Q(1)]],[[Q(0)],[Q(1)]])==[[Q(0)],[Q(0)],[Q(1)]]
assert subtract([[Q(2)]],[[Q(1)]])==[[Q(1)]]
for value in [Q(1,3),Q(-1,3),Q(10**100+1,10**90)]:assert Q.from_float(outward(value))<=value<=Q.from_float(outward(value,True))
from contact_projection_remainder import support_projection
xyz = ((1,0,0), (0,1,0), (0,0,1))
site = (Q(0),Q(1,2),Q(1,4))
one = support_projection(RationalSurface(C0Seam()),site,xyz,Q(1,20),Q(1,1000))
assert one and one['possibleSpans']==1 and one['totalSpans']==2
assert not support_projection(RationalSurface(C0Seam()),(Q(0),Q(4),Q(4)),xyz,Q(1,20),0)
class TwoSheets(C0Seam):
    def Pole(self,i,j):return P(((j-1)/2,i-1,(0,1,0)[j-1]))
assert not support_projection(RationalSurface(TwoSheets()),site,xyz,Q(1,20),Q(1,1000))
from owned_graph_side import GraphSide
graph = GraphSide(RationalSurface(C0Seam()),(0,1,0,1),(-1,0,0,1,1,1))
assert graph.side((Q(-1,10**15),Q(1,2),Q(1,2))) == -1
assert graph.side((Q(1,10**15),Q(1,2),Q(1,2))) == 1
assert graph.side((0,Q(1,2),Q(1,2))) is None
assert graph.side((1,2,Q(1,2))) is None
print('PASS exact rational knot-span conversion, homogeneous weights, derivatives, full Jacobian hulls, fold/periodic rejection and outward bounds')

from ruled_cylinder_certificate import certify_cylinder_pcurve, certify_segment

ruled = RationalSurface(C0Seam())
cylinder = ((0, 0, 0), (0, 0, 2), 1)
on_cylinder = certify_segment(ruled, (0, .5), [1, 1], *cylinder, [(0, 1, 0), (0, 1, .5)])
assert on_cylinder["distanceToCylinderUpperMm"] == 0
assert on_cylinder["curveToStoredPcurveUpperMm"] == 0

# The same endpoint values can hide a displacement halfway across the span.
deviating = certify_segment(ruled, (0, .5), [1, 0, 1], *cylinder,
                            [(0, 1, 0), (0, 1, .5)], v_controls=(0, .26, .5))
assert deviating["distanceToCylinderUpperMm"] >= .5
assert deviating["curveToStoredPcurveUpperMm"] >= .5
assert deviating["storedVLiftDriftUpperMm"] >= .01
try:
    certify_segment(ruled, (0, 1), [1, 1], *cylinder)
except ValueError:
    pass
else:
    raise AssertionError("A certificate crossed a knot boundary without splitting the span")
frame = ((0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 0, 1), 1)
straight = [(1, 0, 0), (1, 0, 1)]
assert certify_cylinder_pcurve([0, 0], [0, 1], straight, *frame) == 0
bulged = certify_cylinder_pcurve([0, .5, 0], [0, 1], straight, *frame)
assert .24 < bulged < .52
print('PASS whole-span cylinder distance and curve-to-pcurve bounds including stored V drift')
