"""Restricted ASCII MSH2 I/O and an exactly matched finite interface graft."""
import math
from collections import Counter


def read(path):
    lines = path.read_text().splitlines()
    if lines[:3] != ['$MeshFormat', '2.2 0 8', '$EndMeshFormat']:
        raise ValueError('The transition requires an ASCII MSH2 parent mesh.')
    start = lines.index('$PhysicalNames')
    names = lines[start+2:start+2+int(lines[start+1])]
    start = lines.index('$Nodes')
    count = int(lines[start+1])
    if not 0 < count <= 3000000:
        raise ValueError('Parent node count is outside the finite transition budget.')
    nodes = {}
    for row in lines[start+2:start+2+count]:
        tag, *xyz = row.split()
        point = tuple(map(float, xyz))
        if len(point) != 3 or not all(math.isfinite(v) for v in point) or int(tag) in nodes:
            raise ValueError('Parent mesh has an invalid or repeated node.')
        nodes[int(tag)] = point
    start = lines.index('$Elements')
    elements = []
    for row in lines[start+2:start+2+int(lines[start+1])]:
        _, kind, count, *values = map(int, row.split())
        tags, ids = values[:count], values[count:]
        if kind not in (3, 5) or len(ids) != (4 if kind == 3 else 8) or not tags or any(n not in nodes for n in ids):
            raise ValueError('The transition parent must contain only tagged linear quads and hexahedra.')
        elements.append((kind, tags, ids))
    return names, nodes, elements


def write(path, names, nodes, elements):
    with path.open('x') as stream:
        stream.write('$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$PhysicalNames\n'+str(len(names))+'\n'+'\n'.join(names)+'\n$EndPhysicalNames\n$Nodes\n'+str(len(nodes))+'\n')
        for tag, point in nodes.items():
            stream.write(str(tag)+' '+' '.join(format(float(v), '.17g') for v in point)+'\n')
        stream.write('$EndNodes\n$Elements\n'+str(len(elements))+'\n')
        for tag, (kind, labels, ids) in enumerate(elements, 1):
            stream.write(' '.join(map(str, [tag, kind, len(labels), *labels, *ids]))+'\n')
        stream.write('$EndElements\n')


def parent_preservation(parent_file, candidate_file):
    """Verify inherited material coverage uses exactly unchanged parent cells."""
    _, old_nodes, old_elements = read(parent_file)
    _, new_nodes, new_elements = read(candidate_file)
    if any(new_nodes.get(tag) != point for tag, point in old_nodes.items()):
        raise ValueError('A parent mesh coordinate changed; material coverage cannot be inherited.')
    def volumes(elements):
        return Counter((kind, tuple(labels), tuple(ids)) for kind, labels, ids in elements if kind == 5)
    expected, actual = volumes(old_elements), volumes(new_elements)
    if any(actual[cell] < count for cell, count in expected.items()):
        raise ValueError('A parent volume cell changed; material coverage cannot be inherited.')
    return {'parentNodesAndCellsUnchanged': True, 'verifiedParentNodeCount': len(old_nodes),
            'verifiedParentCellCount': sum(expected.values()), 'newCellCount': sum(actual.values())-sum(expected.values())}


def merge_parent_nodes(parent_nodes, candidate_nodes, *, maximum_distance):
    """Match unique parent nodes by distance without coordinate-rounding aliases.

    Coordinates and the bound use the same units. New candidate nodes are not
    merged with one another: their explicit topology remains the caller's.
    """
    from itertools import product
    if not math.isfinite(maximum_distance) or maximum_distance <= 0 or not parent_nodes:
        raise ValueError('A nonempty parent and positive finite node matching bound are required.')
    buckets = {}
    def bucket(point):
        if len(point) != 3 or not all(math.isfinite(v) for v in point):
            raise ValueError('Node matching requires finite three-dimensional coordinates.')
        return tuple(math.floor(v/maximum_distance) for v in point)
    for tag, point in parent_nodes.items():
        buckets.setdefault(bucket(point), []).append(tag)
    joined, mapping, maximum_error = dict(parent_nodes), {}, 0.
    next_tag = max(parent_nodes)+1
    offsets = tuple(product((-1, 0, 1), repeat=3))
    for tag, point in candidate_nodes.items():
        centre = bucket(point)
        matches = []
        for offset in offsets:
            for parent_tag in buckets.get(tuple(a+b for a, b in zip(centre, offset)), ()):
                distance = math.dist(parent_nodes[parent_tag], point)
                if distance <= maximum_distance:
                    matches.append((parent_tag, distance))
        if len(matches) > 1:
            raise ValueError(f'Candidate node {tag} has ambiguous distinct parent node identities.')
        if matches:
            mapping[tag], distance = matches[0]
            maximum_error = max(maximum_error, distance)
        else:
            mapping[tag] = next_tag
            joined[next_tag] = tuple(point)
            next_tag += 1
    return joined, mapping, maximum_error
