"""Shared physical hexahedra along measured, strictly positive source-normal rays.

Sampling, source ownership and approximation bounds belong to the caller. This
builder neither replaces a zero/negative gap nor validates a CAD surface from
its samples. Final native checks still apply to the combined and split mesh.
"""
import math
from collections.abc import Mapping


def build(columns, origin_mm, solid_depth_mm, *, regions, normal_cells=(2, 2, 2),
          pairing_error_mm=1e-11):
    """Return MSH2 names/nodes/elements and scope evidence, in physical metres.

    columns[j][k] contains sourceMm, targetMm and an outward unit normal.
    Every region needs two normal cells: mappedWall/exterior faces do not
    supply the missing normal direction in the regional v2512 determinant.
    """
    def finite_vector(value):
        return (isinstance(value, (tuple, list)) and len(value) == 3
                and all(type(v) in (int, float) and math.isfinite(v) for v in value))

    if (not finite_vector(origin_mm) or type(solid_depth_mm) not in (int, float)
            or not math.isfinite(solid_depth_mm) or solid_depth_mm <= 0
            or type(pairing_error_mm) not in (int, float)
            or not math.isfinite(pairing_error_mm) or pairing_error_mm <= 0):
        raise ValueError("Finite source coordinates, solid depth and pairing error are required.")
    if (not isinstance(normal_cells, (tuple, list)) or len(normal_cells) != 3
            or any(type(n) is not int or not 2 <= n <= 256 for n in normal_cells)
            or not isinstance(regions, (tuple, list)) or len(regions) != 3
            or any(not isinstance(name, str) or not name or '"' in name or '\n' in name for name in regions)
            or len(set(regions)) != 3):
        raise ValueError("Three distinct regions with at least two normal cells each are required.")
    if (not isinstance(columns, (tuple, list)) or len(columns) < 3
            or any(not isinstance(row, (tuple, list)) for row in columns) or len(columns[0]) < 3
            or any(len(row) != len(columns[0]) for row in columns)):
        raise ValueError("A rectangular grid with at least two cells in each tangent direction is required.")
    ny, nz = len(columns) - 1, len(columns[0]) - 1
    total_normal = sum(normal_cells)
    if total_normal * ny * nz > 3000000:
        raise ValueError("The physical layer construction exceeds the three-million-cell local budget.")
    nodes, elements, gaps = {}, [], []
    def node(i, j, k):
        return (i * (ny + 1) + j) * (nz + 1) + k + 1

    for j, row in enumerate(columns):
        for k, column in enumerate(row):
            if not isinstance(column, Mapping):
                raise ValueError("Each measured source column must be a mapping.")
            source, target, normal = (column.get(key) for key in ("sourceMm", "targetMm", "normal"))
            if not all(finite_vector(value) for value in (source, target, normal)):
                raise ValueError("Each measured source column needs finite endpoints and a unit normal.")
            if abs(math.hypot(*normal) - 1) > 1e-10:
                raise ValueError("A measured source column does not have a unit normal.")
            delta = [b - a for a, b in zip(source, target)]
            gap = math.fsum(d * n for d, n in zip(delta, normal))
            residual = math.hypot(*(d - gap * n for d, n in zip(delta, normal)))
            if gap <= 2 * pairing_error_mm or residual > pairing_error_mm:
                raise ValueError("A source column has no resolved strictly positive normal gap.")
            gaps.append(gap)
            positions = []
            for region, count in enumerate(normal_cells):
                for q in range(count + 1):
                    if region and q == 0:
                        continue
                    alpha = q / count
                    if region == 0:
                        point = [p - solid_depth_mm * (1 - alpha) * n for p, n in zip(source, normal)]
                    elif region == 1:
                        # Reuse both measured endpoints exactly at interfaces.
                        point = list(source) if q == 0 else list(target) if q == count else [a + alpha * d for a, d in zip(source, delta)]
                    else:
                        point = [p + solid_depth_mm * alpha * n for p, n in zip(target, normal)]
                    positions.append(tuple((p - o) * .001 for p, o in zip(point, origin_mm)))
            for i, point in enumerate(positions):
                nodes[node(i, j, k)] = point
    layers = [region + 1 for region, count in enumerate(normal_cells) for _ in range(count)]
    for i, physical in enumerate(layers):
        for j in range(ny):
            for k in range(nz):
                ids = [node(i + a, j + b, k + c) for a, b, c in
                       ((0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0),
                        (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1))]
                elements.append((5, [physical, physical], ids))
    def quad(ids):
        elements.append((3, [101, 101], ids))
    for j in range(ny):
        for k in range(nz):
            for i in (0, total_normal):
                quad([node(i, j, k), node(i, j + 1, k), node(i, j + 1, k + 1), node(i, j, k + 1)])
    for i in range(total_normal):
        for k in range(nz):
            for j in (0, ny):
                quad([node(i, j, k), node(i + 1, j, k), node(i + 1, j, k + 1), node(i, j, k + 1)])
        for j in range(ny):
            for k in (0, nz):
                quad([node(i, j, k), node(i + 1, j, k), node(i + 1, j + 1, k), node(i, j + 1, k)])
    names = [f'3 {i} "{name}"' for i, name in enumerate(regions, 1)] + ['2 101 "patchExterior"']
    return names, nodes, elements, {
        "method": "measured-source-normal-shared-hexahedra", "normalCells": list(normal_cells),
        "tangentialCells": [ny, nz], "hexahedra": total_normal * ny * nz,
        "solidDepthMm": solid_depth_mm, "sampledNormalGapRangeMm": [min(gaps), max(gaps)],
        "sourceOriginMm": list(origin_mm), "units": "m", "pairingErrorLimitMm": pairing_error_mm,
        "interfaceNodeIdsSharedExactly": True,
        "scope": "Strictly positive sampled column construction; continuous CAD, material and physical mesh acceptance are separate gates.",
    }
