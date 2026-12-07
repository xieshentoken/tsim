"""Convert planar tetrahedra into four conforming median hexahedra each.

Shared edge/face centres are keyed globally. This partitions each existing
tetrahedron and boundary triangle without moving the CAD-derived mesh skin.
"""
from functools import lru_cache


def median_cells(source, destination):
    lines = source.read_text().splitlines()
    start = lines.index('$Nodes')
    count = int(lines[start+1])
    coordinates = {}
    for row in lines[start+2:start+2+count]:
        index, *xyz = row.split()
        coordinates[int(index)] = tuple(map(float, xyz))

    next_index = max(coordinates)+1

    @lru_cache(None)
    def center(vertices):
        nonlocal next_index
        index = next_index
        next_index += 1
        coordinates[index] = tuple(sum(v)/len(vertices) for v in zip(*(coordinates[i] for i in vertices)))
        return index

    def mid(*vertices):
        return center(tuple(sorted(vertices)))

    permutations = ((0, 1, 2, 3), (1, 0, 3, 2), (2, 3, 0, 1), (3, 2, 1, 0))
    elements = lines.index('$Elements')
    rows, tetrahedra, triangles = [], 0, 0
    for row in lines[elements+2:elements+2+int(lines[elements+1])]:
        _, kind, tag_count, *data = map(int, row.split())
        tags, nodes = data[:tag_count], data[tag_count:]
        if kind == 4:
            a, b, c, d = (coordinates[i] for i in nodes)
            v = [[point[i]-a[i] for i in range(3)] for point in (b, c, d)]
            determinant = (v[0][0]*(v[1][1]*v[2][2]-v[1][2]*v[2][1])
                           - v[0][1]*(v[1][0]*v[2][2]-v[1][2]*v[2][0])
                           + v[0][2]*(v[1][0]*v[2][1]-v[1][1]*v[2][0]))
            if determinant <= 0:
                raise ValueError('Median construction requires strictly positive source tetrahedra.')
            tetrahedra += 1
            for permutation in permutations:
                a, b, c, d = (nodes[i] for i in permutation)
                rows.append((5, tag_count, *tags, a, mid(a, b), mid(a, b, c), mid(a, c),
                             mid(a, d), mid(a, b, d), mid(a, b, c, d), mid(a, c, d)))
        elif kind == 2:
            triangles += 1
            for i in range(3):
                a, b, c = nodes[i], nodes[(i+1) % 3], nodes[(i+2) % 3]
                rows.append((3, tag_count, *tags, a, mid(a, b), mid(a, b, c), mid(a, c)))
        else:
            raise ValueError(f'Median construction requires only linear tetrahedra and boundary triangles, found {kind}.')
    with destination.open('x') as stream:
        print(*lines[:start+1], sep='\n', file=stream)
        print(len(coordinates), file=stream)
        for index, point in coordinates.items():
            print(index, *point, file=stream)
        print('$EndNodes\n$Elements', len(rows), sep='\n', file=stream)
        for i, row in enumerate(rows, 1):
            print(i, *row, file=stream)
        print('$EndElements', file=stream)
    return {'method': 'four median hexahedra per linear tetrahedron', 'sourceTetrahedra': tetrahedra,
            'hexahedra': tetrahedra*4, 'sourceBoundaryTriangles': triangles,
            'boundaryQuads': triangles*3, 'preservesPiecewisePlanarSkin': True}
