import os,sys,unittest
from pathlib import Path
if os.environ.get('THERMAL_NUMERIC_PYTHON_DIR'):sys.path.insert(0,os.environ['THERMAL_NUMERIC_PYTHON_DIR'])
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src/engine/cad'))
import numpy as np
from local_junction_hex_fem import conduction,assemble
class Coupon(unittest.TestCase):
    def setUp(self):
        self.points=np.array([[x,y,z] for x in (0,.4,1) for y in (0,1) for z in (0,1)])
        self.cells=np.array([[0,4,6,2,1,5,7,3],[4,8,10,6,5,9,11,7]])
    def test_exact_two_material_series_flux_and_conservation(self):
        k={0:.28,1:.02551};r=conduction(self.points,self.cells,[0,1],k,[0,1,2,3],[8,9,10,11]);expected=1e-6/(.0004/k[0]+.0006/k[1]);self.assertLess(abs(r['hotFluxW']/expected-1),1e-11);self.assertLess(r['relativeEnergyImbalance'],1e-11);self.assertAlmostEqual(r['materialVolumesMm3'][0],.4,places=12)
    def test_single_hex_with_all_boundary_nodes_prescribed(self):
        r=conduction(self.points[:8],self.cells[:1],[0],{0:.28},[0,1,2,3],[4,5,6,7])
        self.assertAlmostEqual(r['hotFluxW'],.28*1e-6/.0004,places=14);self.assertEqual(r['iterations'],0)
    def test_rejects_non_integer_material_tags(self):
        with self.assertRaisesRegex(ValueError,'material tag'):assemble(self.points,self.cells,[.5,.8],{.5:.28,.8:.02551})
    def test_rejects_non_positive_physical_hex(self):
        wrong=self.cells.copy();wrong[0]=wrong[0][[1,0,3,2,5,4,7,6]]
        with self.assertRaisesRegex(ValueError,'Jacobian'):assemble(self.points,wrong,[0,1],{0:.28,1:.02551})
    def test_rejects_missing_material_and_overlapping_temperatures(self):
        with self.assertRaisesRegex(ValueError,'conductivity'):assemble(self.points,self.cells,[0,1],{0:.28})
        with self.assertRaisesRegex(ValueError,'disjoint'):conduction(self.points,self.cells,[0,1],{0:.28,1:.02551},[0],[0])
if __name__=='__main__':unittest.main()
