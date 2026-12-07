/** Standard-library proof of the exact native rectilinear lattice and its assigned patches. */
export const residentGrid = String.raw`
from array import array
from bisect import bisect_left
from contextlib import ExitStack, closing
from math import isfinite, hypot, prod

AXES = range(3)
NUMERIC = re.compile(r'[^()\s]+|[()]')
IDENTIFIER = r'[A-Za-z_][A-Za-z0-9_]{0,79}'

def require(condition, detail):
    if not condition:
        raise ValueError(detail)

def mesh_tokens(path):
    # OpenFOAM writes compact lists for short meshes and one row per element for long ones.
    with path.open('r', encoding='ascii') as stream:
        header = ''
        while not re.search(r'^}\s*$', header, re.M):
            row = stream.readline(8192)
            require(row and len(header) + len(row) <= 8192, 'Invalid mesh header')
            header += row
        match = re.search(r'^FoamFile\s*\{([^}]*)\}', header, re.M)
        require(match and re.search(r'\bformat\s+ascii\s*;', match[1]) and
                re.search(r'\bobject\s+' + path.name + r'\s*;', match[1]), 'Unexpected mesh object header')
        for row in iter(lambda: stream.readline(65536), ''):
            require(len(row) < 65536, 'Overlong mesh list line')
            yield from NUMERIC.findall(row.split('//', 1)[0])

def list_count(tokens, limit):
    count = int(next(tokens))
    require(0 <= count <= limit and next(tokens) == '(', 'Invalid mesh list count')
    return count

def end_list(tokens):
    require(next(tokens) == ')' and next(tokens, None) is None, 'Invalid end of mesh list')

def boundary_patches(path, expected):
    require(path.stat().st_size <= 4 * 1024 ** 2, 'Boundary file exceeds its evidence limit')
    plain = re.sub(r'/\*.*?\*/|//[^\n]*', '', path.read_text(encoding='ascii'), flags=re.S)
    doc = re.fullmatch(r'\s*FoamFile\s*\{([^}]*)\}\s*(\d+)\s*\((.*)\)\s*', plain, re.S)
    require(doc and re.search(r'\bclass\s+polyBoundaryMesh\s*;', doc[1]) and
            re.search(r'\bformat\s+ascii\s*;', doc[1]) and re.search(r'\bobject\s+boundary\s*;', doc[1]),
            'Invalid native boundary file')
    matches = list(re.finditer(r'(' + IDENTIFIER + r')\s*\{([^{}]*)\}', doc[3]))
    require(len(matches) == int(doc[2]) == len(expected) and {match[1] for match in matches} == set(expected) and
            not re.sub(r'(' + IDENTIFIER + r')\s*\{([^{}]*)\}', '', doc[3]).strip(), 'Boundary names differ from the approved grid')
    patches = []
    for match in matches:
        name = match[1]
        def field(key):
            values = re.findall(r'(?:^|\s)' + key + r'\s+"?([^;\s"]+)"?\s*;', match[2])
            require(len(values) <= 1, 'Repeated mesh patch property')
            return values[0] if values else None
        approved = expected[name]
        first, count = int(field('startFace')), int(field('nFaces'))
        require(first >= 0 and count > 0 and field('type') == approved['type'], 'Unexpected boundary patch range or role')
        pair = approved.get('mapsTo')
        require((field('sampleRegion'), field('samplePatch')) ==
                ((pair['region'], pair['patch']) if pair else (None, None)), 'Incorrect reciprocal interface mapping')
        patches.append({'name': name, 'first': first, 'faces': count, 'type': approved['type'], 'sum': 0.0, 'correction': 0.0})
    return sorted(patches, key=lambda patch: patch['first'])

def lattice(region):
    # Rectilinear recipe blocks share a consistent division count for every source interval.
    intervals = [{} for _ in AXES]
    for block in region['blocks']:
        for axis in AXES:
            lo, hi, divisions = block['min'][axis], block['max'][axis], block['divisions'][axis]
            require(isfinite(lo) and isfinite(hi) and lo < hi and type(divisions) is int and 1 <= divisions <= region['cells'],
                    'Invalid structured block')
            old = intervals[axis].setdefault((lo, hi), divisions)
            require(divisions == old, 'Inconsistent structured grid divisions')
    coords, origins, edge_ids, cell_intervals = [], [], [], []
    for axis in AXES:
        values, index, locations = [], {}, array('i')
        require(sum(intervals[axis].values()) <= region['cells'], 'Invalid axis subdivisions')
        for group, ((lo, hi), count) in enumerate(sorted(intervals[axis].items())):
            if not values:
                values.append(lo)
            if values[-1] < lo:
                values.append(lo)
                locations.append(-1)  # A gap is outside the approved solid/fluid region.
            require(values[-1] == lo, 'Overlapping coarse grid intervals')
            index[lo] = len(values) - 1
            values.extend(lo + (hi - lo) * i / count for i in range(1, count))
            values.append(hi)
            locations.extend([group] * count)
            index[hi] = len(values) - 1
        require(values and all(a < b for a, b in zip(values, values[1:])), 'Degenerate structured lattice')
        coords.append(values)
        origins.append(index)
        edge_ids.append({edge: i for i, edge in enumerate(sorted(intervals[axis]))})
        cell_intervals.append(locations)
    blocks = {}
    offset = 0
    for block in region['blocks']:
        keys = tuple(edge_ids[axis][(block['min'][axis], block['max'][axis])] for axis in AXES)
        require(keys not in blocks, 'Duplicate structured block')
        lo = tuple(origins[axis][block['min'][axis]] for axis in AXES)
        blocks[keys] = (lo, block['divisions'], offset)
        offset += prod(block['divisions'])
    require(offset == region['cells'], 'Structured block cells differ from the approved count')
    return coords, origins, edge_ids, cell_intervals, blocks

def point_grid(path, cells, coords, region):
    stored, observed = array('I'), array('d')
    bounds_min, bounds_max = [float('inf')] * 3, [-float('inf')] * 3
    scale = max(1e-6, *(abs(v) for v in region['min'] + region['max']))
    tolerance = 256 * 2.220446049250313e-16 * scale
    with closing(mesh_tokens(path)) as tokens:
        count = list_count(tokens, 8 * cells)
        require(count > 0, 'Empty regional point list')
        for _ in range(count):
            require(next(tokens) == '(', 'Invalid mesh point')
            for axis in AXES:
                value = float(next(tokens))
                options = coords[axis]
                require(isfinite(value), 'Nonfinite mesh point')
                at = bisect_left(options, value)
                nearest = min((i for i in (at - 1, at) if 0 <= i < len(options)), key=lambda i: abs(options[i] - value))
                require(abs(options[nearest] - value) <= tolerance, 'Mesh point is outside the approved lattice')
                stored.append(nearest)
                observed.append(value)
                bounds_min[axis] = min(bounds_min[axis], value)
                bounds_max[axis] = max(bounds_max[axis], value)
            require(next(tokens) == ')', 'Invalid mesh point dimensions')
        end_list(tokens)
    require(all(abs(x - y) <= tolerance for x, y in zip(bounds_min + bounds_max, region['min'] + region['max'])),
            'Regional mesh extents differ from the approved bounds')
    return stored, observed, count, bounds_min, bounds_max

def face_grid(tokens, points, point_count):
    require(next(tokens) == '4' and next(tokens) == '(', 'Expected a quadrilateral mesh face')
    labels, vertices = [], []
    for _ in range(4):
        label = int(next(tokens))
        require(0 <= label < point_count, 'Invalid mesh point label')
        labels.append(label)
        start = label * 3
        vertices.append(tuple(points[start:start + 3]))
    require(next(tokens) == ')', 'Incomplete mesh face')
    minimum = tuple(min(vertex[axis] for vertex in vertices) for axis in AXES)
    maximum = tuple(max(vertex[axis] for vertex in vertices) for axis in AXES)
    flat = [axis for axis in AXES if minimum[axis] == maximum[axis]]
    require(len(flat) == 1 and len(set(vertices)) == 4, 'Invalid rectilinear mesh face')
    axis = flat[0]
    u, v = (axis + 1) % 3, (axis + 2) % 3
    require(maximum[u] - minimum[u] == maximum[v] - minimum[v] == 1, 'Mesh face spans more than one approved cell')
    first, second, third = vertices[:3]
    require(sum(a != b for a, b in zip(first, second)) == sum(a != b for a, b in zip(second, third)) == 1,
            'Crossed rectangular mesh face')
    normal = (second[u] - first[u]) * (third[v] - second[v]) - (second[v] - first[v]) * (third[u] - second[u])
    return axis, u, v, normal, minimum, labels

def face_area(points, labels):
    # OpenFOAM's area vector for a four-vertex face is the vector sum of two triangles.
    origin, b, c, d = [[points[3 * label + axis] for axis in AXES] for label in labels]
    diagonal = [c[axis] - origin[axis] for axis in AXES]
    opposite = [d[axis] - b[axis] for axis in AXES]
    normal = [diagonal[(axis + 1) % 3] * opposite[(axis + 2) % 3] -
              diagonal[(axis + 2) % 3] * opposite[(axis + 1) % 3] for axis in AXES]
    return 0.5 * hypot(*normal)

def patch_tiles(region, origins, edge_ids):
    all_tiles = {}
    for patch in region['patches']:
        name = patch['name']
        tiles = {}
        for tile in patch['tiles']:
            axis = tile['axis']
            u, v = (axis + 1) % 3, (axis + 2) % 3
            lo, hi = tile['min'], tile['max']
            key = (axis, origins[axis][lo[axis]], edge_ids[u][(lo[u], hi[u])], edge_ids[v][(lo[v], hi[v])])
            require(key not in tiles and lo[axis] == hi[axis], 'Repeated or nonplanar approved boundary tile')
            tiles[key] = tile['divisions'][u] * tile['divisions'][v]
        all_tiles[name] = tiles
    return all_tiles

def verify_region(case, region):
    name, cells = region['name'], region['cells']
    mesh = case / 'constant' / name / 'polyMesh'
    coords, origins, edge_ids, intervals, blocks = lattice(region)
    points, observed, point_count, min_m, max_m = point_grid(mesh / 'points', cells, coords, region)
    expected_patches = {patch['name']: patch for patch in region['patches']}
    require(len(expected_patches) == len(region['patches']), 'Duplicate approved patch')
    patches = boundary_patches(mesh / 'boundary', expected_patches)
    tiles = patch_tiles(region, origins, edge_ids)
    interfaces = {patch['name']: {} for patch in patches if patch['type'] == 'mappedWall'}
    assignments, sides, used = array('q', [-1]) * cells, bytearray(cells), bytearray(cells)

    def assign(cell, axis, normal, minimum):
        require(0 <= cell < cells, 'Unexpected cell address')
        index = list(minimum)
        if normal > 0:
            index[axis] -= 1
        require(all(0 <= index[d] < len(intervals[d]) for d in AXES), 'Cell extends outside the approved lattice')
        block = blocks.get(tuple(intervals[d][index[d]] for d in AXES))
        require(block is not None, 'Cell lies outside every approved region block')
        lo, div, offset = block
        i, j, k = (index[d] - lo[d] for d in AXES)
        expected = offset + (i * div[1] + j) * div[2] + k
        side = 1 << (axis * 2 + int(normal > 0))
        if assignments[cell] == -1:
            require(not used[expected], 'Multiple cells occupy one approved grid location')
            used[expected] = 1
            assignments[cell] = expected
        require(assignments[cell] == expected and not sides[cell] & side, 'Cell does not form an approved six-sided box')
        sides[cell] |= side

    with ExitStack() as stack:
        faces, owners, neighbours = [stack.enter_context(closing(mesh_tokens(mesh / obj))) for obj in ('faces', 'owner', 'neighbour')]
        faces_count = list_count(faces, 6 * cells)
        require(list_count(owners, 6 * cells) == faces_count, 'Owner addresses do not cover every face')
        internal_count = list_count(neighbours, faces_count)
        addressing = stack.enter_context(closing(mesh_tokens(mesh / 'faceRegionAddressing'))) if interfaces else None
        if addressing is not None:
            require(list_count(addressing, faces_count) == faces_count, 'Invalid signed parent-face addressing count')
        start, patch_index = internal_count, 0
        for patch in patches:
            require(patch['first'] == start, 'Boundary faces have a gap or overlap')
            start += patch['faces']
        require(start == faces_count, 'Boundary ranges do not cover all external faces')
        for face in range(faces_count):
            axis, u, v, normal, minimum, labels = face_grid(faces, points, point_count)
            assign(int(next(owners)), axis, normal, minimum)
            label = int(next(addressing)) if addressing is not None else None
            require(label is None or label != 0, 'Invalid zero parent-face address')
            if face < internal_count:
                assign(int(next(neighbours)), axis, -normal, minimum)
                continue
            patch = patches[patch_index]
            scope = tiles[patch['name']]
            key = (axis, minimum[axis], intervals[u][minimum[u]], intervals[v][minimum[v]])
            require(scope.get(key, 0) > 0, 'Boundary face lies outside its approved patch tile')
            scope[key] -= 1
            area = face_area(observed, labels)
            # Compensated summation keeps a tight area check even on highly subdivided surfaces.
            update = area - patch['correction']
            total = patch['sum'] + update
            patch['correction'] = (total - patch['sum']) - update
            patch['sum'] = total
            if patch['name'] in interfaces:
                members = interfaces[patch['name']]
                require(label not in members and -label not in members, 'Duplicate signed face on a mapped boundary')
                members[label] = (axis, normal, minimum)
            if face + 1 == patch['first'] + patch['faces']:
                patch_index += 1
        for stream in (faces, owners, neighbours, addressing):
            if stream is not None:
                end_list(stream)
    require(sides.count(63) == cells, 'Some approved cells were absent or had an incomplete six-face boundary')
    require(all(left == 0 for scope in tiles.values() for left in scope.values()), 'Some approved boundary tiles are incomplete')
    for patch in patches:
        approved = expected_patches[patch['name']]
        expected_area = sum(prod(tile['max'][d] - tile['min'][d] for d in AXES if d != tile['axis']) for tile in approved['tiles'])
        require(expected_area > 0 and abs(patch['sum'] - expected_area) <= expected_area * 1e-9,
                'Measured patch area differs from the approved thermal geometry')
    return ({'name': name, 'kind': region['kind'], 'cells': cells, 'min': min_m, 'max': max_m, 'points': point_count, 'faces': faces_count},
            [{'region': name, 'name': patch['name'], 'type': patch['type'], 'faces': patch['faces'], 'areaM2': patch['sum']} for patch in patches],
            {key: (coords, members) for key, members in interfaces.items()})

def verify_box_grid(case, policy):
    regions, patches, interfaces = [], [], {}
    for expected in policy['regions']:
        region, boundary, mapped = verify_region(case, expected)
        regions.append(region)
        patches.extend(boundary)
        interfaces.update(((region['name'], name), evidence) for name, evidence in mapped.items())
    pairs = []
    for left, right in policy['interfaces']:
        left_coords, left_faces = interfaces.pop((left, left + '_to_' + right))
        right_coords, right_faces = interfaces.pop((right, right + '_to_' + left))
        require(len(left_faces) == len(right_faces) > 0, 'Conformal interface counts differ')
        for original, (axis, normal, minimum) in left_faces.items():
            counterpart = right_faces.get(-original)
            require(counterpart is not None and counterpart[:2] == (axis, -normal), 'Reciprocal parent face address or orientation differs')
            rmin = counterpart[2]
            for d in AXES:
                for step in range(1 if d == axis else 2):
                    a, b = left_coords[d][minimum[d] + step], right_coords[d][rmin[d] + step]
                    require(abs(a - b) <= 256 * 2.220446049250313e-16 * max(1e-6, abs(a), abs(b)),
                            'Mapped faces do not coincide on the physical interface')
        pairs.append({'regions': [left, right], 'faces': len(left_faces)})
    require(not interfaces, 'A mapped boundary was not approved as a reciprocal pair')
    return {'regions': regions, 'patches': patches, 'interfaces': pairs}
`;
