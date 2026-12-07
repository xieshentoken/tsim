"""Regression for NumPy 2 repr in extruded Gmsh ASCII files."""
import math
from pathlib import Path
import re
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/cad"))
from msh_ascii import node_line


class TypedScalar:
    def __init__(self, value): self.value = value
    def __repr__(self): return f"np.float64({self.value!r})"
    def __float__(self): return float(self.value)


class MshAscii(unittest.TestCase):
    def test_native_scalar_grammar_and_units(self):
        values = [TypedScalar(5.5), TypedScalar(15.0), TypedScalar(3.0)]
        line = node_line(1, values)
        self.assertRegex(line, r"^1 [-+0-9.eE]+ [-+0-9.eE]+ [-+0-9.eE]+\n$")
        self.assertEqual([float(v) for v in line.split()[1:]], [0.0055, 0.015, 0.003])
        self.assertNotIn("np.", line)

    def test_precision_and_nonfinite_rejection(self):
        for value in [0.0, -1e-8, 1234.56789123456, 1e-100]:
            self.assertEqual(float(node_line(2, [value, value, value]).split()[1]), value / 1000)
        for value in [math.nan, math.inf, -math.inf]:
            with self.assertRaisesRegex(ValueError, "finite"): node_line(1, [value, 0, 0])


if __name__ == "__main__": unittest.main(verbosity=2)
