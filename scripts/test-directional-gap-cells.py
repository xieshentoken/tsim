"""Observable shared connectivity and fail-closed positive-column construction."""
from collections import Counter
import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/cad"))
from directional_gap_cells import build


def construct(columns, origin, depth, **kwargs):
    return build(columns, origin, depth, regions=kwargs.pop("regions", ("housing", "air", "cover")), **kwargs)


class DirectionalGapTests(unittest.TestCase):
    def columns(self):
        return [[{"sourceMm": [10., 20. + j * 1e-6, 30. + k * 1e-6],
                  "targetMm": [10. + 2e-7, 20. + j * 1e-6, 30. + k * 1e-6],
                  "normal": [1., 0., 0.]} for k in range(3)] for j in range(3)]

    def test_closed_shared_three_domain_mesh_in_physical_units(self):
        columns = self.columns()
        names, nodes, elements, evidence = construct(columns, [10, 20, 30], 2e-6)
        self.assertEqual(len(nodes), 7 * 3 * 3)
        self.assertEqual(evidence["hexahedra"], 24)
        cells = [row for row in elements if row[0] == 5]
        self.assertEqual(Counter(row[1][0] for row in cells), {1: 8, 2: 8, 3: 8})
        faces = ((0, 1, 2, 3), (4, 5, 6, 7), (0, 1, 5, 4),
                 (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7))
        incidence, owners = Counter(), {}
        for _, tags, ids in cells:
            a, b, c, d = (nodes[ids[i]] for i in (0, 1, 3, 4))
            self.assertGreater((b[0] - a[0]) * (c[1] - a[1]) * (d[2] - a[2]), 0)
            for face in faces:
                key = tuple(sorted(ids[i] for i in face))
                incidence[key] += 1
                owners.setdefault(key, []).append(tags[0])
        self.assertTrue(all(count in (1, 2) for count in incidence.values()))
        boundary = Counter(tuple(sorted(row[2])) for row in elements if row[0] == 3)
        self.assertEqual(boundary, Counter({face: 1 for face, count in incidence.items() if count == 1}))
        interfaces = Counter(tuple(sorted(value)) for value in owners.values() if len(set(value)) == 2)
        self.assertEqual(interfaces, {(1, 2): 4, (2, 3): 4})
        # Exact shared IDs carry the measured endpoint coordinates; there is no
        # independently rounded copy on the other side of an interface.
        self.assertAlmostEqual(nodes[19][0], 0.)
        self.assertAlmostEqual(nodes[37][0], 2e-10)
        self.assertIn('3 2 "air"', names)

    def test_does_not_idealize_zero_negative_or_unresolved_gap(self):
        for gap in (0., -1e-7, 1e-12):
            columns = self.columns()
            columns[1][1]["targetMm"][0] = 10 + gap
            with self.subTest(gap=gap), self.assertRaisesRegex(ValueError, "positive normal gap"):
                construct(columns, [10, 20, 30], 2e-6)

    def test_normal_and_minimum_topological_directions_required(self):
        with self.assertRaisesRegex(ValueError, "two normal cells"):
            construct(self.columns(), [10, 20, 30], 2e-6, normal_cells=(2, 1, 2))
        with self.assertRaisesRegex(ValueError, "two cells"):
            construct(self.columns()[:2], [10, 20, 30], 2e-6)
        columns = self.columns()
        columns[0][0]["normal"] = [2., 0., 0.]
        with self.assertRaisesRegex(ValueError, "unit normal"):
            construct(columns, [10, 20, 30], 2e-6)
        columns = self.columns()
        columns[0][0]["targetMm"][1] += 1e-7
        with self.assertRaisesRegex(ValueError, "positive normal gap"):
            construct(columns, [10, 20, 30], 2e-6)
        columns = self.columns()
        columns[0][0]["normal"] = [-1., 0., 0.]
        with self.assertRaisesRegex(ValueError, "positive normal gap"):
            construct(columns, [10, 20, 30], 2e-6)
        columns = self.columns()
        columns[0][0] = None
        with self.assertRaisesRegex(ValueError, "mapping"):
            construct(columns, [10, 20, 30], 2e-6)

    def test_inputs_remain_unchanged_and_invalid_configuration_rejected(self):
        columns = self.columns()
        before = copy.deepcopy(columns)
        construct(columns, [10, 20, 30], 2e-6)
        self.assertEqual(columns, before)
        for kwargs in ({"normal_cells": None}, {"regions": [[], "air", "cover"]}, {"regions": ["a", "a", "b"]}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                construct(columns, [10, 20, 30], 2e-6, **kwargs)


if __name__ == "__main__":
    unittest.main()
