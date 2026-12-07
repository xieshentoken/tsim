"""Bound the serialized positive-gap J6 mesh interfaces against the original CAD."""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path


def sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def mesh_interfaces(path, layout, rational, origin):
    ny, nz = layout["tangentialCells"]
    solid, gas, cover = layout["normalCells"]
    stride = (ny + 1) * (nz + 1)
    interfaces = (solid, solid + gas)
    surfaces = [{} for _ in interfaces]
    labels = set()
    with path.open() as mesh:
        for line in mesh:
            if line.rstrip() == "$Nodes":
                break
        size = int(next(mesh))
        if size != (solid + gas + cover + 1) * stride:
            raise ValueError("The MSH node count does not match the recorded directional grid.")
        for _ in range(size):
            label, *xyz = next(mesh).split()
            index = int(label) - 1
            if index in labels or not 0 <= index < size or len(xyz) != 3:
                raise ValueError("The directional MSH must preserve unique node labels and coordinates.")
            labels.add(index)
            level, tangent = divmod(index, stride)
            if level in interfaces:
                surfaces[interfaces.index(level)][tangent] = tuple(origin[i] + 1000 * rational(float(value)) for i, value in enumerate(xyz))
    return [[surface[tangent] for tangent in range(stride)] for surface in surfaces]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-step", required=True, type=Path)
    parser.add_argument("--source-brep", required=True, type=Path)
    parser.add_argument("--coupon", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    runtime = os.environ.get("THERMAL_OCP_PYTHON_DIR")
    if not runtime:
        runtime = str(next((Path.home() / "ThermalSim/runtime/ocp").glob("*/python")))
    sys.path[:0] = [runtime, str(root / "src/engine/cad")]
    from OCP.BRep import BRep_Builder, BRep_Tool
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS, TopoDS_Shape
    from OCP.gp import gp_Pnt
    from contact_bernstein import Q, outward, projected_graph_bounds, rational
    from contact_curved_patch import chart_rectangle, check_coverage, common_plane_rows, inverse_seed
    from contact_graph_trim import NativeTrimDomain
    from contact_graph_void import bounds, overlap
    from contact_source_surface import source_surface

    samples = json.loads((args.coupon / "measured-columns.json").read_text())
    result = json.loads((args.coupon / "result.json").read_text())
    mesh = args.coupon / "mesh-si.msh"
    for key, path in (("sourceStepSha256", args.source_step), ("sourceBrepSha256", args.source_brep)):
        if sha(path) != samples[key] or result[key] != samples[key]:
            raise ValueError("The source CAD identity does not match the recorded coupon.")
    if sha(mesh) != result["meshSha256"] or [samples["sourceFace"], samples["targetFace"]] != [[5, 120], [27, 267]]:
        raise ValueError("The physical mesh or verified J6 face identity differs.")

    def occurrences(shape, kind):
        explorer = TopExp_Explorer(shape, kind)
        while explorer.More():
            yield explorer.Current()
            explorer.Next()

    shape = TopoDS_Shape()
    if not BRepTools.Read_s(shape, str(args.source_brep), BRep_Builder()):
        raise ValueError("The source BREP could not be read.")
    solids = list(occurrences(shape, TopAbs_SOLID))
    if len(solids) != 29:
        raise ValueError("The source BREP does not have the original 29 bodies.")
    source_faces = [(5, 120), (27, 267)]
    owners = {body: list(map(TopoDS.Face, occurrences(solids[body], TopAbs_FACE))) for body, _ in source_faces}
    faces = [owners[body][index] for body, index in source_faces]

    columns = [column for row in samples["columns"] for column in row]
    central_column = columns[len(columns) // 2]
    origin = tuple(map(rational, result["sourceOriginMm"]))
    actual = mesh_interfaces(mesh, result["construction"], rational, origin)
    original_nodes = [[tuple(map(rational, column[key])) for column in columns] for key in ("sourceMm", "targetMm")]
    if any(len(side) != len(columns) for side in actual):
        raise ValueError("The material interfaces do not have the recorded measured-column count.")
    node_error = [max(abs(a - b) for loaded, sampled in zip(side, original) for a, b in zip(loaded, sampled))
                  for side, original in zip(actual, original_nodes)]
    if max(node_error) >= Q(1, 10**13):
        raise ValueError("A serialized interface differs from the measured source points.")

    half = max(abs(point[axis] - origin[axis]) for side in actual for point in side for axis in (1, 2)) + Q(1, 10**11)
    yz_rows = [tuple(Q(axis == dim) for dim in range(3)) + (-origin[axis],) for axis in range(3)]
    surfaces = [source_surface(face) for face in faces]
    seeds = [inverse_seed(surface, central_column[key], yz_rows, (0, 0))
             for surface, key in zip(surfaces, ("sourceUv", "targetUv"))]
    common_rows, _ = common_plane_rows(surfaces[0], seeds[0], yz_rows, (0, 0))
    common_heights, interfaces = [], []
    for face_id, face, surface, seed, points in zip(source_faces, faces, surfaces, seeds, actual):
        rect, order, flips = chart_rectangle(surface, seed, yz_rows, half)
        trim = NativeTrimDomain(face).certify(rect)
        if not trim["passed"]:
            raise ValueError("An original trim could not be excluded from the complete coupon chart.")
        common = projected_graph_bounds(surface, rect, origin, (0, 0), order, flips, common_rows)
        check_coverage(common, half)
        common_heights.append(common["height"])
        tangent_rows, _ = common_plane_rows(surface, seed, yz_rows, (0, 0))
        own = projected_graph_bounds(surface, rect, origin, (0, 0), order, flips, tangent_rows)
        check_coverage(own, half)
        axis = tangent_rows[0]
        heights = [sum(a * b for a, b in zip(axis[:3], point)) + axis[3] for point in points]
        # Both the material-face interpolant and source support stay within their residual ranges.
        chord_error = max(max(heights) - own["height"][0], own["height"][1] - min(heights))
        interfaces.append({"face": face_id, "trim": trim, "jacobianMinima": [outward(value) for value in common["jacobianMinima"]],
                           "maxVerticalFacetToSourceErrorMm": outward(chord_error, True)})

    gas = (common_heights[1][0] - common_heights[0][1], common_heights[1][1] - common_heights[0][0])
    if gas[0] <= 0:
        raise ValueError("The original supports do not certify a strictly positive gap across the coupon.")
    depth = result["construction"]["solidDepthMm"]
    # The solid endpoints and material interfaces enclose all the physical interpolation cells.
    ends = [point for column in columns for point in (
        column["sourceMm"], column["targetMm"],
        [p - depth * n for p, n in zip(column["sourceMm"], column["normal"])],
        [p + depth * n for p, n in zip(column["targetMm"], column["normal"])])]
    pad = 1e-12
    lower = [min(point[axis] for point in ends) - pad for axis in range(3)]
    upper = [max(point[axis] for point in ends) + pad for axis in range(3)]
    coupon_bounds = lower + upper
    box = BRepPrimAPI_MakeBox(gp_Pnt(*lower), gp_Pnt(*upper)).Shape()
    other_bodies = [i for i, solid in enumerate(solids) if i not in owners and overlap(bounds(solid), coupon_bounds)]
    other_faces = []
    for (body, selected), chosen in zip(source_faces, faces):
        for index, face in enumerate(owners[body]):
            if index == selected or face.IsSame(chosen) or not overlap(bounds(face), coupon_bounds):
                continue
            distance = BRepExtrema_DistShapeShape(box, face)
            distance.Perform()
            guard = max(2e-7, 2 * BRep_Tool.Tolerance_s(face))
            value = distance.Value() if distance.IsDone() else None
            other_faces.append({"face": [body, index], "distanceMm": value, "guardMm": guard,
                                "excluded": value is not None and value > guard})

    report = {"schemaVersion": 1, "sourceStepSha256": samples["sourceStepSha256"], "sourceBrepSha256": samples["sourceBrepSha256"],
              "meshSha256": result["meshSha256"], "interfaces": interfaces, "sourceOriginMm": result["sourceOriginMm"],
              "wholeFootprintXGapBoundsMm": [outward(gas[0]), outward(gas[1], True)], "couponBoundsMm": coupon_bounds,
              "serializedInterfaceRoundoffMm": [outward(error, True) for error in node_error],
              "otherBodyBoundingBoxOverlaps": other_bodies, "otherOwnerFaceDistanceChecks": other_faces,
              "wholeCouponOtherBoundariesExcluded": not other_bodies and all(row["excluded"] for row in other_faces),
              "scope": "Original STEP support and trim, and actual serialized interface coordinates of this positive coupon only."}
    with args.output.open("x") as output:
        output.write(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
