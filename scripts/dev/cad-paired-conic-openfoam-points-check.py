"""Verify each original Gmsh tetrahedron and both sides of the OpenFOAM interface."""
from collections import Counter, defaultdict
from itertools import combinations
import json
from pathlib import Path
import re
import sys


def gmsh_section(text, name):
    header, body = text.split(f"${name}\n", 1)[1].split(f"\n$End{name}", 1)[0].split("\n", 1)
    rows = body.splitlines()
    assert len(rows) == int(header)
    return rows


def read_gmsh(mesh):
    text = mesh.read_text()
    assert "$MeshFormat\n2.2 0 8\n" in text
    names = {}
    for row in gmsh_section(text, "PhysicalNames"):
        dimension, tag, name = row.split(maxsplit=2)
        if dimension == "3":
            names[int(tag)] = json.loads(name)
    points = {}
    for row in gmsh_section(text, "Nodes"):
        number, *xyz = row.split()
        points[int(number)] = tuple(map(float, xyz))
    cells = {name: Counter() for name in names.values()}
    facets = defaultdict(list)
    for row in gmsh_section(text, "Elements"):
        _, kind, tag_count, physical, *rest = map(int, row.split())
        if kind != 4:
            assert kind == 2
            continue
        tetrahedron = tuple(sorted(rest[tag_count-1:]))
        assert len(tetrahedron) == len(set(tetrahedron)) == 4
        material = names[physical]
        cells[material][tetrahedron] += 1
        for face in combinations(tetrahedron, 3):
            facets[face].append(material)
    assert all(len(owners) <= 2 for owners in facets.values())
    interfaces = defaultdict(set)
    for face, owners in facets.items():
        if len(set(owners)) == 2:
            interfaces[tuple(sorted(owners))].add(face)
    return points, cells, interfaces


def foam_list(mesh, name):
    text = re.sub(r"/\*.*?\*/|//[^\n]*", "", (mesh/name).read_text(), flags=re.S)
    header, payload = text.split("}", 1)
    assert re.search(r"\bformat\s+ascii\s*;", header)
    match = re.fullmatch(r"\s*(\d+)\s*\(([\s\S]*)\)\s*", payload)
    assert match is not None
    return int(match[1]), match[2]


def foam_labels(mesh, name):
    count, body = foam_list(mesh, name)
    labels = list(map(int, body.split()))
    assert len(labels) == count
    return labels


def foam_points(mesh):
    count, body = foam_list(mesh, "points")
    points = [tuple(map(float, xyz.split())) for xyz in re.findall(r"\(([^()]+)\)", body)]
    assert len(points) == count and all(len(xyz) == 3 for xyz in points)
    return points


def foam_triangles(mesh):
    count, body = foam_list(mesh, "faces")
    faces = [tuple(map(int, labels.split())) for labels in re.findall(r"3\(([^()]+)\)", body)]
    assert len(faces) == count and all(len(set(face)) == 3 for face in faces)
    return faces


def patch_faces(mesh, name):
    _, body = foam_list(mesh, "boundary")
    patch = re.search(rf"\b{re.escape(name)}\s*\{{([^}}]+)\}}", body)
    assert patch is not None
    start = int(re.search(r"\bstartFace\s+(\d+);", patch[1])[1])
    count = int(re.search(r"\bnFaces\s+(\d+);", patch[1])[1])
    return range(start, start+count)


def tetrahedra(mesh, faces):
    cell_nodes = defaultdict(set)
    owners, neighbours = foam_labels(mesh, "owner"), foam_labels(mesh, "neighbour")
    for owner, face in zip(owners, faces, strict=True):
        cell_nodes[owner].update(face)
    for neighbour, face in zip(neighbours, faces[:len(neighbours)], strict=True):
        cell_nodes[neighbour].update(face)
    assert all(len(nodes) == 4 for nodes in cell_nodes.values())
    return Counter(tuple(sorted(points)) for points in cell_nodes.values())


def opposite(left, right):
    reversed_right = right[::-1]
    return any(left == reversed_right[i:] + reversed_right[:i] for i in range(3))


def verify(msh, case):
    points, cells, interfaces = read_gmsh(msh)
    coordinates = {xyz: i for i, xyz in points.items()}
    assert len(coordinates) == len(points)
    case_meshes = case/"constant"
    parent_points = foam_points(case_meshes/"polyMesh")
    originals = [coordinates[xyz] for xyz in parent_points]
    assert set(originals) == set(points) and len(originals) == len(points)
    actual = {}
    for name, source in cells.items():
        mesh = case_meshes/name/"polyMesh"
        poly_points = foam_labels(mesh, "pointRegionAddressing")
        assert len(set(poly_points)) == len(poly_points)
        assert [parent_points[i] for i in poly_points] == foam_points(mesh)
        faces = [tuple(originals[poly_points[i]] for i in triangle) for triangle in foam_triangles(mesh)]
        assert tetrahedra(mesh, faces) == source
        actual[name] = (mesh, faces)
    matched = []
    for (left, right), expected in interfaces.items():
        sides = []
        for name, mate in ((left, right), (right, left)):
            mesh, faces = actual[name]
            addressing = foam_labels(mesh, "faceRegionAddressing")
            patch = {addressing[i]: faces[i] for i in patch_faces(mesh, f"{name}_to_{mate}")}
            assert {tuple(sorted(face)) for face in patch.values()} == expected and len(patch) == len(expected)
            sides.append(patch)
        assert sides[0].keys() == {-i for i in sides[1]}
        assert all(opposite(face, sides[1][-i]) for i, face in sides[0].items())
        matched.append({"regions": [left, right], "triangles": len(expected),
                        "distinctNodes": len({node for face in expected for node in face}),
                        "maxCoordinateDriftM": 0.0, "oppositeFaceOrientation": True})
    return {"gmshVerticesExactlyRetained": len(points),
            "gmshTetrahedraExactlyRetainedByRegion": {name: sum(source.values()) for name, source in cells.items()},
            "interfaces": matched}


if __name__ == "__main__":
    print(json.dumps(verify(*map(Path, sys.argv[1:3])), indent=2))
