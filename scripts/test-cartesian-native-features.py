"""Contract tests for bounded source-plane maps and full-AABB local selection."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'src/engine/cad'))
from cartesian_native_features import np, axis_maps, select_local
from cartesian_verified_source import digest


class SourceFeatureTests(unittest.TestCase):
    def feature(self, region, lo, hi):
        return dict(index=0, region=region, opposedFlatCaps=[dict(axis=2, planesMm=[lo, hi], areasMm2=[10, 10])])

    def test_cap_mapping_is_monotone_and_keeps_enclosure_fixed(self):
        planes = [np.arange(21.) for _ in range(3)]
        axes, used, skipped = axis_maps(planes, dict(bodies=[self.feature('arbitrary-name', 7.1, 9.8)]), 1.)
        self.assertEqual(len(used), 1)
        self.assertFalse(skipped)
        anchors = dict(axes[2]['anchorsMm'])
        self.assertEqual((anchors[0], anchors[20]), (0, 20))
        self.assertEqual((anchors[7], anchors[10]), (7.1, 9.8))
        self.assertGreaterEqual(axes[2]['minStretch'], .5)
        self.assertLessEqual(axes[2]['maxStretch'], 1.5)

    def test_conflicting_source_caps_are_not_silently_chosen(self):
        planes = [np.arange(21.) for _ in range(3)]
        bodies = [self.feature('first', 7.1, 9.8), self.feature('second', 7.2, 9.9)]
        axes, used, skipped = axis_maps(planes, dict(bodies=bodies), 1.)
        self.assertFalse(used)
        self.assertEqual(len(skipped), 2)
        self.assertEqual(axes[2]['anchorsMm'], [(0., 0.), (20., 20.)])

    def test_local_roi_uses_intersecting_cell_bounds_not_only_centres(self):
        with tempfile.TemporaryDirectory() as temp:
            p = Path(temp)
            geometry = np.array([[1, .5, .5, 0, 0, 0, 2, 1, 1], [2.5, .5, .5, 2, 0, 0, 3, 1, 1]], dtype='<f8')
            geometry.tofile(p/'geometry.bin')
            alignment = dict(sourceHash='a'*64, nativeInputGeometrySha256=digest(p/'geometry.bin'),
                             axes=[dict(anchorsMm=[[0, 0], [3, 3]]) for _ in range(3)])
            (p/'alignment.json').write_text(json.dumps(alignment))
            (p/'local.json').write_text(json.dumps(dict(sourceHash='a'*64, selectedRegion='body', boxesMm=[[[1.9, .2, .2], [2, .8, .8]]], targetWidthMm=.25)))
            result = select_local(dict(sourceHash='a'*64, maxCells=100), p, p/'geometry.bin', p/'alignment.json', p/'local.json')
            self.assertEqual(result['requestedCells'], 2)
            with self.assertRaisesRegex(ValueError, 'hard budget'):
                select_local(dict(sourceHash='a'*64, maxCells=2), p/'rejected', p/'geometry.bin', p/'alignment.json', p/'local.json')
            self.assertFalse((p/'rejected/constant/polyMesh/sets/cadLocalRequested').exists())


if __name__ == '__main__':
    unittest.main()
