"""Tests of the bounded gas-to-ideal-contact interface law."""
import math
import sys
import unittest
from fractions import Fraction
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/cad"))
from thin_contact_transition import bound_face_conduction


class ContactTransitionTests(unittest.TestCase):
    def test_contact_line_and_negative_gap_have_ideal_limit(self):
        result = bound_face_conduction([(2, -1, 0), (1, 0, 0)], 2, 1)
        self.assertEqual(result["conductanceWPerK"], [1.5, 1.5])
        self.assertEqual(result["filmResistanceM2KPerW"], [0, 0])

    def test_positive_uniform_film_is_preserved(self):
        result = bound_face_conduction([(4, 1, 1)], 2, 2)
        self.assertEqual(result["filmResistanceM2KPerW"], [0.5, 0.5])
        self.assertLessEqual(result["conductanceWPerK"][0], 1.6)
        self.assertGreaterEqual(result["conductanceWPerK"][1], 1.6)

    def test_refinement_encloses_integrated_linear_taper(self):
        exact = math.log1p(.5) / .5
        previous = (0, math.inf)
        for n in (4, 8, 16, 32):
            sections = [(Fraction(1, n), Fraction(i, 2*n), Fraction(i+1, 2*n)) for i in range(n)]
            low, high = bound_face_conduction(sections, 1, 1)["conductanceWPerK"]
            self.assertLessEqual(low, exact)
            self.assertGreaterEqual(high, exact)
            self.assertGreater(low, previous[0])
            self.assertLess(high, previous[1])
            previous = low, high

    def test_tiny_film_survives_combination_with_large_solid_resistance(self):
        film = 2.**-80
        self.assertEqual(bound_face_conduction([(1, film, film)], 1, 1)["filmResistanceM2KPerW"], [film, film])

    def test_incomplete_or_nonphysical_inputs_are_rejected(self):
        for sections, solid, gas in (([], 1, 1), ([(0, 0, 0)], 1, 1), ([(1, 1, 0)], 1, 1),
                                     ([(1, 0, math.inf)], 1, 1), ([(1, 0, 0)], 0, 1), ([(1, 0, 0)], 1, 0)):
            with self.subTest(sections=sections, solid=solid, gas=gas):
                with self.assertRaises(ValueError):
                    bound_face_conduction(sections, solid, gas)


if __name__ == "__main__":
    unittest.main()
