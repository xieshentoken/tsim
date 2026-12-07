"""Finite transition acceptance and meaningful rejection of unsuitable hosts."""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
for key in ('THERMAL_NUMERIC_PYTHON_DIR', 'THERMAL_OCP_PYTHON_DIR'):
    if os.environ.get(key):
        sys.path.insert(0, os.environ[key])
sys.path.insert(0, str(ROOT/'src/engine/cad'))


def cube():
    vertices = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0),
                (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]
    polygons = [(0, 4, 7, 3), (1, 2, 6, 5), (0, 1, 5, 4),
                (3, 7, 6, 2), (0, 3, 2, 1), (4, 5, 6, 7)]
    faces = []
    for index, ids in enumerate(polygons):
        points = [list(vertices[i]) for i in ids]
        faces.append({'face': index, 'outwardForCell': True, 'verticesMm': points,
                      'centreMm': [sum(p[d] for p in points)/4 for d in range(3)]})
    return {'faces': faces}, [[list(vertices[i]) for i in polygons[2]]]


class ParentNodeIdentity(unittest.TestCase):
    def test_rounding_half_bucket_does_not_create_a_false_new_node(self):
        from native_neighbor_transition_mesh import merge_parent_nodes
        parent={11:(.00047938265449999965, 0., 0.)}
        candidate={1:(.0004793826545000003, 0., 0.)}
        self.assertNotEqual(round(parent[11][0],12),round(candidate[1][0],12))
        joined,mapping,error=merge_parent_nodes(parent,candidate,maximum_distance=1e-10)
        self.assertEqual(mapping,{1:11});self.assertEqual(joined,parent);self.assertLess(error,1e-18)

    def test_ambiguous_parent_identity_is_rejected(self):
        from native_neighbor_transition_mesh import merge_parent_nodes
        with self.assertRaisesRegex(ValueError,'ambiguous'):
            merge_parent_nodes({1:(0,0,0),2:(1e-11,0,0)},{9:(5e-12,0,0)},maximum_distance=1e-10)

    def test_distinct_candidate_topology_and_parent_coordinates_are_preserved(self):
        from native_neighbor_transition_mesh import merge_parent_nodes
        parent={7:(0.,0.,0.)}
        joined,mapping,error=merge_parent_nodes(parent,{1:(1.,0.,0.),2:(1.,0.,0.)},maximum_distance=1e-10)
        self.assertNotEqual(mapping[1],mapping[2]);self.assertEqual(parent,{7:(0.,0.,0.)});self.assertEqual(joined[7],parent[7])
        self.assertEqual(error,0.)


@unittest.skipUnless(os.environ.get('THERMAL_NUMERIC_PYTHON_DIR'), 'Managed numeric runtime required.')
class TransitionGeometry(unittest.TestCase):
    def setUp(self):
        from native_neighbor_transition_geometry import build
        self.build = build
        self.host, self.quads = cube()

    def test_keeps_shared_coordinates_and_builds_positive_two_layer_cube(self):
        import numpy as np
        result = self.build(self.host, 2, self.quads, 1, 0, 1, [0, .2, 1])
        self.assertEqual(len(result['hexahedra']), 2)
        self.assertEqual(result['nodesMm'][:4], self.quads[0])
        self.assertFalse(result['completeNativeGraphProjection']['overlappingSheets'])
        for ids in result['hexahedra']:
            points = np.asarray(result['nodesMm'])[ids]
            self.assertGreater(np.linalg.det(np.column_stack([points[1]-points[0], points[3]-points[0], points[4]-points[0]])), 0)

    def test_rejects_wrong_direction_unclosed_depth_and_boolean_input(self):
        for direction, levels in [(-1, [0, 1]), (1, [0, .9]), (True, [0, 1]), (1, [0, True]), (1, [0, .5, .4, 1])]:
            with self.subTest(direction=direction, levels=levels), self.assertRaises(ValueError):
                self.build(self.host, 2, self.quads, 1, 0, direction, levels)

    def test_rejects_warped_native_shared_face(self):
        self.host['faces'][2]['verticesMm'][0][1] = .01
        with self.assertRaisesRegex(ValueError, 'warped native shared face'):
            self.build(self.host, 2, self.quads, 1, 0, 1, [0, 1])

    def test_rejects_incomplete_or_overlapping_fixed_skin(self):
        for quads in ([self.quads[0], self.quads[0]],
                      [[[0, 0, 0], [.5, 0, 0], [.5, 0, 1], [0, 0, 1]]]):
            with self.subTest(quads=quads), self.assertRaisesRegex(ValueError, 'complete native footprint once'):
                self.build(self.host, 2, quads, 1, 0, 1, [0, 1])

    def test_rejects_multisheet_host_and_variable_opposite_fit_boundary(self):
        duplicated = copy.deepcopy(self.host)
        duplicated['faces'].append(copy.deepcopy(duplicated['faces'][0]))
        with self.assertRaisesRegex(ValueError, 'graph skins'):
            self.build(duplicated, 2, self.quads, 1, 0, 1, [0, 1])
        tilted = copy.deepcopy(self.host)
        for face in tilted['faces']:
            for p in face['verticesMm']:
                if p[0] == 1 and p[1] == 1:
                    p[0] = 1.1
            face['centreMm'] = [sum(p[d] for p in face['verticesMm'])/4 for d in range(3)]
        with self.assertRaisesRegex(ValueError, 'positive fitted boundary'):
            self.build(tilted, 2, self.quads, 1, 0, 1, [0, 1])
        result = self.build(tilted, 2, self.quads, 1, 0, 1, [0, .5, 1], fit_both_sides=True)
        self.assertTrue(result['completeNativeGraphProjection']['fitBothSides'])
        self.assertAlmostEqual(result['completeNativeGraphProjection']['minimumFullGraphWidthMm'], 1.)

    def test_two_sided_fit_still_rejects_a_full_domain_collapsed_section(self):
        collapsed = copy.deepcopy(self.host)
        for face in collapsed['faces']:
            for p in face['verticesMm']:
                if p[0] == 1 and p[1] == 1:
                    p[0] = 0
            face['centreMm'] = [sum(p[d] for p in face['verticesMm'])/4 for d in range(3)]
        with self.assertRaisesRegex(ValueError, 'graph width collapses'):
            self.build(collapsed, 2, self.quads, 1, 0, 1, [0, .5, 1], fit_both_sides=True)

    def test_material_inheritance_requires_exact_parent_nodes_and_cells(self):
        from native_neighbor_transition_mesh import write, parent_preservation
        with tempfile.TemporaryDirectory() as folder:
            parent, candidate, moved = [Path(folder)/name for name in ('parent.msh', 'candidate.msh', 'moved.msh')]
            nodes = {i+1: tuple(p) for i, p in enumerate(((0,0,0),(1,0,0),(1,1,0),(0,1,0),(0,0,1),(1,0,1),(1,1,1),(0,1,1)))}
            elements = [(5, [1, 1], list(nodes))]
            write(parent, ['3 1 "air"'], nodes, elements)
            write(candidate, ['3 1 "air"'], nodes, elements)
            proof = parent_preservation(parent, candidate)
            self.assertEqual(proof['verifiedParentCellCount'], 1)
            changed = dict(nodes)
            changed[1] = (.001, 0, 0)
            write(moved, ['3 1 "air"'], changed, elements)
            with self.assertRaisesRegex(ValueError, 'parent mesh coordinate changed'):
                parent_preservation(parent, moved)


@unittest.skipUnless(os.environ.get('THERMAL_OCP_PYTHON_DIR'), 'Managed native CAD runtime required.')
class UniformSourceMaterial(unittest.TestCase):
    def test_continuous_box_proof_accepts_one_material_and_air_but_rejects_boundary_crossing(self):
        from OCP.BRep import BRep_Builder
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
        from OCP.TopoDS import TopoDS_Compound
        from OCP.gp import gp_Pnt
        from native_neighbor_transition_source import uniform_box
        source, builder = TopoDS_Compound(), BRep_Builder()
        builder.MakeCompound(source)
        builder.Add(source, BRepPrimAPI_MakeBox(1, 1, 1).Shape())
        builder.Add(source, BRepPrimAPI_MakeBox(gp_Pnt(1.2, 0, 0), 1, 1, 1).Shape())
        self.assertTrue(uniform_box(source, [.1, .1, .1, .9, .9, .9], 0)['passed'])
        self.assertTrue(uniform_box(source, [1.05, .1, .1, 1.15, .9, .9], None)['passed'])
        self.assertFalse(uniform_box(source, [.8, .1, .1, 1.3, .9, .9], 0)['passed'])
        self.assertFalse(uniform_box(source, [.1, .1, .1, .9, .9, .9], None)['passed'])

    def test_cli_rejects_occupied_output_without_changing_it(self):
        with tempfile.TemporaryDirectory() as folder:
            candidate = Path(folder)/'occupied'
            candidate.mkdir()
            protected = candidate/'protected.txt'
            protected.write_text('preserve')
            job = Path(folder)/'job.json'
            identity = {'file': str(protected), 'sha256': '0'*64}
            payload = {'schemaVersion': 1, 'candidateDir': str(candidate),
                       **{key: identity for key in ('sourceStep', 'sourceFreezeReceipt', 'parentMesh', 'parentReceipt', 'parentMaterialAudit', 'nativeCellEvidence')},
                       'nativeCellIndex': 0, 'regionName': 'air', 'sourceBodyIndex': None,
                       'sharedNativeFace': 2, 'extrusionAxis': 1, 'fitAxis': 0, 'direction': 1,
                       'layerDepthsMm': [0, 1]}
            job.write_text(json.dumps(payload))
            run = subprocess.run([sys.executable, str(ROOT/'src/engine/cad/native_neighbor_transition.py'), str(job)], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2, run.stderr)
            self.assertIn('new absolute directory', json.loads(run.stdout)['error'])
            self.assertEqual(protected.read_text(), 'preserve')
            self.assertFalse((candidate/'transition-result.json').exists())


if __name__ == '__main__':
    unittest.main()
