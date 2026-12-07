"""Bound a face's effective film law when its certified gas gap can reach zero."""
import math
from fractions import Fraction


def _number(value):
    if type(value) not in (float, int, Fraction) or not math.isfinite(value):
        raise ValueError("Thermal resistance bounds require finite numbers.")
    return Fraction(value)


def _rounded(value, upward):
    rounded = float(value)
    if (Fraction(rounded) < value) if upward else (Fraction(rounded) > value):
        return math.nextafter(rounded, math.inf if upward else -math.inf)
    return rounded


def bound_face_conduction(subfaces, solid_resistance, gas_conductivity):
    """Enclose conductance and a uniform area-specific film for one native face.

    Each disjoint strip contributes (area in m², signed gap lower/upper in m).
    A proved overlap has zero film thickness. The two neighbouring solid
    half-cells keep local total resistance finite at the contact line.
    """
    solid, gas = _number(solid_resistance), _number(gas_conductivity)
    if solid <= 0 or gas <= 0:
        raise ValueError("Positive series solid resistance and gas conductivity are required.")
    area_sum = Fraction(0)
    conductances = [Fraction(0), Fraction(0)]
    film_moments = [Fraction(0), Fraction(0)]
    for area_m2, gap_low_m, gap_high_m in subfaces:
        area, low, high = map(_number, (area_m2, gap_low_m, gap_high_m))
        if area <= 0 or low > high:
            raise ValueError("Each strip requires positive area and ordered signed gap bounds.")
        area_sum += area
        for i, gap in enumerate((low, high)):
            film = max(Fraction(0), gap) / gas
            conductance = area / (solid + film)
            conductances[i] += conductance
            film_moments[i] += film * conductance
    if not area_sum:
        raise ValueError("At least one certified face strip is required.")
    # A/C - R_s in a form that stays precise when the film is much thinner
    # than either solid half-cell. Equivalent film increases with each gap.
    film = [moment / conductance for moment, conductance in zip(film_moments, conductances)]
    return {
        "faceAreaM2": float(area_sum),
        "conductanceWPerK": [_rounded(conductances[1], False), _rounded(conductances[0], True)],
        "filmResistanceM2KPerW": [_rounded(film[0], False), _rounded(film[1], True)],
    }
