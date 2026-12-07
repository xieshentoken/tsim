"""Whole-support preimage refinement must retain every possible sheet."""
from pathlib import Path
import sys,unittest
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(next((Path.home()/'ThermalSim/runtime/ocp').glob('*/python'))),str(ROOT/'src/engine/cad')]
from OCP.collections import Array2_gp_Pnt,Array1_double,Array1_int
from OCP.gp import gp_Pnt
from OCP.Geom import Geom_BSplineSurface
from contact_bernstein import RationalSurface,rational
from contact_projection_remainder import support_projection


def surface(y_poles):
    poles=Array2_gp_Pnt(1,3,1,2)
    for i,y in enumerate(y_poles,1):
        for j,z in enumerate((0.,1.),1):poles.SetValue(i,j,gp_Pnt((i-1)/2,y,z))
    knots=Array1_double(1,2);knots.SetValue(1,0.);knots.SetValue(2,1.)
    um,vm=Array1_int(1,2),Array1_int(1,2)
    for i in (1,2):um.SetValue(i,3);vm.SetValue(i,2)
    return RationalSurface(Geom_BSplineSurface(poles,knots,knots,um,vm,2,1))


class Preimages(unittest.TestCase):
    def test_local_unique_graph_certified_after_complete_hull_refinement(self):
        s=surface((0.,0.,1.)) # Y=u^2, Z=v; derivative zero only far outside footprint.
        p=support_projection(s,list(map(rational,(0.,.3,.5))),((1,0,0),(0,1,0),(0,0,1)),.02,0.)
        self.assertIsNotNone(p)
        self.assertGreater(p['exactSubdivisionDepth'],0)
        lo,hi,v0,v1=p['preimageRectangle']
        for u in [.28**.5,.3**.5,.32**.5]:self.assertTrue(lo<=u<=hi)
        self.assertTrue(v0<=.48<=.52<=v1)

    def test_two_actual_sheets_never_become_one_certified_graph(self):
        s=surface((.25,-.25,.25)) # Y=(u-.5)^2, two preimages for every positive Y.
        self.assertIsNone(support_projection(s,list(map(rational,(0.,.1,.5))),((1,0,0),(0,1,0),(0,0,1)),.01,0.))

    def test_empty_preimage_rejected(self):
        self.assertIsNone(support_projection(surface((0.,0.,1.)),list(map(rational,(0.,2.,.5))),((1,0,0),(0,1,0),(0,0,1)),.01,0.))


if __name__=='__main__':unittest.main()
