"""Cover-base boundary splits retain face connectivity, volume and a usable internal-face weight."""
from pathlib import Path
import math
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/cad"))
from tet_boundary_refinement import determinant, split_volume


class Mesh:
    def __init__(self):
        self.nodes = {1: (0., 0., 0.), 2: (1., 0., 0.), 3: (0., 1., 0.), 4: (0., 0., 1.)}

        self.nodes[6] = (0., 0., -5.5)

    def getElements(self, dimension, volume):
        return [4], [[42, 43]], [[1, 2, 3, 4, 1, 3, 2, 6]]

    def getNode(self, tag):
        return self.nodes[tag], [], 3, 1

    def addNodes(self, dimension, volume, tags, coordinates):
        assert dimension == 3 and volume == 1 and list(tags) == [5]
        self.nodes[5] = tuple(coordinates)

    def removeElements(self, dimension, volume, parents):
        assert (dimension, volume, tuple(parents)) == (3, 1, (42,))

    def addElementsByType(self, volume, shape, tags, connectivity):
        assert (volume, shape, tags) == (1, 4, [])
        self.children = [list(connectivity[i:i+4]) for i in range(0, len(connectivity), 4)]


for cover_base in (False, True):
    mesh = Mesh()
    corners = (1, 2, 3, 4)
    split_volume(mesh, 1, [42], corners, [0b0011], 5, cover_base)
    volumes = []
    for i, child in enumerate(mesh.children):
        assert [n for n in child if n != 5] == list(corners[:i] + corners[i+1:])
        volumes.append(determinant([mesh.nodes[n] for n in child]))
    assert min(volumes) > 0 and math.isclose(sum(volumes), 1.)
    # For tetrahedra a centroid's normal distance is proportional to the
    # opposite vertex altitude. The adjacent unsplit tet is 5.5 times taller.
    z = mesh.nodes[5][2]
    weight = z / (5.5 + z)
    if cover_base:
        assert math.isclose(weight, 0.051)
    else:
        assert math.isclose(z, 0.25)
    assert (weight >= .05) == cover_base

print("PASS strict base split retains all shared triangles and volume and improves interpolation weight")
