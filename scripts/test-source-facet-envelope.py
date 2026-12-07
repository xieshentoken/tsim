"""Analytic observable checks for complete finite CAD/facet error bounds."""
import os
from pathlib import Path
import sys
import unittest

for key in ('THERMAL_OCP_PYTHON_DIR', 'THERMAL_NUMERIC_PYTHON_DIR'):
    if os.environ.get(key):
        sys.path.insert(0, os.environ[key])
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'src/engine/cad'))


@unittest.skipUnless(os.environ.get('THERMAL_OCP_PYTHON_DIR') and os.environ.get('THERMAL_NUMERIC_PYTHON_DIR'), 'Managed CAD and numeric runtimes required.')
class FiniteFacetEnvelope(unittest.TestCase):
    def test_exact_offset_plane_is_enclosed_over_every_point(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.gp import gp_Pln, gp_Ax3, gp_Pnt, gp_Dir
        from source_facet_envelope import SourceFacetEncloser
        plane = gp_Pln(gp_Ax3(gp_Pnt(0, 0, 0), gp_Dir(0, 1, 0), gp_Dir(1, 0, 0)))
        face = BRepBuilderAPI_MakeFace(plane, 0, 1, -1, 0).Face()
        enclosure = SourceFacetEncloser(face, [.05, .95, -.95, -.05], height_axis=1, chart_axes=(0, 2), parameter_flips=(False, True))
        offset = .0001
        bound = enclosure.enclose([[.2, offset, .2], [.8, offset, .2], [.2, offset, .8]])
        self.assertLessEqual(bound['meshMinusSourceHeightBoundsMm'][0], offset)
        self.assertGreaterEqual(bound['meshMinusSourceHeightBoundsMm'][1], offset)
        self.assertAlmostEqual(bound['maximumDistanceToSourceUpperBoundMm'], offset, places=13)
        from fractions import Fraction
        exact_offset = Fraction.from_float(offset)+Fraction(1, 2**80)
        exact = enclosure.enclose([[Fraction(1, 5), exact_offset, Fraction(1, 5)], [Fraction(4, 5), exact_offset, Fraction(1, 5)], [Fraction(1, 5), exact_offset, Fraction(4, 5)]])
        self.assertGreaterEqual(Fraction.from_float(exact['meshMinusSourceHeightBoundsMm'][1]), exact_offset)
        self.assertLessEqual(Fraction.from_float(exact['meshMinusSourceHeightBoundsMm'][0]), exact_offset)

    def test_curved_source_bound_contains_known_interior_chord_error(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.Geom import Geom_BSplineSurface
        from OCP.collections import Array2_gp_Pnt, Array1_double, Array1_int
        from OCP.gp import gp_Pnt
        from source_facet_envelope import SourceFacetEncloser
        poles = Array2_gp_Pnt(1, 3, 1, 2)
        curvature = .01
        for i in range(3):
            for j in range(2):
                poles.SetValue(i+1, j+1, gp_Pnt(i/2, curvature if i == 2 else 0, j))
        knots = Array1_double(1, 2)
        knots.SetValue(1, 0)
        knots.SetValue(2, 1)
        um, vm = Array1_int(1, 2), Array1_int(1, 2)
        for index in (1, 2):
            um.SetValue(index, 3)
            vm.SetValue(index, 2)
        surface = Geom_BSplineSurface(poles, knots, knots, um, vm, 2, 1, False, False)
        face = BRepBuilderAPI_MakeFace(surface, 0, 1, 0, 1, 1e-9).Face()
        enclosure = SourceFacetEncloser(face, [.05, .95, .05, .95], height_axis=1, chart_axes=(0, 2))
        bound = enclosure.enclose([[.2, curvature*.2**2, .2], [.8, curvature*.8**2, .2], [.2, curvature*.2**2, .8]])
        analytic_interior_error = curvature*.3**2
        self.assertGreaterEqual(bound['maximumDistanceToSourceUpperBoundMm'], analytic_interior_error)
        self.assertLess(bound['maximumDistanceToSourceUpperBoundMm'], .002)
        with self.assertRaisesRegex(ValueError, 'unique inverse'):
            enclosure.enclose([[1.1, 0, .2], [1.2, 0, .2], [1.1, 0, .3]])

    def test_rejects_axes_and_empty_projection(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.gp import gp_Pln, gp_Ax3, gp_Pnt, gp_Dir
        from source_facet_envelope import SourceFacetEncloser
        face = BRepBuilderAPI_MakeFace(gp_Pln(gp_Ax3(gp_Pnt(), gp_Dir(0, 1, 0), gp_Dir(1, 0, 0))), 0, 1, -1, 0).Face()
        with self.assertRaisesRegex(ValueError, 'distinct'):
            SourceFacetEncloser(face, [.05, .95, -.95, -.05], height_axis=1, chart_axes=(1, 2))
        enclosure = SourceFacetEncloser(face, [.05, .95, -.95, -.05], height_axis=1, chart_axes=(0, 2), parameter_flips=(False, True))
        with self.assertRaisesRegex(ValueError, 'nonempty graph projection'):
            enclosure.enclose([[.2, 0, .2], [.2, 0, .3], [.2, 0, .4]])


if __name__ == '__main__':
    unittest.main()
