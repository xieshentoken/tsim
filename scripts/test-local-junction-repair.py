"""Behavioral checks for bounded CAD junction candidates and median cells."""
from copy import deepcopy
import hashlib
import json
import os
import runpy
import signal
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from fractions import Fraction

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'src/engine/cad'))
from local_junction_contract import validate
from local_junction_cells import median_cells


class GasLayerGeometry(unittest.TestCase):
    def test_curved_graph_hessian_bounds_reject_possible_normal_crossing(self):
        from local_junction_layer_geometry import graph_hessian, normal_map_injectivity
        q = Fraction
        class Parabola:
            def bezier(self, rectangle):
                x_u, x_v = [q(0), q(0), q(1, 2)], [q(0), q(0), q(1, 4)]
                return [(rectangle, [[(x_u[i]+x_v[j], q(i, 2), q(j, 2), q(1)) for j in range(3)] for i in range(3)])]
        hessian = graph_hessian(Parabola(), [0, 1, 0, 1])
        self.assertEqual(hessian['hessianFractionBoundsPerMm'], [(q(1), q(1)), (q(0), q(0)), (q(0), q(0)), (q(1, 2), q(1, 2))])
        self.assertTrue(normal_map_injectivity(hessian, q(1, 10))['passed'])
        self.assertFalse(normal_map_injectivity(hessian, q(1))['passed'])

    def test_exact_planar_metric_and_normal_pairing_preserve_area_and_edge_limits(self):
        from local_junction_layer_geometry import graph_metric, metric_evidence, normal_gap_factors, normal_pairing, graph_hessian, normal_map_injectivity, isothermal_variational_bounds
        q = Fraction
        class Plane:
            def bezier(self, rectangle):
                return [(rectangle, [[(q(0), q(0), q(0), q(1)), (q(1, 10), q(0), q(1), q(1))],
                    [(q(1, 5), q(1), q(0), q(1)), (q(3, 10), q(1), q(1), q(1))]])]
        model = graph_metric(Plane(), [0, 1, 0, 1])
        self.assertEqual(model['gradientFractionBounds'], [(q(1, 5), q(1, 5)), (q(1, 10), q(1, 10))])
        self.assertEqual(model['squaredMetricFractionBounds'], [q(21, 20), q(21, 20)])
        variational = isothermal_variational_bounds([model, model], [1, 1])
        self.assertEqual(variational['conductanceBoundsWPerK'][0], 1)
        self.assertGreaterEqual(q(variational['conductanceBoundsWPerK'][1]), q(21, 20))
        hessian = graph_hessian(Plane(), [0, 1, 0, 1])
        self.assertEqual(hessian['hessianFractionBoundsPerMm'], [(q(0), q(0))]*4)
        self.assertTrue(normal_map_injectivity(hessian, q(1000000))['passed'])
        area = metric_evidence(model, q(1, 10000))['actualFullPatchAreaBoundsMm2']
        exact_area_squared = q(1, 10000)**2*q(21, 20)
        self.assertLessEqual(q(area[0])**2, exact_area_squared)
        self.assertGreaterEqual(q(area[1])**2, exact_area_squared)
        normal = normal_pairing(model, model, [q(1, 5000)]*2, q(1, 100))
        exact_thickness_squared = q(1, 5000)**2/q(21, 20)
        self.assertLessEqual(q(normal['normalThicknessBoundsMm'][0])**2, exact_thickness_squared)
        self.assertGreaterEqual(q(normal['normalThicknessBoundsMm'][1])**2, exact_thickness_squared)
        factors = normal_gap_factors(model, model)
        lo, hi = map(q, factors['normalThicknessPerAxialGap'])
        self.assertLessEqual(lo**2, q(20, 21))
        self.assertGreaterEqual(hi**2, q(20, 21))
        self.assertGreaterEqual(q(factors['maximumYzRayShiftPerAxialGap'][0]), q(4, 21))
        self.assertFalse(normal['normalPairingFullOriginalSquareCertified'])
        self.assertGreater(normal['uncoveredEdgeProjectedAreaMm2'], 0)
        with self.assertRaisesRegex(ValueError, 'No nonempty'):
            normal_pairing(model, model, [q(1, 5000)]*2, q(1, 10**9))


class ManagedProcess(unittest.TestCase):
    def test_cancel_stops_nested_candidate_process_groups(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder)/'leaf.pid'
            leaf = f'import os,time; from pathlib import Path; Path({str(marker)!r}).write_text(str(os.getpid())); time.sleep(60)'
            prefix = f'import sys; sys.path.insert(0,{str(ROOT/"src/engine/cad")!r}); from local_junction_process import run; '
            middle = prefix+f'run({[sys.executable,"-c",leaf]!r},timeout=60,check=True)'
            top = prefix+f'run({[sys.executable,"-c",middle]!r},timeout=60,check=True)'
            child = subprocess.Popen([sys.executable, '-c', top], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            leaf_pid = None
            try:
                deadline = time.monotonic()+5
                while not marker.exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertTrue(marker.exists(), 'The nested cancellation fixture did not start.')
                leaf_pid = int(marker.read_text())
                child.terminate()
                child.wait(timeout=6)
                with self.assertRaises(ProcessLookupError):
                    os.kill(leaf_pid, 0)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
                if leaf_pid:
                    try:
                        os.kill(leaf_pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass


class MedianCells(unittest.TestCase):
    def test_partition_preserves_positive_volume_and_skin(self):
        with tempfile.TemporaryDirectory() as folder:
            source, target = Path(folder)/'tetra.msh', Path(folder)/'hex.msh'
            source.write_text('$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$Nodes\n4\n1 0 0 0\n2 1 0 0\n3 0 1 0\n4 0 0 1\n$EndNodes\n$Elements\n5\n1 4 2 1 1 1 2 3 4\n2 2 2 2 2 1 3 2\n3 2 2 2 2 1 2 4\n4 2 2 2 2 2 3 4\n5 2 2 2 2 1 4 3\n$EndElements\n')
            report = median_cells(source, target)
            self.assertEqual(report['hexahedra'], 4)
            self.assertEqual(report['boundaryQuads'], 12)
            lines = target.read_text().splitlines()
            start = lines.index('$Nodes')
            coordinates = {int(row.split()[0]): list(map(float, row.split()[1:]))
                           for row in lines[start+2:start+2+int(lines[start+1])]}
            start = lines.index('$Elements')
            hexahedra = [list(map(int, row.split()))[-8:] for row in lines[start+2:start+2+int(lines[start+1])]
                         if row.split()[1] == '5']
            faces = ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7))
            def determinant(a, b, c):
                return a[0]*(b[1]*c[2]-b[2]*c[1])-a[1]*(b[0]*c[2]-b[2]*c[0])+a[2]*(b[0]*c[1]-b[1]*c[0])
            volumes = []
            for cell in hexahedra:
                points = [coordinates[i] for i in cell]
                volume = sum(determinant(points[f[0]], points[f[i]], points[f[i+1]])/6
                             for f in faces for i in (1, 2))
                self.assertAlmostEqual(volume, 1/24)
                volumes.append(volume)
            self.assertAlmostEqual(sum(volumes), 1/6)


@unittest.skipUnless(os.environ.get('THERMAL_OCP_PYTHON_DIR'), 'Application-managed CAD runtime is required.')
class FrozenPcurves(unittest.TestCase):
    def test_real_shared_edge_repair_preserves_frozen_geometry_and_source(self):
        sys.path.insert(0, os.environ['THERMAL_OCP_PYTHON_DIR'])
        from local_junction_pcurves import repair_file
        source = ROOT/'qa/measured-29-body/junction-repair-20261202/exact-j6/candidate-local.brep'
        before = hashlib.sha256(source.read_bytes()).hexdigest()
        with tempfile.TemporaryDirectory() as folder:
            destination = Path(folder)/'repaired.brep'
            result = repair_file(source, destination)
            self.assertEqual(result['status'], 'repaired', result)
            self.assertFalse(result['exactBefore'])
            self.assertTrue(result['exactAfter'])
            self.assertEqual(len(result['relations']), 2)
            self.assertEqual(result['frozenGeometryBefore'], result['frozenGeometryAfter'])
            self.assertEqual(result['frozenGeometryReadback'], result['frozenGeometryControl'])
            self.assertTrue(all(row['deviationAfterMm'] <= row['toleranceMm'] for row in result['relations']))
            with self.assertRaisesRegex(ValueError, 'new isolated'):
                repair_file(source, destination)
        self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), before)


@unittest.skipUnless(os.environ.get('GMSH_PYTHON_DIR') and os.environ.get('THERMAL_OCP_PYTHON_DIR'),
                     'Application-managed native CAD runtimes are required.')
class NativeClassification(unittest.TestCase):
    def test_duplicate_material_occupancy_fails_and_boundaries_remain_distinct(self):
        sys.path.insert(0, os.environ['GMSH_PYTHON_DIR'])
        import gmsh
        from local_junction_classification import classifier
        with tempfile.TemporaryDirectory() as folder:
            gmsh.initialize(readConfigFiles=False)
            try:
                gmsh.option.setNumber('General.Terminal', 0)
                gmsh.model.add('same-material-fragments')
                left = gmsh.model.occ.addBox(-1, -1, -1, 2, 2, 2)
                right = gmsh.model.occ.addBox(-.5, -1, -1, 2, 2, 2)
                gmsh.model.occ.synchronize()
                query = classifier(gmsh, {(3, left): 'metal', (3, right): 'metal'}, Path(folder)/'snapshot.brep', original=True)
                self.assertEqual(query([-.9, 0, 0]), {'inside': ['metal'], 'boundary': []})
                self.assertEqual(query([1, 0, 0]), {'inside': ['metal'], 'boundary': ['metal']})
                self.assertEqual(query([1e6, 1e6, 1e6]), {'inside': [], 'boundary': []})
                with self.assertRaisesRegex(ValueError, 'Multiple native fragments'):
                    query([0, 0, 0])
            finally:
                gmsh.finalize()


@unittest.skipUnless(any(os.environ.get(k) for k in ('THERMAL_OPENFOAM_LAUNCHER', 'THERMAL_OPENFOAM_BASHRC')),
                     'An installed native mesh-check runtime is required.')
class SingleRegionNativeCheck(unittest.TestCase):
    def test_single_native_zone_is_checked_as_an_identical_named_mesh(self):
        from local_junction_native import check
        with tempfile.TemporaryDirectory(prefix='junction single ') as folder:
            directory = Path(folder)
            mesh = directory/'mesh-si.msh'
            node = lambda i, j, k: i*9+j*3+k+1
            translation = (.123456789012345, .234567890123456, .345678901234567)
            expected_points = {(i+translation[0], j+translation[1], k+translation[2]) for i in range(3) for j in range(3) for k in range(3)}
            coordinates = [str(node(i,j,k))+' '+' '.join(format(v,'.17g') for v in (i+translation[0],j+translation[1],k+translation[2])) for i in range(3) for j in range(3) for k in range(3)]
            elements = []
            def element(kind, physical, nodes):
                elements.append(f'{len(elements)+1} {kind} 2 {physical} {physical} '+ ' '.join(map(str, nodes)))
            for i in range(2):
                for j in range(2):
                    for k in range(2):
                        element(5, 1, [node(i+a,j+b,k+c) for a,b,c in
                            [(0,0,0),(1,0,0),(1,1,0),(0,1,0),(0,0,1),(1,0,1),(1,1,1),(0,1,1)]])
            for j in range(2):
                for k in range(2):
                    element(3, 2, [node(0,j,k),node(0,j,k+1),node(0,j+1,k+1),node(0,j+1,k)])
                    element(3, 2, [node(2,j,k),node(2,j+1,k),node(2,j+1,k+1),node(2,j,k+1)])
            for i in range(2):
                for k in range(2):
                    element(3, 2, [node(i,0,k),node(i+1,0,k),node(i+1,0,k+1),node(i,0,k+1)])
                    element(3, 2, [node(i,2,k),node(i,2,k+1),node(i+1,2,k+1),node(i+1,2,k)])
                for j in range(2):
                    element(3, 2, [node(i,j,0),node(i,j+1,0),node(i+1,j+1,0),node(i+1,j,0)])
                    element(3, 2, [node(i,j,2),node(i+1,j,2),node(i+1,j+1,2),node(i,j+1,2)])
            mesh.write_text('$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$PhysicalNames\n2\n3 1 "air"\n2 2 "walls"\n$EndPhysicalNames\n$Nodes\n27\n'
                            +'\n'.join(coordinates)+'\n$EndNodes\n$Elements\n'+str(len(elements))+'\n'+'\n'.join(elements)+'\n$EndElements\n')
            result = check(directory, ['air'], retain_case=True)
            self.assertEqual(result['status'], 'passed', result)
            self.assertTrue(result['combinedPassed'])
            self.assertTrue(result['regions'][0]['passed'])
            self.assertTrue(result['nativeWorkingDirectoryRetained'])
            self.assertEqual((directory/'constant/regionProperties').read_text().split('regions (')[1], 'fluid (air) solid ());\n')
            self.assertEqual((directory/'constant/polyMesh/points').read_bytes(), (directory/'constant/air/polyMesh/points').read_bytes())
            import re
            native_points = {tuple(map(float,row)) for row in re.findall(r'\(([-+0-9.eE]+) ([-+0-9.eE]+) ([-+0-9.eE]+)\)', (directory/'constant/polyMesh/points').read_text())}
            self.assertEqual(native_points, expected_points)


@unittest.skipUnless(os.environ.get('THERMAL_NUMERIC_PYTHON_DIR') and os.environ.get('THERMAL_OCP_PYTHON_DIR'),
                     'Application-managed numerical and CAD runtimes are required.')
class ApproximateConduction(unittest.TestCase):
    def test_fallback_source_ray_rejects_unknown_instead_of_returning_air(self):
        module = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_approximation.py'))
        from OCP.TopAbs import TopAbs_UNKNOWN, TopAbs_OUT
        class UnbalancedRay:
            def Perform(self, *args): pass
            def IsDone(self): return True
            def NbPnt(self): return 1
            def Transition(self, index): return module['Transition'].IntCurveSurface_Out
            def WParameter(self, index): return 0.
        class Classification:
            state = TopAbs_UNKNOWN
            def Perform(self, *args): pass
            def State(self): return self.state
        classifier = Classification()
        entry = (UnbalancedRay(), -1., 1., classifier, [-1., -1., -1., 1., 1., 1.])
        diagnostics = {'rays': 0, 'nativeClassifierFallbacks': 0}
        with self.assertRaisesRegex(ValueError, 'unresolved native CAD-ray interval'):
            module['intervals'](entry, 0., 0., diagnostics)
        classifier.state = TopAbs_OUT
        self.assertEqual(module['intervals'](entry, 0., 0., diagnostics), [])
        self.assertEqual(diagnostics['nativeClassifierFallbacks'], 2)

    def test_matrix_free_dtn_keeps_six_faces_and_matches_dense_schur_and_harmonic_field(self):
        module = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_approximation.py'))
        np = module['np']
        from scipy.sparse.linalg import spsolve
        from local_junction_layer_fem import assemble_transformed_layer
        from local_junction_layer_dtn import BoundaryOperator
        side, gap, k = .01, .0002, .02551
        axes = [np.linspace(0, 1, 5), np.linspace(0, side, 5), np.linspace(0, side, 5)]
        def graph(y, z):
            zeros = np.zeros_like(y)
            return np.stack((zeros, zeros+gap, zeros, zeros, zeros, zeros), axis=-1)
        system = assemble_transformed_layer(axes, graph, k, side)
        operator = BoundaryOperator(system['matrix'], system['vertexShape'])
        self.assertEqual(len(operator.trace), 98)
        s, y, z = np.meshgrid(*axes, indexing='ij')
        expected_field = (300+10*s+2*y/side+3*z/side).ravel()
        result = operator.apply(expected_field[operator.trace], include_full_field=True)
        self.assertLess(float(np.max(abs(result['fullTemperatureK']-expected_field))), 1e-8)
        expected_energy = k*(100*side*side*.001/gap+13*gap*.001)
        self.assertLess(abs(result['quadraticFormWK']/expected_energy-1), 1e-10)
        self.assertLess(result['relativeTotalFluxClosure'], 1e-9)
        dense = operator.bb.toarray()-operator.bi@spsolve(operator.ii.tocsc(), operator.bi.T.toarray())
        values = expected_field[operator.trace]-expected_field[operator.trace].mean()
        self.assertLess(float(np.linalg.norm(dense@values-result['boundaryFluxW'])/np.linalg.norm(result['boundaryFluxW'])), 1e-10)
        constant = operator.apply(np.full(len(operator.trace), 300.))
        self.assertEqual(float(np.max(abs(constant['boundaryFluxW']))), 0)
        rng = np.random.default_rng(20261203)
        a, b = rng.normal(size=(2, len(operator.trace)))
        sa, sb = operator.apply(a)['boundaryFluxW'], operator.apply(b)['boundaryFluxW']
        self.assertLess(abs(float(a@sb-b@sa))/max(abs(float(a@sb)), 1e-30), 1e-9)

    def test_uniform_and_series_slab_flux_match_analytic_resistance(self):
        module = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_approximation.py'))
        np, heat = module['np'], module['heat']
        for mixed in (False, True):
            labels = np.zeros((8, 6, 4), dtype=np.uint8)
            if mixed:
                labels[4:] = 1
            result = heat(labels, [1, 1.5, 2], [.026, 167., .3], ['air', 'metal', 'polymer'])
            resistance = (.0005/.026+.0005/167) if mixed else .001/.026
            expected = .0015*.002/resistance
            self.assertLess(abs(result['hotFluxW']/expected-1), 1e-7)
            self.assertLess(result['relativeEnergyImbalance'], 1e-7)

    def test_fitted_hexahedra_match_analytic_series_resistance(self):
        module = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_approximation.py'))
        np = module['np']
        fitted = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_fem.py'))
        labels = np.zeros((8, 6, 4), dtype=np.uint8)
        labels[4:] = 1
        axes = [np.linspace(0, width, n+1) for width, n in zip((1, 1.5, 2), labels.shape)]
        field = np.broadcast_to(axes[0][:, None, None], tuple(n+1 for n in labels.shape)).copy()
        result = fitted['conduction'](labels, field, axes, [.026, 167., .3])
        expected = .0015*.002/(.0005/.026+.0005/167)
        self.assertLess(abs(result['hotFluxW']/expected-1), 1e-7)
        self.assertLess(result['relativeEnergyImbalance'], 1e-7)

    def test_tensor_layer_preserves_flat_analytic_flux_and_tilted_physical_model(self):
        module = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_approximation.py'))
        np = module['np']
        from local_junction_layer_fem import transformed_layer
        from local_junction_fem import conduction
        axes = [np.linspace(0, 1, 7), np.linspace(-.005, .005, 7), np.linspace(-.005, .005, 7)]
        k, gap = .02551, .0002
        for slope in (0., .13):
            def graph(y, z):
                left = slope*y+.02*z if slope else np.zeros_like(y)
                return np.stack((left, left+gap, np.full_like(y, slope),
                    np.full_like(y, .02 if slope else 0), np.full_like(y, slope),
                    np.full_like(y, .02 if slope else 0)), axis=-1)
            reference = None
            for thickness in (.004, .01):
                tensor = transformed_layer(axes, graph, k, thickness, flux_window_mm=[-.003, .003, -.002, .002])
                self.assertLess(tensor['relativeEnergyImbalance'], 1e-7)
                if reference is not None:
                    self.assertLess(abs(tensor['hotFluxW']/reference-1), 1e-8)
                reference = tensor['hotFluxW']
            s, y, z = np.meshgrid(*axes, indexing='ij')
            x = slope*y+(.02*z if slope else 0)+s*gap
            physical = conduction(np.zeros((6, 6, 6), dtype=np.uint8), x, axes, [k])
            self.assertLess(abs(physical['hotFluxW']/reference-1), 1e-7)
            if not slope:
                self.assertLess(abs(reference/(k*.01**2*.001/gap)-1), 1e-8)
                window_flux = tensor['boundaryFluxWindow']
                self.assertLess(abs(window_flux['hotSourceBoundaryFluxW']/(reference*.24)-1), 1e-8)
                self.assertLess(abs(window_flux['coldSourceBoundaryFluxW']/(reference*.24)-1), 1e-8)

    def test_subcell_positive_gas_retains_analytic_series_resistance(self):
        module = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_approximation.py'))
        gap = runpy.run_path(str(ROOT/'src/engine/cad/local_junction_gap_resistance.py'))
        np, heat = module['np'], module['heat']
        coefficients = np.asarray([.026, 167., .3])
        lengths, resistance = gap['series_segments']([[(-1, -.0001)], [(.0001, 1)]], -.25, .25, 1, coefficients)
        self.assertAlmostEqual(lengths[0], .0002)
        labels = np.ones((2, 2, 2), dtype=np.uint8)
        labels[1:] = 2
        overrides = {0: np.full((1, 2, 2), .0005**2/resistance)}
        result = heat(labels, [1, 1, 1], coefficients, ['air', 'metal', 'polymer'], overrides)
        expected = 1e-6/(.0004999/167+.0000002/.026+.0004999/.3)
        self.assertLess(abs(result['hotFluxW']/expected-1), 1e-7)
        self.assertLess(result['relativeEnergyImbalance'], 1e-7)


@unittest.skipUnless(os.environ.get('GMSH_PYTHON_DIR'), 'Application-managed Gmsh runtime is required.')
class JunctionCandidate(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.source = self.directory/'source.step'
        self.make_source(False)
        self.job = {'file': str(self.source), 'sourceSha256': self.hash(), 'bodyIndices': [0, 1],
                    'regionNames': ['metal', 'polymer'], 'boundsMm': [-.8, -.8, -.8, .8, .8, .8],
                    'overlapOwnerBodyIndex': 0, 'candidateDir': str(self.directory/'candidate'), 'meshSizeMm': .13,
                    'gapWitnesses': [{'pointMm': [-.5, 0, .65], 'expectedRegion': 'air'},
                                     {'pointMm': [-.5, 0, 0], 'expectedRegion': 'metal'},
                                     {'pointMm': [.5, 0, 0], 'expectedRegion': 'polymer'}]}

    def tearDown(self):
        self.temp.cleanup()

    def hash(self):
        return hashlib.sha256(self.source.read_bytes()).hexdigest()

    def make_source(self, third, touch=False, layer=False):
        code = '''import os,sys
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR']);import gmsh
gmsh.initialize(readConfigFiles=False);gmsh.option.setNumber('General.Terminal',0);gmsh.model.add('fixture')
o=gmsh.model.occ
if sys.argv[4]=='yes':o.addBox(-1,-1,-1,.975,2,2);o.addBox(.025,-1,-1,.975,2,2)
else:o.addBox(-1,-1,-1,1.0 if sys.argv[3]=='yes' else 1.1,2,1.4);o.addBox(0,-1,-1,1,2,1.5)
if sys.argv[2]=='yes':o.addBox(-.2,-.2,.6,.1,.1,.1)
o.synchronize();gmsh.write(sys.argv[1]);gmsh.finalize()
'''
        subprocess.run([sys.executable, '-c', code, str(self.source), 'yes' if third else 'no',
                        'yes' if touch else 'no', 'yes' if layer else 'no'], check=True, capture_output=True)

    def run_candidate(self):
        path = self.directory/'job.json'
        path.write_text(json.dumps(self.job))
        subprocess.run([sys.executable, str(ROOT/'src/engine/cad/local_junction_repair.py'), str(path)],
                       check=True, capture_output=True, timeout=180)
        return json.loads((Path(self.job['candidateDir'])/'junction-result.json').read_text())

    def test_shared_boundary_candidate_and_source_protection(self):
        self.job['candidateDir'] = str(self.directory/'candidate with spaces')
        result = self.run_candidate()
        self.assertTrue(result['source']['preserved'])
        self.assertEqual(self.hash(), self.job['sourceSha256'])
        self.assertEqual(result['geometryChecks']['sampleComparison']['mismatches'], 0)
        self.assertEqual(result['geometryChecks']['unpairedInteriorFaces'], [])
        self.assertLess(abs(result['geometryChecks']['relativeClosure']), 1e-10)
        self.assertTrue(all(row['candidateMatches'] for row in result['geometryChecks']['gapWitnesses']))
        self.assertGreater(result['candidate']['preview']['triangles'], 0)
        self.assertEqual(result['meshChecks']['cellConstruction']['hexahedra'], result['meshChecks']['cellCount'])
        if os.environ.get('THERMAL_OCP_PYTHON_DIR') and any(os.environ.get(k) for k in
                ('THERMAL_OPENFOAM_LAUNCHER', 'THERMAL_OPENFOAM_BASHRC', 'THERMAL_OPENFOAM_ENV')):
            self.assertEqual(result['status'], 'verified', (result['blockers'], result['meshChecks']))
            self.assertTrue(all(row['passed'] for row in result['meshChecks']['native']['regions']))
            self.assertTrue(result['meshChecks']['native']['stagedForWhitespace'])
            self.assertEqual(result['meshChecks']['native']['checkedMshSha256'], result['candidate']['mesh']['sha256'])
            self.assertTrue(all(Path(row['log']).is_file() for row in result['meshChecks']['native']['regions']))
        else:
            self.assertEqual(result['status'], 'blocked')

    def test_third_material_is_not_discarded(self):
        self.make_source(True)
        self.job['sourceSha256'] = self.hash()
        result = self.run_candidate()
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(result['geometryChecks']['otherBodiesInBounds'][0]['bodyIndex'], 2)
        self.assertNotIn('mesh', result['candidate'])
        self.assertEqual(self.hash(), self.job['sourceSha256'])

    def test_native_on_points_do_not_become_volumetric_overlap(self):
        self.make_source(False, touch=True)
        self.job['sourceSha256'] = self.hash()
        result = self.run_candidate()
        compared = result['geometryChecks']['sampleComparison']
        self.assertGreater(compared['boundarySamplesExcludedFromVolumeComparison'], 0)
        self.assertEqual(compared['mismatches'], 0)
        self.assertAlmostEqual(result['geometryChecks']['idealContactRemovedFromNonOwnerMm3'], 0)
        if result['meshChecks']['status'] == 'passed' and result['geometryChecks']['nativeBrep']['status'] == 'passed':
            self.assertEqual(result['status'], 'verified', result['blockers'])

    def test_transfinite_mesh_preserves_the_explicit_air_layer(self):
        self.make_source(False, layer=True)
        self.job.update(sourceSha256=self.hash(), meshMethod='transfinite',
                        transfiniteCells={'normalAxis': 0, 'tangential': 32, 'solidNormal': 16, 'fluidNormal': 2},
                        gapWitnesses=[{'pointMm': [0, 0, 0], 'expectedRegion': 'air'},
                                      {'pointMm': [-.5, 0, 0], 'expectedRegion': 'metal'},
                                      {'pointMm': [.5, 0, 0], 'expectedRegion': 'polymer'}])
        result = self.run_candidate()
        self.assertEqual(result['meshChecks']['cellConstruction']['method'], 'native-CAD-shared-transfinite-hexahedra')
        self.assertEqual(result['meshChecks']['cellCount'], 34816)
        self.assertTrue(result['geometryChecks']['gapWitnesses'][0]['candidateMatches'])
        self.assertGreater(result['candidate']['preview']['triangles'], 0)
        if any(os.environ.get(k) for k in ('THERMAL_OPENFOAM_LAUNCHER', 'THERMAL_OPENFOAM_BASHRC', 'THERMAL_OPENFOAM_ENV')):
            self.assertEqual(result['status'], 'verified', result)

    def test_source_identity_and_positive_gap_are_required(self):
        for change in ({'sourceSha256': '0'*64}, {'gapWitnesses': []},
                       {'gapWitnesses': [{'pointMm': [1, 0, 0], 'expectedRegion': 'air'}]},
                       {'method': 'unknown'}, {'conductivitiesWPerMK': {'air': -1}},
                       {'method': 'source-ray-cartesian', 'meshSizeMm': .01}):
            job = {**deepcopy(self.job), **change}
            with self.assertRaises(ValueError):
                validate(job)
            self.assertFalse(Path(job['candidateDir']).exists())

    @unittest.skipUnless(os.environ.get('THERMAL_NUMERIC_PYTHON_DIR') and os.environ.get('THERMAL_OPENFOAM_LAUNCHER'),
                         'The approximate CLI requires managed numerical and native check runtimes.')
    def test_generic_approximate_cli_skips_unspecified_heat_properties(self):
        self.job.update(method='source-ray-cartesian', approximationLevels=[4])
        result = self.run_candidate()
        self.assertTrue(result['approximation'])
        self.assertEqual(result['status'], 'blocked')
        self.assertFalse(result['geometryChecks']['geometryAccepted'])
        self.assertEqual(result['meshChecks']['status'], 'passed', result)
        self.assertEqual(result['meshChecks']['conduction']['status'], 'not-run')
        self.assertTrue(Path(result['candidate']['nativeCase']['path']).is_dir())
        self.assertGreater(result['candidate']['preview']['triangles'], 0)

    @unittest.skipUnless(os.environ.get('THERMAL_NUMERIC_PYTHON_DIR') and os.environ.get('THERMAL_OPENFOAM_LAUNCHER'),
                         'The approximate CLI requires managed numerical and native check runtimes.')
    def test_generic_approximate_cli_exposes_separate_gas_resistance_evidence(self):
        coefficients = {'air': .026, 'metal': 167., 'polymer': .3}
        self.job.update(method='source-ray-cartesian', approximationLevels=[4],
                        subcellGasResistance=True, conductivitiesWPerMK=coefficients)
        result = self.run_candidate()
        self.assertEqual(result['meshChecks']['status'], 'passed', result)
        self.assertEqual(result['meshChecks']['subcellGasResistance']['status'], 'measured')
        self.assertEqual(result['meshChecks']['conduction']['conductivitiesWPerMK'], coefficients)
        projection = result['geometryChecks']['sourceContactProjectionEstimate']
        self.assertFalse(projection['isActualCurvedSurfaceArea'])
        self.assertFalse(projection['usableForGeometryAcceptance'])
        self.assertFalse(result['geometryChecks']['subcellGasResistance']['solverAdopted'])
        self.assertEqual(result['status'], 'blocked')
        self.assertTrue(Path(result['candidate']['gapResistanceEvidence']['path']).is_file())
        self.assertTrue(Path(result['candidate']['sourceCouplings']['path']).is_file())


if __name__ == '__main__':
    unittest.main()
