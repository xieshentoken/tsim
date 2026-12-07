"""Behaviour checks for candidate mesh boundaries and preservation guards.

Run with the managed numeric runtime and THERMAL_NUMERIC_PYTHON_DIR set.
Native extended topology coverage is a separate checkMesh operation.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WRITER = ROOT / 'src/engine/cad/cartesian_region_writer.py'
spec = importlib.util.spec_from_file_location('cartesian_writer', WRITER)
writer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(writer)
np = writer.np
sys.path.insert(0, str(WRITER.parent))
from cartesian_native_base import create_base
from cartesian_native_adapter import addressing_fingerprints, assign_zones, file_hash, select_refine


class CartesianWriterTests(unittest.TestCase):
    def run_writer(self, work, labels, job=None, extra=()):
        work = Path(work)
        grid = work / 'grid.npz'
        np.savez(grid, labels=labels, **{k: np.arange(n + 1, dtype=float) for k, n in zip(('x', 'y', 'z'), labels.shape)})
        job_file = work / 'job.json'
        job_file.write_text(json.dumps(job or {'bodies': [{'index': 0, 'region': 'solid'}], 'sourceHash': '0' * 64}))
        return subprocess.run([sys.executable, '-I', str(WRITER), '--grid', str(grid), '--job', str(job_file), '--case', str(work / 'case'), *extra],
                              env=os.environ, capture_output=True, text=True)

    def test_material_identities_faces_and_disconnected_vertices(self):
        with tempfile.TemporaryDirectory() as temp:
            labels = np.zeros((4, 4, 4), dtype=np.uint8)
            labels[1, 1, 1] = labels[2, 2, 2] = 1
            result = self.run_writer(temp, labels)
            self.assertEqual(result.returncode, 0, result.stderr)
            case = Path(temp) / 'case'
            manifest = json.loads((case / 'candidate-mesh.json').read_text())
            self.assertEqual(manifest['cells'], labels.size * 8)
            air, solid = manifest['regions']
            self.assertEqual((air['bodyId'], solid['bodyId']), ('air', 'solid'))
            self.assertEqual(solid['cells'], 16)
            self.assertEqual(solid['splitVertexCopies'], 1)
            a = next(p for p in air['patches'] if p['neighbour'] == 'solid')
            b = next(p for p in solid['patches'] if p['neighbour'] == 'air')
            self.assertEqual(a['faces'], 48)
            self.assertEqual((a['faces'], a['faceIdentitySha256']), (b['faces'], b['faceIdentitySha256']))
            self.assertEqual({p['name'] for p in air['patches'] if p['neighbour'] is None}, {'xmin', 'xmax', 'ymin', 'ymax', 'zmin', 'zmax'})
            self.assertFalse(manifest['geometryAccepted'])
            self.assertFalse(manifest['strictChecksComplete'])
            # Subsequent invocations cannot replace native evidence or files.
            marker = case / 'preserve.txt'
            marker.write_text('original')
            again = self.run_writer(temp, labels)
            self.assertNotEqual(again.returncode, 0)
            self.assertEqual(marker.read_text(), 'original')

    def test_budget_is_checked_before_case_creation(self):
        with tempfile.TemporaryDirectory() as temp:
            result = self.run_writer(temp, np.zeros((2, 2, 2), dtype=np.uint8), {'bodies': [], 'maxCells': 63})
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('hard budget', result.stderr)
            self.assertFalse((Path(temp) / 'case').exists())

    def test_grouped_regions_use_label_order(self):
        with tempfile.TemporaryDirectory() as temp:
            labels = np.zeros((3, 3, 3), dtype=np.uint8)
            labels[1, 1, 1] = 1
            job = {'bodies': [{'index': 0, 'region': 'merged'}, {'index': 1, 'region': 'merged'}], 'regionNames': ['air', 'merged']}
            result = self.run_writer(temp, labels, job)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((Path(temp) / 'case/candidate-mesh.json').read_text())
            self.assertEqual([r['name'] for r in manifest['regions']], ['air', 'merged'])

    def test_native_base_avoids_global_thin_body_planes(self):
        with tempfile.TemporaryDirectory() as temp:
            job = dict(inventory=[dict(minMm=[-1, -1, 0], maxMm=[1, 1, .01])],
                       enclosure=dict(min=[-.01, -.01, -.01], max=[.01, .01, .01]),
                       sourceHash='0'*64, maxCells=100000)
            case = Path(temp) / 'case'
            result = create_base(job, case, 2.)
            self.assertLessEqual(result['measuredAspect'], 8)
            self.assertFalse(result['materialRegionsAssigned'])
            self.assertTrue((case / 'constant/polyMesh/points').is_file())
            axes = np.load(case / 'native-base-axes.npz')
            self.assertGreater(min(np.diff(axes[k]).min() for k in 'xyz'), .5)

    def test_assignment_uses_actual_native_volumes_and_budget_guard(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / 'constant/polyMesh').mkdir(parents=True)
            labels = np.zeros((2, 2, 2), dtype=np.uint8)
            labels[1, 1, 1] = 1
            np.savez(path / 'source.npz', labels=labels, x=[0, 1, 2], y=[0, 1, 2], z=[0, 1, 2])
            (path / 'source.json').write_text(json.dumps(dict(sourceSha256='0'*64, regions=[dict(region='solid', cadMm3=3.)])))
            geometry = np.array([[.5, .5, .5, 0, 0, 0, 1, 1, 1], [1.5, 1.5, 1.5, 1, 1, 1, 2, 2, 2]], dtype='<f8')
            geometry.tofile(path / 'geometry.bin')
            np.array([2e-9, 3e-9], dtype='<f8').tofile(path / 'volumes.bin')
            job = dict(bodies=[dict(index=0, region='solid')], sourceHash='0'*64, maxCells=2)
            report = assign_zones(job, path, path/'geometry.bin', path/'volumes.bin', path/'source.npz', path/'source.json')
            self.assertAlmostEqual(report['regions'][1]['nativeMm3'], 3.)
            self.assertAlmostEqual(report['regions'][1]['relative'], 0.)
            self.assertEqual(np.fromfile(path/'native-material-labels.bin', dtype=np.uint8).tolist(), [0, 1])
            with self.assertRaisesRegex(ValueError, 'exceeds explicit budget'):
                select_refine(job, path, path/'geometry.bin', path/'source.npz', path/'source.json', .5, 1.)
            self.assertFalse((path/'constant/polyMesh/sets/cadBoundaryRefine').exists())
            # Exact original-CAD labels supersede the tensor approximation only
            # when the geometry, label bytes and frozen body order all match.
            job['work'] = str(path)
            (path/'body-order.json').write_text('[]')
            (path/'cad-labels.bin').write_bytes(bytes([1, 0]))
            evidence = dict(sourceHash=job['sourceHash'], geometrySha256=file_hash(path/'geometry.bin'),
                            labelsSha256=file_hash(path/'cad-labels.bin'), bodyOrderSha256=file_hash(path/'body-order.json'),
                            cells=2, regionNames=['air', 'solid'])
            (path/'cad.json').write_text(json.dumps(evidence))
            exact = assign_zones(job, path, path/'geometry.bin', path/'volumes.bin', path/'source.npz', path/'source.json', path/'cad-labels.bin', path/'cad.json')
            self.assertEqual(exact['classificationMethod'], 'original-CAD-native-cell-centroid')
            self.assertEqual(exact['sourceTensorAliasing']['cells'], 2)
            self.assertAlmostEqual(exact['sourceTensorAliasing']['actualNativeMm3'], 5.)
            self.assertAlmostEqual(exact['regions'][1]['nativeMm3'], 2.)
            (path/'cad-labels.bin').write_bytes(bytes([0, 1]))
            with self.assertRaisesRegex(ValueError, 'not bound'):
                assign_zones(job, path, path/'geometry.bin', path/'volumes.bin', path/'source.npz', path/'source.json', path/'cad-labels.bin', path/'cad.json')
            self.assertEqual((path/'native-material-labels.bin').read_bytes(), bytes([1, 0]))

    def test_interface_identity_accepts_orientation_and_rejects_duplicates(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'addresses'
            patches = [dict(name='interface', neighbour='solid', first=1, faces=2)]
            path.write_text('FoamFile {format ascii;} 3(9 -2 3)\n')
            first = addressing_fingerprints(path, patches, 3)
            path.write_text('FoamFile {format ascii;}\n3\n(\n9\n3\n-2\n)\n')
            self.assertEqual(first, addressing_fingerprints(path, patches, 3))
            path.write_text('FoamFile {format ascii;} 3(9 2 -2)\n')
            with self.assertRaisesRegex(ValueError, 'Duplicate'):
                addressing_fingerprints(path, patches, 3)


if __name__ == '__main__':
    unittest.main()
