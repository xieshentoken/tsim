"""Fixed-curve inversion rejection and a real native Gmsh circle check."""
import math,os,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src/engine/cad'))
from native_curve_parameters import closest_curve_parameter
class Model:
    def getClosestPoint(self,*args):return [math.cos(.7),math.sin(.7),0.],[2.13e-314]
    def getParametrization(self,*args):return [.7]
    def getParametrizationBounds(self,*args):return [0.],[2*math.pi]
    def getValue(self,dim,curve,param):return [math.cos(param[0]),math.sin(param[0]),0.]
class Api:
    model=Model()
class Test(unittest.TestCase):
    def test_garbage_returned_parameter_is_not_used(self):
        point,t,d=closest_curve_parameter(Api(),1,[1.1*math.cos(.7),1.1*math.sin(.7),0],maximum_projection_residual=1e-10)
        self.assertLess(math.dist(point,[math.cos(.7),math.sin(.7),0]),1e-15);self.assertEqual(t,.7);self.assertAlmostEqual(d,.1)
    def test_invalid_inverse_is_rejected(self):
        class Broken(Model):
            def getParametrization(self,*args):return [1.]
        api=Api();api.model=Broken()
        with self.assertRaisesRegex(ValueError,'backsubstitution'):closest_curve_parameter(api,1,[1,0,0],maximum_projection_residual=1e-10)
    def test_native_circle(self):
        if not os.environ.get('GMSH_PYTHON_DIR'):self.skipTest('Set GMSH_PYTHON_DIR for native verification')
        sys.path.insert(0,os.environ['GMSH_PYTHON_DIR']);import gmsh
        gmsh.initialize(readConfigFiles=False)
        try:
            gmsh.option.setNumber('General.Terminal',0);gmsh.model.add('curve-parameter-test');tag=gmsh.model.occ.addCircle(0,0,0,1);gmsh.model.occ.synchronize()
            for angle in (.3,1.7,4.8):
                xyz=[1.01*math.cos(angle),1.01*math.sin(angle),0];point,t,d=closest_curve_parameter(gmsh,tag,xyz,maximum_projection_residual=1e-9)
                self.assertLess(math.dist(point,[math.cos(angle),math.sin(angle),0]),1e-9);self.assertAlmostEqual(d,.01,places=9)
        finally:gmsh.finalize()
if __name__=='__main__':unittest.main()
