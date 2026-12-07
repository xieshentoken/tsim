"""Compare an explicit positive J6 gas coupon with its equivalent face resistance."""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path


def read_hexahedra(path, np):
    with path.open() as mesh:
        for line in mesh:
            if line.strip() == "$Nodes":
                break
        count = int(next(mesh))
        points = np.empty((count, 3))
        for _ in range(count):
            label, x, y, z = next(mesh).split()
            points[int(label) - 1] = [float(x), float(y), float(z)]
        for line in mesh:
            if line.strip() == "$Elements":
                break
        labels, zones = [], []
        for _ in range(int(next(mesh))):
            words = list(map(int, next(mesh).split()))
            if words[1] == 5:
                labels.append(words[3 + words[2]:])
                zones.append(words[3])
    return points[np.array(labels, dtype=int) - 1], np.array(zones)


def solve_coupon(folder, conductivities, np, sparse, spsolve):
    result = json.loads((folder / "result.json").read_text())
    mesh = folder / "mesh-si.msh"
    with mesh.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    native = result["native"]
    if not native["combinedPassed"] or not all(row["passed"] for row in native["regions"]) or digest != native["checkedMshSha256"]:
        raise ValueError("The reference must use the physical MSH verified by combined and per-region strict checks.")
    points, zones = read_hexahedra(mesh, np)
    normal = result["construction"]["normalCells"]
    ny, nz = result["construction"]["tangentialCells"]
    axes = (sum(normal), ny, nz)
    ids = np.arange(len(zones)).reshape(axes)
    expected = np.broadcast_to(np.repeat((1, 2, 3), normal)[:, None, None], axes).ravel()
    if not np.array_equal(expected, zones):
        raise ValueError("The native zones no longer match the measured directional coupon.")
    k = np.asarray(conductivities)[zones - 1]
    centres = points.mean(axis=1)
    corners = (((0, 3, 7, 4), (1, 2, 6, 5)), ((0, 1, 5, 4), (3, 2, 6, 7)), ((0, 1, 2, 3), (4, 5, 6, 7)))

    def faces(cell, axis, side):
        corners_of_face = points[cell][:, corners[axis][side]]
        a, b, c, d = corners_of_face.transpose(1, 0, 2)
        vector = (np.cross(b - a, c - a) + np.cross(c - a, d - a)) / 2
        area = np.linalg.norm(vector, axis=1)
        return corners_of_face.mean(axis=1), vector / area[:, None], area

    def normal_distance(a, b, n):
        return np.abs(np.einsum("ij,ij->i", a - b, n))

    edges = []
    for axis in range(3):
        low, high = [slice(None)] * 3, [slice(None)] * 3
        low[axis], high[axis] = slice(None, -1), slice(1, None)
        first, second = ids[tuple(low)].ravel(), ids[tuple(high)].ravel()
        face, n, area = faces(first, axis, 1)
        resistance = normal_distance(centres[first], face, n) / k[first] + normal_distance(centres[second], face, n) / k[second]
        edges.append((first, second, area / resistance))

    hot, cold = ids[0].ravel(), ids[-1].ravel()
    cap_conductance = []
    for indices, side in ((hot, 0), (cold, 1)):
        face, n, area = faces(indices, 0, side)
        cap_conductance.append(k[indices] * area / normal_distance(centres[indices], face, n))
    caps = np.r_[hot, cold]
    cap_g = np.concatenate(cap_conductance)

    def temperatures(links, retained):
        lookup = np.full(len(zones), -1, dtype=int)
        lookup[retained] = np.arange(len(retained))
        u, v, g = (np.concatenate(parts) for parts in zip(*links))
        if not np.all(np.isfinite(g) & (g > 0)) or np.any(lookup[np.r_[u, v, caps]] < 0):
            raise ValueError("The conductive graph has invalid connectivity or face conductance.")
        i, j, cap = lookup[u], lookup[v], lookup[caps]
        matrix = sparse.coo_matrix((np.r_[g, g, -g, -g, cap_g], (np.r_[i, j, i, j, cap], np.r_[i, j, j, i, cap])),
                                   shape=(len(retained), len(retained))).tocsr()
        rhs = np.zeros(len(retained))
        rhs[lookup[hot]] = cap_conductance[0]
        t = spsolve(matrix, rhs)
        if not np.all(np.isfinite(t) & (t >= -1e-10) & (t <= 1 + 1e-10)):
            raise ValueError("The isolated unit-temperature conduction problem did not solve.")
        heat_in = np.dot(cap_conductance[0], 1 - t[lookup[hot]])
        heat_out = np.dot(cap_conductance[1], t[lookup[cold]])
        return {"heatInW": float(heat_in), "heatOutW": float(heat_out),
                "relativeHeatImbalance": float(abs(heat_in - heat_out) / max(heat_in, heat_out))}

    explicit = temperatures(edges, np.arange(len(zones)))
    solid_edges = []
    for u, v, g in edges:
        solid = (zones[u] != 2) & (zones[v] != 2)
        solid_edges.append((u[solid], v[solid], g[solid]))
    housing, cover = ids[normal[0] - 1].ravel(), ids[normal[0] + normal[1]].ravel()
    h, hn, ha = faces(housing, 0, 1)
    c, cn, ca = faces(cover, 0, 0)
    mid_normal = hn + cn
    mid_normal /= np.linalg.norm(mid_normal, axis=1)[:, None]
    gap = normal_distance(c, h, mid_normal)
    area_specific_gas_resistance = gap / conductivities[1]
    interface_area = (ha + ca) / 2
    series = (normal_distance(centres[housing], h, hn) / (k[housing] * ha)
              + area_specific_gas_resistance / interface_area
              + normal_distance(centres[cover], c, cn) / (k[cover] * ca))
    solid_edges.append((housing, cover, 1 / series))
    reduced = temperatures(solid_edges, np.flatnonzero(zones != 2))
    return {"sourceStepSha256": result["sourceStepSha256"], "sourceBrepSha256": result["sourceBrepSha256"],
            "meshSha256": digest, "explicitCells": len(zones), "equivalentCells": int(np.count_nonzero(zones != 2)),
            "pairedFaces": len(gap), "equivalentGasResistanceRangeM2KPerW": [float(np.min(area_specific_gas_resistance)), float(np.max(area_specific_gas_resistance))],
            "explicit": explicit, "equivalent": reduced, "relativeHeatFlowDifference": abs(reduced["heatOutW"] / explicit["heatOutW"] - 1)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coupon", required=True, type=Path, action="append")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--conductivity", required=True, type=float, nargs=3, metavar=("HOUSING", "AIR", "COVER"))
    args = parser.parse_args()
    runtime = os.environ.get("THERMAL_NUMERIC_PYTHON_DIR")
    if not runtime:
        runtime = str(next((Path.home() / "ThermalSim/runtime/numeric").glob("*/python")))
    sys.path.insert(0, runtime)
    import numpy as np
    import scipy.sparse as sparse
    from scipy.sparse.linalg import spsolve
    if not all(np.isfinite(value) and value > 0 for value in args.conductivity):
        raise ValueError("All three conductivities must be positive and finite.")
    runs = [solve_coupon(coupon, args.conductivity, np, sparse, spsolve) for coupon in args.coupon]
    report = {"schemaVersion": 1, "conductivityWPerMK": dict(zip(("housing", "air", "cover"), args.conductivity)),
              "method": "Independent steady cell-centred conduction on the actual native positive coupon with a unit temperature difference and insulated sides. Face resistance uses only opposing wall geometry and air conductivity.",
              "runs": runs, "authorizedForEngineeringCase": False,
              "scope": "Positive-gap coupon and reduced heat transfer only. No contact closure, fluid flow, radiation or original task execution."}
    with args.output.open("x") as output:
        output.write(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
