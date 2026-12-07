"""Finite same-material native-cell transition with an unchanged shared skin.

The host must have one rectangular shared face, a single-valued fitted side,
and a constant opposite fitted side. This constructs a candidate; source
ownership, finite skin error and native mesh acceptance remain separate gates.
"""
import collections
import math

import numpy as np


def _point(value, label):
    if not isinstance(value, (list, tuple)) or len(value) != 3 or any(
            isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in value):
        raise ValueError(f'{label} must contain three finite coordinates in mm.')
    return np.asarray(value, dtype=float)


def _area_vector(points):
    centre = points.mean(axis=0)
    return sum((np.cross(a-centre, b-centre)/2 for a, b in zip(points, np.roll(points, -1, axis=0))), np.zeros(3))


def _signed_area(polygon):
    return sum(a[0]*b[1]-b[0]*a[1] for a, b in zip(polygon, polygon[1:]+polygon[:1]))/2


def _intersection_polygon(subject, clip):
    polygon = [np.asarray(p) for p in subject]
    if _signed_area(clip) < 0:
        clip = list(reversed(clip))
    for a, b in zip(clip, clip[1:]+clip[:1]):
        previous, result = polygon, []
        if not previous:
            return []
        edge = b-a
        def side(p):
            return edge[0]*(p[1]-a[1])-edge[1]*(p[0]-a[0])
        for p, q in zip(previous, previous[1:]+previous[:1]):
            sp, sq = side(p), side(q)
            if sp >= 0:
                result.append(p)
            if (sp > 0) != (sq > 0) and sp != sq:
                result.append(p+(q-p)*(sp/(sp-sq)))
        polygon = result
    return polygon


def _intersection_area(subject, clip):
    polygon = _intersection_polygon(subject, clip)
    return abs(_signed_area(polygon)) if polygon else 0.


def build(native_cell, shared_face, shared_quads_mm, extrusion_axis, fit_axis, direction, layer_depths_mm, *, fit_both_sides=False):
    """Return world-mm nodes, zero-based hexes and exterior quads for one cell."""
    if (isinstance(extrusion_axis, bool) or isinstance(fit_axis, bool) or isinstance(direction, bool) or
            extrusion_axis not in (0, 1, 2) or fit_axis not in (0, 1, 2) or
            extrusion_axis == fit_axis or direction not in (-1, 1)):
        raise ValueError('Distinct extrusion/fit axes and direction -1 or 1 are required.')
    fixed_axis = next(i for i in range(3) if i not in (extrusion_axis, fit_axis))
    if not isinstance(fit_both_sides, bool):
        raise ValueError('fitBothSides must be an explicit boolean.')
    if not isinstance(native_cell, dict) or not isinstance(native_cell.get('faces'), list):
        raise ValueError('The actual native cell face inventory is required.')
    faces = native_cell['faces']
    if not 4 <= len(faces) <= 256:
        raise ValueError('Native host face count is outside the supported finite scope.')
    selected = [face for face in faces if face.get('face') == shared_face]
    if len(selected) != 1:
        raise ValueError('The native shared face must be uniquely identified.')
    face_points = []
    for face in faces:
        values = face.get('verticesMm')
        if not isinstance(values, list) or not 3 <= len(values) <= 4096:
            raise ValueError('Each native face needs its actual finite vertex polygon.')
        face_points.append(np.asarray([_point(p, 'Native vertex') for p in values]))
        _point(face.get('centreMm'), 'Native face centre')
        if not isinstance(face.get('outwardForCell'), bool):
            raise ValueError('Native face orientation is required.')
    all_points = np.concatenate(face_points)
    if len(all_points) > 2048:
        raise ValueError('The native cell exceeds the finite graph-proof vertex budget.')
    lower, upper = all_points.min(axis=0), all_points.max(axis=0)
    # Local coordinates avoid conditioning on a large source-world offset.
    origin = (lower+upper)/2
    points = [p-origin for p in face_points]
    shared_polygon = points[faces.index(selected[0])]
    plane = float(shared_polygon[0, extrusion_axis])
    if np.max(np.abs(shared_polygon[:, extrusion_axis]-plane)) > 1e-8:
        raise ValueError('A warped native shared face cannot use planar extrusion.')
    if not isinstance(layer_depths_mm, (list, tuple)) or any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in layer_depths_mm):
        raise ValueError('Layer depths must be an explicit numeric list, not booleans.')
    depths = np.asarray(layer_depths_mm, dtype=float)
    if (depths.ndim != 1 or not 2 <= len(depths) <= 1025 or not np.all(np.isfinite(depths)) or
            depths[0] != 0 or np.any(np.diff(depths) <= 0)):
        raise ValueError('Layer depths must start at zero and increase strictly.')
    native_depth = float(np.max(direction*(all_points[:, extrusion_axis]-origin[extrusion_axis]-plane)))
    if (native_depth <= 0 or np.min(direction*(all_points[:, extrusion_axis]-origin[extrusion_axis]-plane)) < -1e-8 or
            abs(depths[-1]-native_depth) > 1e-8):
        raise ValueError('Extrusion direction and final depth must close the actual native host.')
    fmin, fmax = float(shared_polygon[:, fit_axis].min()), float(shared_polygon[:, fit_axis].max())
    zmin, zmax = float(shared_polygon[:, fixed_axis].min()), float(shared_polygon[:, fixed_axis].max())
    if min(fmax-fmin, zmax-zmin) <= 1e-8:
        raise ValueError('The shared footprint must have positive finite area.')
    rectangle_area = (fmax-fmin)*(zmax-zmin)
    if abs(np.linalg.norm(_area_vector(shared_polygon))/rectangle_area-1) > 1e-8:
        raise ValueError('The native shared footprint must fill its axis-aligned rectangle.')
    if any(min(abs(p[fit_axis]-fmin), abs(p[fit_axis]-fmax), abs(p[fixed_axis]-zmin), abs(p[fixed_axis]-zmax)) > 1e-8 for p in shared_polygon):
        raise ValueError('A trimmed or holed shared footprint cannot use rectangular extrusion.')
    if (abs(lower[fixed_axis]-origin[fixed_axis]-zmin) > 1e-8 or
            abs(upper[fixed_axis]-origin[fixed_axis]-zmax) > 1e-8):
        raise ValueError('The host changes its fixed-axis range away from the shared face.')
    quads = []
    nodes, node_lookup = [], {}
    for quad in shared_quads_mm:
        if not isinstance(quad, (list, tuple)) or len(quad) != 4:
            raise ValueError('Every fixed shared element must be a four-node quad.')
        ids = []
        for point in quad:
            world = _point(point, 'Shared quad vertex')
            key = tuple(float(v) for v in world)
            if key not in node_lookup:
                node_lookup[key] = len(nodes)
                nodes.append(world-origin)
            ids.append(node_lookup[key])
        if len(set(ids)) != 4:
            raise ValueError('A fixed shared quad has repeated vertices.')
        quads.append(ids)
    if not quads or len(quads) > 200000:
        raise ValueError('The fixed shared mesh must have a bounded nonempty quad inventory.')
    skin = np.asarray(nodes)
    if np.max(np.abs(skin[:, extrusion_axis]-plane)) > 1e-8:
        raise ValueError('The parent shared mesh is not coplanar with the native shared face.')
    if (np.any(skin[:, fit_axis] < fmin-1e-8) or np.any(skin[:, fit_axis] > fmax+1e-8) or
            np.any(skin[:, fixed_axis] < zmin-1e-8) or np.any(skin[:, fixed_axis] > zmax+1e-8)):
        raise ValueError('A parent shared quad leaves the native shared footprint.')
    edges = collections.Counter()
    total_area = 0.
    graph = collections.defaultdict(set)
    edge_owners = collections.defaultdict(list)
    for qi, quad in enumerate(quads):
        xyz = skin[quad]
        area = _area_vector(xyz)[extrusion_axis]
        signs = [np.cross(b-a, c-b)[extrusion_axis] for a, b, c in zip(xyz, np.roll(xyz, -1, axis=0), np.roll(xyz, -2, axis=0))]
        if abs(area) <= 1e-16 or not (all(s > 0 for s in signs) or all(s < 0 for s in signs)):
            raise ValueError('Fixed shared quads must be strictly convex and nondegenerate.')
        total_area += abs(area)
        for a, b in zip(quad, quad[1:]+quad[:1]):
            edge = tuple(sorted((a, b)))
            edges[edge] += 1
            edge_owners[edge].append(qi)
    if abs(total_area/rectangle_area-1) > 1e-8 or any(count > 2 for count in edges.values()):
        raise ValueError('The fixed shared mesh does not cover the complete native footprint once.')
    for (a, b), count in edges.items():
        if count == 1 and not any(abs(skin[a, axis]-v) < 1e-8 and abs(skin[b, axis]-v) < 1e-8
                                  for axis, v in ((fit_axis, fmin), (fit_axis, fmax), (fixed_axis, zmin), (fixed_axis, zmax))):
            raise ValueError('The fixed shared mesh has a hole or an unmatched interior edge.')
        if count == 2:
            i, j = edge_owners[a, b]
            graph[i].add(j)
            graph[j].add(i)
    visited, pending = set(), [0]
    while pending:
        item = pending.pop()
        if item not in visited:
            visited.add(item)
            pending.extend(graph[item]-visited)
    if len(visited) != len(quads) or len(nodes)-len(edges)+len(quads) != 1:
        raise ValueError('The shared patch must be one simply connected complete disk.')
    # Build both finite native graph skins. Multiple sheets are rejected at every
    # queried slice; geometric source ownership is independently certified by the worker.
    triangles, graph_sides = [], {-1: [], 1: []}
    parallel_face_normalization_mm = 0.
    for face, xyz in zip(faces, points):
        centre = _point(face['centreMm'], 'Native face centre')-origin
        parallel_span = min(float(np.ptp(xyz[:, extrusion_axis])), float(np.ptp(xyz[:, fixed_axis])))
        if parallel_span <= 1e-8:
            # CFD text round-off can give an axis-parallel boundary a projected
            # area around 1e-13 mm². Record the bounded plane normalization;
            # do not misclassify it as a third fitted graph sheet.
            parallel_face_normalization_mm = max(parallel_face_normalization_mm, parallel_span)
            continue
        for a, b in zip(xyz, np.roll(xyz, -1, axis=0)):
            tri = np.asarray([centre, a, b])
            yz = tri[:, [extrusion_axis, fixed_axis]]
            matrix = np.column_stack([yz[1]-yz[0], yz[2]-yz[0]])
            if abs(np.linalg.det(matrix)) <= 1e-13:
                continue
            inverse = np.linalg.inv(matrix)
            coefficient = np.linalg.solve(np.column_stack([np.ones(3), yz]), tri[:, fit_axis])
            triangles.append((tri, inverse, coefficient))
            oriented = np.cross(a-centre, b-centre)[fit_axis]*(1 if face['outwardForCell'] else -1)
            side = 1 if oriented > 0 else -1
            graph_sides[side].append(tri)
    if not triangles:
        raise ValueError('The host has no finite fitted graph skins.')
    if len(triangles) > 512:
        raise ValueError('The native cell exceeds the finite graph-proof triangle budget.')
    projected_area = native_depth*(zmax-zmin)
    for side, graph in graph_sides.items():
        projection = [tri[:, [extrusion_axis, fixed_axis]] for tri in graph]
        if abs(sum(abs(_signed_area(list(tri))) for tri in projection)/projected_area-1) > 1e-8:
            raise ValueError('Both native graph skins must cover the entire extrusion rectangle once.')
        if side == 1 and not fit_both_sides and any(np.max(np.abs(tri[:, fit_axis]-fmax)) > 1e-7 for tri in graph):
            raise ValueError('The positive fitted boundary must be constant over the complete host.')
        for i, first in enumerate(projection):
            for second in projection[i+1:]:
                if (np.any(first.max(axis=0) < second.min(axis=0)) or
                        np.any(second.max(axis=0) < first.min(axis=0))):
                    continue
                if _intersection_area(list(first), list(second)) > max(1e-14, projected_area*1e-10):
                    raise ValueError('Native graph skins have overlapping projected sheets; extrusion is not certified.')
    minimum_graph_width = math.inf
    for negative in graph_sides[-1]:
        negative_yz = negative[:, [extrusion_axis, fixed_axis]]
        negative_coeff = np.linalg.solve(np.column_stack([np.ones(3), negative_yz]), negative[:, fit_axis])
        for positive in graph_sides[1]:
            positive_yz = positive[:, [extrusion_axis, fixed_axis]]
            if (np.any(negative_yz.max(axis=0) < positive_yz.min(axis=0)) or
                    np.any(positive_yz.max(axis=0) < negative_yz.min(axis=0))):
                continue
            polygon = _intersection_polygon(list(negative_yz), list(positive_yz))
            if not polygon:
                continue
            positive_coeff = np.linalg.solve(np.column_stack([np.ones(3), positive_yz]), positive[:, fit_axis])
            difference = positive_coeff-negative_coeff
            minimum_graph_width = min(minimum_graph_width, min(difference[0]+p@difference[1:] for p in polygon))
    if not math.isfinite(minimum_graph_width) or minimum_graph_width <= 1e-8:
        raise ValueError('The complete fitted native graph width collapses; choose a different valid fit axis or a different transition method.')
    def section(y, z):
        yz = np.column_stack([np.broadcast_to(y, np.shape(z)), z])
        hits = [[] for _ in z]
        for tri, inverse, coefficient in triangles:
            uv = (yz-tri[0, [extrusion_axis, fixed_axis]])@inverse.T
            inside = (uv[:, 0] >= -1e-8) & (uv[:, 1] >= -1e-8) & (uv.sum(axis=1) <= 1+1e-8)
            xs = coefficient[0]+yz@coefficient[1:]
            for i in np.flatnonzero(inside):
                if not any(abs(float(xs[i])-v) < 1e-7 for v in hits[i]):
                    hits[i].append(float(xs[i]))
        if any(len(values) != 2 for values in hits):
            index = next(i for i, values in enumerate(hits) if len(values) != 2)
            raise ValueError(f'The host is not a single-interval graph at slice {yz[index].tolist()} '
                             f'around source origin {origin.tolist()}: fitted hits {hits[index]}; no layer was substituted.')
        left = np.asarray([min(v) for v in hits])
        right = np.asarray([max(v) for v in hits])
        if (not fit_both_sides and np.max(np.abs(right-fmax)) > 1e-7) or np.any(right-left <= 1e-8):
            raise ValueError('The opposite fitted boundary is not constant or a section collapses.')
        return left, right
    ratio = (skin[:, fit_axis]-fmin)/(fmax-fmin)
    result_nodes = []
    for layer, depth in enumerate(depths):
        y = plane+direction*float(depth)
        left, right = section(y, skin[:, fixed_axis])
        generated = skin.copy()
        if layer:
            generated[:, fit_axis] = left+(right-left)*ratio
            generated[:, extrusion_axis] = y
        result_nodes.extend((generated+origin).tolist())
    if len(result_nodes) > 3000000:
        raise ValueError('The requested transition exceeds the bounded local node budget.')
    size = len(skin)
    hexes = []
    for layer in range(len(depths)-1):
        for quad in quads:
            orientation = _area_vector(skin[quad])[extrusion_axis]
            q = quad if orientation*direction > 0 else list(reversed(quad))
            hexes.append([layer*size+i for i in q]+[(layer+1)*size+i for i in q])
    exterior = {}
    offsets = ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7))
    for cell in hexes:
        for offsets_face in offsets:
            face = [cell[i] for i in offsets_face]
            key = tuple(sorted(face))
            if key in exterior:
                del exterior[key]
            else:
                exterior[key] = face
    return {'nodesMm': result_nodes, 'hexahedra': hexes, 'boundaryQuads': list(exterior.values()),
            'sharedNodeCount': size, 'sharedQuads': quads, 'hostBoundsMm': [*lower, *upper],
            'sharedAreaMm2': rectangle_area, 'depthMm': native_depth,
            'completeNativeGraphProjection': {'negativeTriangles': len(graph_sides[-1]),
                'positiveTriangles': len(graph_sides[1]), 'projectedAreaMm2': projected_area,
                'overlappingSheets': False, 'minimumFullGraphWidthMm': minimum_graph_width,
                'fitBothSides': fit_both_sides, 'axisParallelFaceNormalizationMm': parallel_face_normalization_mm},
            'scope': 'Same-material finite native-cell transition; source ownership, outer-skin error and surrounding graft remain separate gates.'}
