"""Bound film resistance on the eight paired native faces at the J6 contact line."""
import argparse
import hashlib
import itertools
import json
import math
import os
import sys
from fractions import Fraction
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
CAD = ROOT / "src/engine/cad"
MM_PER_M = 1000


def sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def interval_difference(first, second):
    return first[0] - second[1], first[1] - second[0]


def dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def subtract(a, b):
    return [x - y for x, y in zip(a, b)]


def cross(a, b):
    return [a[j] * b[k] - a[k] * b[j] for j, k in ((1, 2), (2, 0), (0, 1))]


def face_geometry(points, housing, cover, conductivity):
    triangles = ((0, 1, 2), (0, 2, 3))
    normals = [cross(subtract(points[b], points[a]), subtract(points[c], points[a])) for a, b, c in triangles]
    areas = [math.hypot(*normal) / 2 for normal in normals]
    area = sum(areas)
    n = [a + b for a, b in zip(*normals)]
    normal = [value / math.hypot(*n) for value in n]
    centre = [sum(weight * sum(points[i][axis] for i in triangle) / 3
                  for weight, triangle in zip(areas, triangles)) / area for axis in range(3)]
    distances = [dot(subtract([value / MM_PER_M for value in owner], centre), normal) for owner in (housing, cover)]
    if distances[0] * distances[1] >= 0:
        raise ValueError("The actual native owners do not lie on opposite sides of the face.")
    solid = sum(abs(d) / k for d, k in zip(distances, (conductivity[0], conductivity[2])))
    return areas, solid, distances


def sliced_gap(nominal_root_distances, root_band, gap_slope, factor, triangle_areas, count):
    """Split the native face into strips while retaining the area of both face triangles."""
    edges = ((0, 2), (1, 2), (0, 3))
    strips = []
    for i in range(count):
        start, end = Fraction(i, count), Fraction(i + 1, count)
        values = [t * nominal_root_distances[a] + (1 - t) * nominal_root_distances[b]
                  for a, b in edges for t in (start, end)]
        distance = (min(values) - root_band, max(values) + root_band)
        possible_x = [d * slope for d in distance for slope in gap_slope]
        possible_normal = [gap * scale / MM_PER_M for gap in (min(possible_x), max(possible_x)) for scale in factor]
        first_area = end**2 - start**2
        second_area = (1 - start)**2 - (1 - end)**2
        area = Fraction(triangle_areas[0]) * first_area + Fraction(triangle_areas[1]) * second_area
        strips.append((area, min(possible_normal), max(possible_normal)))
    return strips


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-coupon", type=Path, required=True)
    parser.add_argument("--native-taper", type=Path, required=True)
    parser.add_argument("--conductivity", type=float, nargs=3, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not all(math.isfinite(k) and k > 0 for k in args.conductivity):
        raise ValueError("All three material conductivities must be positive and finite.")
    runtime = os.environ.get("THERMAL_OCP_PYTHON_DIR") or str(next((Path.home() / "ThermalSim/runtime/ocp").glob("*/python")))
    sys.path[:0] = [runtime, str(CAD)]
    from OCP.BRep import BRep_Tool
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt
    from contact_bernstein import projected_graph_bounds, outward
    from contact_curved_patch import chart_rectangle, check_coverage, common_plane_rows, inverse_seed
    from contact_graph_trim import NativeTrimDomain
    from contact_graph_void import bounds, overlap
    from contact_source_surface import source_surface
    from local_junction_layer_geometry import graph_metric, normal_gap_factors
    from owned_patch_native import read, solids
    from thin_contact_transition import bound_face_conduction

    source = json.loads((args.source_coupon / "result.json").read_text())
    native = json.loads(args.native_taper.read_text())
    proof = Path(source["geometryProofFile"])
    proof_summary = json.loads(proof.read_text())
    for name in ("sourceStep", "sourceBrep"):
        expected = native[name + "Sha256"]
        if sha(Path(source[name])) != expected or expected != source[name + "Sha256"] or expected != proof_summary[name + "Sha256"]:
            raise ValueError("The original source, closure certificate and native reciprocal faces do not match.")
    if sha(proof) != source["geometryProofSha256"] or not proof_summary["uniqueContinuousClosureInCorridor"]:
        raise ValueError("The original continuous closure certificate is missing or changed.")
    if source["sourceOriginMm"] != native["sourceOriginMm"] or len(native["faces"]) != 8:
        raise ValueError("The native faces do not cover the eight signed transition strips in the original frame.")
    roots = source["roots"]
    if len(roots) != len(native["faces"]) + 1:
        raise ValueError("The native transition rows no longer match the original root ordering.")
    pool = solids(read(source["sourceBrep"]))

    def face_at(body, ordinal):
        explorer = TopExp_Explorer(pool[body], TopAbs_FACE)
        for _ in range(ordinal):
            explorer.Next()
        return TopoDS.Face(explorer.Current())

    locations = proof_summary["sourceFaces"]
    faces = [face_at(*location) for location in locations]
    supports = [source_surface(face) for face in faces]
    trims = [NativeTrimDomain(face) for face in faces]
    starting_uv = ((.90, .5154), (.975, .484))

    def chart(y, z, radius, metrics=False):
        rows = ((1, 0, 0, 0), (0, 1, 0, -y), (0, 0, 1, -z))
        seeds = [inverse_seed(support, uv, rows, (0, 0)) for support, uv in zip(supports, starting_uv)]
        tangent_rows, _ = common_plane_rows(supports[0], seeds[0], rows, (0, 0))
        heights, gradients = [], []
        for i, (support, trim, uv) in enumerate(zip(supports, trims, seeds)):
            rectangle, order, flips = chart_rectangle(support, uv, rows, radius)
            graphs = projected_graph_bounds(support, rectangle, (0, 0, 0), (0, 0), order, flips, tangent_rows)
            check_coverage(graphs, radius)
            if not trim.certify(rectangle)["passed"]:
                raise ValueError("The complete source trim cannot be verified for a taper face.")
            _, (du, dv) = support.derivatives(*uv)
            normal_x = cross(du, dv)[0] * (-1 if faces[i].Orientation() == TopAbs_REVERSED else 1)
            if (i == 0 and normal_x <= 0) or (i == 1 and normal_x >= 0):
                raise ValueError("The original housing and cover do not face into the same source gap.")
            heights.append(graphs["height"])
            if metrics:
                gradients.append(graph_metric(support, rectangle))
        return interval_difference(heights[1], heights[0]), gradients

    endpoint_margin = Fraction(1, 40000000)  # 0.025 nm, with both endpoint signs checked independently.
    root_coordinates = [(Fraction(row["yMm"]), Fraction(row["zRootMm"])) for row in roots]
    for y, z in root_coordinates:
        yz_radius = Fraction(1, 10**11)
        lower, _ = chart(y, z - endpoint_margin, yz_radius)
        upper, _ = chart(y, z + endpoint_margin, yz_radius)
        if lower[0] <= 0 or upper[1] >= 0:
            raise ValueError("An original root endpoint could not be enclosed with its two certified signs.")
    origin = list(map(Fraction, native["sourceOriginMm"]))
    hull_points = [[Fraction(point[j]) * MM_PER_M + origin[j] for j in range(3)]
                   for row in native["faces"] for point in row["verticesM"]]
    hull_points += [[Fraction(value) + origin[j] for j,value in enumerate(row[owner]["ownerCentreMm"])]
                    for row in native["faces"] for owner in ("housing", "cover")]
    hull_margin = Fraction(1, 10**7)
    lower = [outward(min(p[j] for p in hull_points) - hull_margin) for j in range(3)]
    upper = [outward(max(p[j] for p in hull_points) + hull_margin, True) for j in range(3)]
    hull = lower + upper
    test_box = BRepPrimAPI_MakeBox(gp_Pnt(*lower), gp_Pnt(*upper)).Shape()
    owner_indices = [location[0] for location in locations]
    unrelated = [i for i, body in enumerate(pool) if i not in owner_indices and overlap(hull, bounds(body))]
    other_owner_faces = []
    for (body, _), active_face in zip(locations, faces):
        explorer = TopExp_Explorer(pool[body], TopAbs_FACE)
        while explorer.More():
            face = TopoDS.Face(explorer.Current())
            explorer.Next()
            if face.IsSame(active_face) or not overlap(hull, bounds(face)):
                continue
            distance = BRepExtrema_DistShapeShape(test_box, face)
            distance.Perform()
            value = distance.Value() if distance.IsDone() else None
            guard = max(2e-7, 2 * BRep_Tool.Tolerance_s(face))
            other_owner_faces.append({"sourceBody": body, "minimumDistanceMm": value, "guardMm": guard,
                                      "excluded": value is not None and value > guard})
    if unrelated or not all(row["excluded"] for row in other_owner_faces):
        raise ValueError("A different original boundary may enter the complete taper-face and owner-centre hull.")
    result = []
    for i, row in enumerate(native["faces"]):
        local = row["verticesM"]
        projected = [[Fraction(point[j]) * MM_PER_M + origin[j] for j in (1, 2)] for point in local]
        (y0, z0), (y1, z1) = root_coordinates[i:i+2]
        tolerance = Fraction(1, 10**11)
        if (abs(projected[3][0] - y0) > tolerance or abs(projected[2][0] - y1) > tolerance
                or abs(projected[3][1] - z0) > tolerance or abs(projected[2][1] - z1) > tolerance):
            raise ValueError("The reciprocal face does not belong to its measured closure edge.")
        midpoint = [(min(p[j] for p in projected) + max(p[j] for p in projected))/2 for j in range(2)]
        padding = Fraction(1, 10**7)
        half = max(abs(p[j] - midpoint[j]) for p in projected for j in range(2)) + padding
        _, (housing, cover) = chart(*midpoint, half, metrics=True)
        slope_y, slope_z = [interval_difference(cover["gradientFractionBounds"][j], housing["gradientFractionBounds"][j]) for j in range(2)]
        if slope_z[1] >= 0:
            raise ValueError("The signed source gap may reverse inside a native taper face.")
        root_slope = [-dy / dz for dy, dz in itertools.product(slope_y, slope_z)]
        chord_slope = (z1-z0)/(y1-y0)
        root_band = (endpoint_margin + (y1-y0)/2 * max(abs(v-chord_slope) for v in root_slope)
                     + tolerance * (1 + max(map(abs, root_slope))))
        distance_to_chord = [z0 + (y-y0) * chord_slope - z for y,z in projected]
        maximum_gap = max(Fraction(0), max(distance_to_chord) + root_band) * -slope_z[0]
        factors = normal_gap_factors(housing, cover)
        if root_band + maximum_gap * max(map(Fraction, factors["maximumYzRayShiftPerAxialGap"])) >= padding:
            raise ValueError("The true root or a projected source-normal ray may leave its certified padded chart.")
        areas, solid, distances = face_geometry(local, row["housing"]["ownerCentreMm"], row["cover"]["ownerCentreMm"], args.conductivity)
        normal_factor = list(map(Fraction, factors["normalThicknessPerAxialGap"]))
        refinements = []
        for n in (16, 64):
            strips = sliced_gap(distance_to_chord, root_band, (-slope_z[1], -slope_z[0]), normal_factor, areas, n)
            bounded = bound_face_conduction(strips, solid, args.conductivity[1])
            low, high = bounded["conductanceWPerK"]
            bounded.update(strips=n, relativeHeatBracket=(high-low)/high,
                           contactSidePossibleAreaM2=outward(sum(a for a, lo, _ in strips if lo <= 0), True))
            refinements.append(bounded)
        result.append({"housingFace": row["housing"]["faceIndex"], "coverFace": row["cover"]["faceIndex"],
                       "signedOwnerCentroidDistancesM": distances, "solidSeriesResistanceM2KPerW": solid,
                       "rootChordDepartureUpperMm": outward(root_band, True), "maximumNormalGapUpperMm": outward(maximum_gap * normal_factor[1], True),
                       "gapSlopeZInterval": [outward(slope_z[0]), outward(slope_z[1], True)], "refinements": refinements})
    with args.output.open("x") as output:
        json.dump({"schemaVersion": 1, "sourceStepSha256": native["sourceStepSha256"], "sourceBrepSha256": native["sourceBrepSha256"],
                   "physicalNativeMeshSha256": native["meshSha256"], "nativeTaperReceiptSha256": sha(args.native_taper),
                   "conductivityWPerMK": dict(zip(("housing","air","cover"), args.conductivity)), "faces": result,
                   "sourceBoundaryExclusion":{"ownerCentreAndFaceHullMm": hull,
                                               "otherBodiesExcluded": len(pool) - len(owner_indices),
                                               "distanceTests": other_owner_faces},
                   "scope": "Finite contact-strip geometry and bounded two-point series conduction using native owner centres. Does not approve the mixed J6 assembly or claim an arbitrary three-dimensional temperature trace."},
                  output, indent=2, allow_nan=False)
        output.write("\n")


if __name__ == "__main__":
    main()
