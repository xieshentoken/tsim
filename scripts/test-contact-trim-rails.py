"""Native exact constant-coordinate trim exclusion without endpoint clamping."""
from pathlib import Path
import sys,unittest
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(next((Path.home()/'ThermalSim/runtime/ocp').glob('*/python'))),str(ROOT/'src/engine/cad')]
from OCP.collections import Array1_gp_Pnt2d,Array1_double,Array1_int
from OCP.gp import gp_Pnt2d
from OCP.Geom2d import Geom2d_BSplineCurve
from contact_graph_trim import trim_enclosures,excludes,CoordinateRailHull


def curve(points,weights=None):
    poles=Array1_gp_Pnt2d(1,3)
    for i,p in enumerate(points,1):poles.SetValue(i,gp_Pnt2d(*p))
    knots=Array1_double(1,2);knots.SetValue(1,0.);knots.SetValue(2,1.)
    mult=Array1_int(1,2);mult.SetValue(1,3);mult.SetValue(2,3)
    if weights:
        values=Array1_double(1,3)
        for i,w in enumerate(weights,1):values.SetValue(i,w)
        return Geom2d_BSplineCurve(poles,values,knots,mult,2,False)
    return Geom2d_BSplineCurve(poles,knots,mult,2,False)


class Rails(unittest.TestCase):
    def test_extended_polynomial_rail_excludes_full_rectangle(self):
        c=curve([(.125,0),(.125,.4),(.125,1)])
        piece,=trim_enclosures(c,-.1,1.1)
        self.assertIsInstance(piece,CoordinateRailHull)
        self.assertTrue(excludes(piece,(.2,.3,-100,100)))
        self.assertTrue(all(c.Value(t).X()==.125 for t in [-.1,0,.5,1,1.1]))

    def test_rail_touching_rectangle_stays_unresolved(self):
        c=curve([(.125,0),(.125,.4),(.125,1)])
        piece,=trim_enclosures(c,-1e-12,1+1e-12)
        self.assertFalse(excludes(piece,(.125,.3,0,1)))
        self.assertFalse(excludes(piece,(.1,.125,0,1)))

    def test_rational_extrapolation_keeps_existing_rejection(self):
        c=curve([(.125,0),(.125,.4),(.125,1)],[1.,2.,1.])
        with self.assertRaisesRegex(ValueError,'leaves the persisted'):
            trim_enclosures(c,-1e-12,1.)

    def test_nearly_constant_coordinate_is_not_accepted(self):
        c=curve([(.125,0),(.125+1e-15,.4),(.125,1)])
        with self.assertRaisesRegex(ValueError,'leaves the persisted'):
            trim_enclosures(c,-1e-12,1.)

    def test_unextended_curve_keeps_complete_bernstein_controls(self):
        pieces=trim_enclosures(curve([(.125,0),(.125,.4),(.125,1)]),0.,1.)
        self.assertIsInstance(pieces[0],list)
        self.assertFalse(excludes(pieces[0],(.1,.2,.3,.6)))


if __name__=='__main__':unittest.main()
