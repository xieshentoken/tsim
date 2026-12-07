"""Enclose a complete local section of the original J6 cylinder and cover."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parents[2]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--step", required=True, type=Path)
    parser.add_argument("--brep", required=True, type=Path)
    parser.add_argument("--source-binding", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    runtime = os.environ.get("THERMAL_OCP_PYTHON_DIR") or str(next((Path.home() / "ThermalSim/runtime/ocp").glob("*/python")))
    sys.path[:0] = [runtime, str(ROOT / "src/engine/cad")]

    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Cylinder
    from contact_bernstein import Q, derivative, multiply, outward, rational
    from contact_coaxial import cross, dot
    from contact_curved_patch import face_at
    from contact_graph_trim import NativeTrimDomain
    from contact_source_surface import source_surface
    from owned_patch_native import read, solids

    source_step, source_brep = digest(args.step), digest(args.brep)
    binding = json.loads(args.source_binding.read_text())
    if binding["sourceSha256"] != source_step or binding["sourceBrepSha256"] != source_brep:
        raise ValueError("The original STEP or BREP is outside the E195 source binding.")
    if (binding["adjacentFace"], binding["coverFace"], binding["sharedEdge"]) != (60, 258, 195):
        raise ValueError("The retained section seed does not continue the selected J6 support pair.")
    pool = solids(read(args.brep))
    housing, cover = face_at(pool[5], 60), face_at(pool[27], 258)
    adaptor = BRepAdaptor_Surface(housing)
    if adaptor.GetType() != GeomAbs_Cylinder:
        raise ValueError("The original housing face no longer has its persistent cylinder support.")
    cylinder = adaptor.Cylinder()
    frame = [tuple(map(rational, axis.Direction().Coord())) for axis in (cylinder.XAxis(), cylinder.YAxis(), cylinder.Axis())]
    determinant = dot(frame[0], cross(frame[1], frame[2]))
    dual = [tuple(a / determinant for a in cross(frame[j], frame[k])) for j, k in ((1, 2), (2, 0), (0, 1))]
    origin = tuple(map(rational, cylinder.Location().Coord()))
    radius = rational(cylinder.Radius())
    cover_chart = tuple(map(Q, (".99", ".99002", ".41075", ".41089")))
    cover_trim = NativeTrimDomain(cover).certify(cover_chart)
    if not cover_trim["passed"]:
        raise ValueError("A native cover trim enters the whole branch chart.")

    # The implicit support equation in native dual coordinates at a homogeneous
    # cover point is Xi^2 + Eta^2 - R^2 W^2. Its numerator can be bounded before division.
    def atan_bounds(value):
        # The alternating series encloses atan for every ratio in the retained chart.
        order = 32
        low = sum((-1)**i * value**(2*i+1) / (2*i+1) for i in range(order))
        return low, low + value**(2*order+1)/(2*order+1)

    def enclosure(values):
        return [outward(min(values)), outward(max(values), True)]

    pi_low = Q("3.14159265358979323846264338327950288419716939937510")
    pi_high = pi_low + Q(1, 10**50)
    surface = source_surface(cover)
    cylinder_trim = NativeTrimDomain(housing)
    left, right, du, covered_cylinder = [], [], [], []
    _, _, v_start, v_end = cover_chart
    count = 12
    for i in range(count):
        v0 = v_start + (v_end - v_start) * Q(i, count)
        v1 = v_start + (v_end - v_start) * Q(i + 1, count)
        angle_ratios, axial = [], []
        for (u0, u1, _, _), control in surface.bezier((*cover_chart[:2], v0, v1)):
            weights = [[pole[3] for pole in row] for row in control]
            transformed = [[tuple(dot(vector, tuple(pole[j] - origin[j] * pole[3] for j in range(3)))
                                  for vector in dual) for pole in row] for row in control]
            xi, eta, along = ([[p[j] for p in row] for row in transformed] for j in range(3))
            residual = [[x + y - radius**2 * w for x, y, w in zip(x_row, y_row, w_row)]
                        for x_row, y_row, w_row in zip(multiply(xi, xi), multiply(eta, eta), multiply(weights, weights))]
            du.extend(value / (u1 - u0) for row in derivative(residual, 0) for value in row)
            if u0 == cover_chart[0]:
                left.extend(residual[0])
            if u1 == cover_chart[1]:
                right.extend(residual[-1])
            for x_row, y_row, a_row, w_row in zip(xi, eta, along, weights):
                for x, y, a, w in zip(x_row, y_row, a_row, w_row):
                    if not x < 0 or not y < 0 or not 0 < x / y < 1:
                        raise ValueError("The retained cylinder chart leaves its third-quadrant arctangent branch.")
                    angle_ratios.append(x / y)
                    axial.append(a / w)
        u_low = 3*pi_low/2 - atan_bounds(max(angle_ratios))[1]
        u_high = 3*pi_high/2 - atan_bounds(min(angle_ratios))[0]
        housing_chart = (u_low, u_high, min(axial), max(axial))
        trim = cylinder_trim.certify(housing_chart)
        if not trim["passed"]:
            raise ValueError(f"Unresolved cylinder trim in {tuple(map(float, housing_chart))}: {trim}")
        covered_cylinder.append({"coverV": enclosure((v0, v1)), "cylinderUv": [
            *enclosure(housing_chart[:2]), *enclosure(housing_chart[2:])], "trim": trim})
    if not left or not right or not du or min(left) <= 0 or max(right) >= 0 or max(du) >= 0:
        raise ValueError("The entire chart lacks a strictly monotone signed radial zero for each cover V.")
    if digest(args.step) != source_step or digest(args.brep) != source_brep:
        raise ValueError("The original source changed during the section proof.")

    result = {
        "schemaVersion": 1, "sourceStepSha256": source_step, "sourceBrepSha256": source_brep,
        "e195BindingSha256": digest(args.source_binding), "originalSourceFaces": [[5, 60], [27, 258]],
        "coverUv": [*enclosure(cover_chart[:2]), *enclosure(cover_chart[2:])],
        "cylinderTrimSections": covered_cylinder,
        "lowerUCylinderPolynomialNumerator": enclosure(left),
        "upperUCylinderPolynomialNumerator": enclosure(right),
        "cylinderPolynomialNumeratorDerivativeCoverU": enclosure(du),
        "coverTrim": cover_trim,
        "uniqueLocalIntersectionOverCompleteCoverVInterval": True, "overlapComponentEnclosed": False,
        "engineeringAccepted": False,
        "scope": "One bounded local section of the two original trimmed source faces. Requires additional section continuation, material ownership and closure evidence.",
    }
    with args.output.open("x") as stream:
        json.dump(result, stream, indent=2, allow_nan=False)
        stream.write("\n")


if __name__ == "__main__":
    main()
