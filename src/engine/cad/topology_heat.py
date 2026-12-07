"""Resolve a uniform heat boundary on the actual STEP bottom face, including holes."""
import math

import gmsh


def _loop(curves, spacing):
    pieces = []
    for curve in curves:
        lo, hi = gmsh.model.getParametrizationBounds(1, abs(curve))
        count = max(8, min(2000, math.ceil(gmsh.model.occ.getMass(1, abs(curve)) / spacing)))
        values = gmsh.model.getValue(1, abs(curve), [lo[0] + (hi[0] - lo[0]) * k / count for k in range(count + 1)])
        pieces.append([(values[3*k], values[3*k+1]) for k in range(count+1)])
    points = pieces.pop(0)
    while pieces:
        index = min(range(len(pieces)), key=lambda k: min(math.dist(points[-1], pieces[k][0]), math.dist(points[-1], pieces[k][-1])))
        piece = pieces.pop(index)
        if math.dist(points[-1], piece[-1]) < math.dist(points[-1], piece[0]):
            piece.reverse()
        if math.dist(points[-1], piece[0]) > 1e-5:
            raise ValueError("The heated STEP bottom wire is not closed.")
        points.extend(piece[1:])
    if math.dist(points[0], points[-1]) > 1e-5:
        raise ValueError("The heated STEP bottom wire is not closed.")
    return [[x, y] for x, y in points[:-1]]


def _area(points):
    return abs(sum(a[0]*b[1]-a[1]*b[0] for a, b in zip(points, points[1:]+points[:1])) / 2)


def resolve_heat(job, geometry, spacing=0.02):
    result = []
    for heat in job.get("heat", []):
        if heat["kind"] != "bodyBottom":
            result.append(heat)
            continue
        faces = []
        for volume in geometry["below"] + geometry["straddle"]:
            if geometry["volumes"][volume] != heat["region"]:
                continue
            for _, face in gmsh.model.getBoundary([(3, volume)], oriented=False):
                bounds = gmsh.model.getBoundingBox(2, face)
                if gmsh.model.getType(2, face) != "Plane" or abs(bounds[2]-geometry["lo"][2]) > geometry["tol"] or abs(bounds[5]-geometry["lo"][2]) > geometry["tol"]:
                    continue
                _, curves = gmsh.model.occ.getCurveLoops(face)
                loops = sorted((_loop(list(wire), spacing) for wire in curves), key=_area, reverse=True)
                if not loops:
                    raise ValueError("No closed boundary on the selected STEP bottom face.")
                actual_area = gmsh.model.occ.getMass(2, face)
                polygon_area = _area(loops[0]) - sum(_area(hole) for hole in loops[1:])
                if abs(polygon_area-actual_area) > max(1e-4, actual_area*1e-4):
                    raise ValueError("The sampled heated bottom polygon does not match the native STEP area.")
                faces.append(({"kind": "polygon", "points": loops[0], "holes": loops[1:], "sourceAreaMm2": actual_area}, actual_area))
        area = sum(value for _, value in faces)
        if not area:
            raise ValueError("The requested heated solid region has no bottom face.")
        power = heat.get("powerW", heat.get("wPerM2", 0)*area*1e-6)
        if not math.isfinite(power) or power <= 0:
            raise ValueError("Bottom heat power must be finite and positive.")
        for shape, face_area in faces:
            result.append({**shape, "powerW": power*face_area/area})
    return result
