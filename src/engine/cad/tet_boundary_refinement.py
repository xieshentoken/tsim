"""Subdivide tetrahedra with too few interior faces for OpenFOAM's determinant check."""

from array import array
from functools import lru_cache
import math

from worker_progress import progress


def boundary_triangles(mesh, surfaces):
    triangles = {}
    for surface in surfaces:
        types, _, nodes = mesh.getElements(2, surface)
        if list(types) != [2] or not len(nodes[0]) or len(nodes[0]) % 3:
            raise ValueError(f"Strict mesh: surface {surface} has no valid linear triangle mesh.")
        for i in range(0, len(nodes[0]), 3):
            face = tuple(sorted(nodes[0][i:i + 3]))
            if face in triangles:
                raise ValueError(f"Strict mesh: repeated boundary triangle on surface {surface}.")
            triangles[face] = False
    return triangles


def enforce_cell_limit(cells, max_cells):
    if cells > max_cells:
        progress("strict-mesh-cell-limit", minimumCells=cells, maxCells=max_cells)
        raise ValueError(f"Strict tetrahedral mesh needs at least {cells} cells, above maxCells ({max_cells}).")


def plan_subdivision(mesh, region_of, surfaces_by_volume, max_cells):
    # Count against maxCells before changing mesh topology. Store only selected
    # IDs and their corner IDs, rather than all faces of all volume elements.
    selected = {}
    cells = dict.fromkeys(region_of.values(), 0)
    total = subdivided = 0
    for volume, region in region_of.items():
        triangles = boundary_triangles(mesh, surfaces_by_volume[volume])
        types, elements, nodes = mesh.getElements(3, volume)
        if list(types) != [4] or not len(elements[0]) or len(nodes[0]) != 4 * len(elements[0]):
            raise ValueError(f"Strict mesh: volume {volume} in region {region!r} has no valid linear tetrahedral mesh.")
        parents, corners, boundary_masks = array("Q"), array("Q"), array("B")
        count = len(elements[0])
        total += count
        enforce_cell_limit(total, max_cells)
        for i, tag in enumerate(elements[0]):
            tet = tuple(int(v) for v in nodes[0][4*i:4*i + 4])
            boundary_mask = 0
            for opposite in range(4):
                face = tuple(sorted(tet[:opposite] + tet[opposite + 1:]))
                if face in triangles:
                    if triangles[face]:
                        raise ValueError(f"Strict mesh: a boundary triangle of volume {volume} has more than one cell.")
                    triangles[face] = True
                    boundary_mask |= 1 << opposite
            if boundary_mask.bit_count() >= 2:
                parents.append(tag)
                corners.extend(tet)
                boundary_masks.append(boundary_mask)
                total += 3
                enforce_cell_limit(total, max_cells)
        if not all(triangles.values()):
            raise ValueError(f"Strict mesh: a boundary triangle of volume {volume} has no cell.")
        if parents:
            selected[volume] = (parents, corners, boundary_masks)
            subdivided += len(parents)
        cells[region] += count + 3 * len(parents)
    return selected, cells, subdivided


def determinant(points):
    a, b, c = ([p[i] - points[0][i] for i in range(3)] for p in points[1:])
    return (a[0] * (b[1] * c[2] - b[2] * c[1]) +
            a[1] * (b[2] * c[0] - b[0] * c[2]) +
            a[2] * (b[0] * c[1] - b[1] * c[0]))


def base_split_weights(mesh, volume, parents, corners, boundary_masks, position):
    """Increase only the face distances that would fail against an unsplit neighbouring tetrahedron."""
    wanted = {}
    for i, parent in enumerate(parents):
        tet = tuple(corners[4*i:4*i + 4])
        parent_size = determinant(tuple(position(tag) for tag in tet))
        for opposite in range(4):
            if not boundary_masks[i] & (1 << opposite):
                face = tuple(sorted(tet[:opposite] + tet[opposite + 1:]))
                wanted[face] = (i, opposite, parent_size)
    if not wanted:
        return {}
    _, elements, nodes = mesh.getElements(3, volume)
    selected = set(parents)
    adjusted = {}
    for i, tag in enumerate(elements[0]):
        if tag in selected:
            continue
        tet = tuple(int(n) for n in nodes[0][4*i:4*i + 4])
        for opposite in range(4):
            adjacent = wanted.get(tuple(sorted(tet[:opposite] + tet[opposite + 1:])))
            if adjacent is not None:
                index, side, parent_size = adjacent
                other_size = determinant(tuple(position(n) for n in tet))
                # With a common triangle, normal distances are proportional
                # to the two tetrahedron volumes. Each centroid child has 1/4.
                if parent_size <= 0:
                    raise ValueError("Strict mesh: nonpositive tetrahedron volume at a shared base face.")
                if parent_size < 4 * other_size / 19:  # centroid would give weight below 0.05
                    weights = adjusted.setdefault(index, [0.25] * 4)
                    # Aim just inside the 0.05 limit to accommodate coordinate rounding.
                    weights[side] = 0.051 / (1 - 0.051) * other_size / parent_size
    for index, weights in adjusted.items():
        mask = boundary_masks[index]
        free = [j for j in range(4) if mask & (1 << j)]
        remaining = 1.0 - sum(w for j, w in enumerate(weights) if j not in free)
        if remaining <= 0:
            raise ValueError("Strict mesh: neighbouring base tetrahedra need a more gradual size transition.")
        for j in free:
            weights[j] = remaining / len(free)
    return adjusted


def split_volume(mesh, volume, parents, corners, boundary_masks, first_node, balance_base_faces):
    @lru_cache(maxsize=65536)
    def position(tag):
        coordinates, _, _, _ = mesh.getNode(tag)
        return tuple(float(x) for x in coordinates)

    adjusted = base_split_weights(mesh, volume, parents, corners, boundary_masks, position) if balance_base_faces else {}
    node_tags = array("Q")
    coordinates = array("d")
    connectivity = array("Q")
    for i, parent in enumerate(parents):
        tet = tuple(corners[4*i:4*i + 4])
        points = tuple(position(tag) for tag in tet)
        original = determinant(points)
        if not math.isfinite(original) or original <= 0:
            raise ValueError(f"Strict mesh: tetrahedron {parent} in volume {volume} has a nonpositive or nonfinite Jacobian.")
        origin = points[0]
        # The weight of the opposite vertex sets the distance of the split point
        # to a parent face. On a cover-plate base give shared faces more room:
        # a centroid split quarters that distance next to an unsplit neighbour.
        # All external/interface triangles keep their original nodes.
        weights = adjusted.get(i, (0.25,) * 4)
        centre = tuple(origin[d] + math.fsum(weights[j] * (points[j][d] - origin[d]) for j in range(1, 4))
                       for d in range(3))
        centre_tag = first_node + i
        children = []
        for opposite in range(4):
            child = determinant(points[:opposite] + (centre,) + points[opposite + 1:])
            if not math.isfinite(child) or child <= 0:
                raise ValueError(f"Strict mesh: subdivision of tetrahedron {parent} in volume {volume} has an invalid Jacobian.")
            children.append(child)
            # Replacing the opposite vertex retains this face and its ordering.
            connectivity.extend(tet[:opposite] + (centre_tag,) + tet[opposite + 1:])
        if not math.isclose(math.fsum(children), original, rel_tol=1e-8):
            raise ValueError(f"Strict mesh: subdivision did not conserve the volume of tetrahedron {parent}.")
        node_tags.append(centre_tag)
        coordinates.extend(centre)
    mesh.addNodes(3, volume, node_tags, coordinates)
    mesh.removeElements(3, volume, parents)
    mesh.addElementsByType(volume, 4, [], connectivity)


def refine_boundary_tets(model, region_of, surfaces_by_volume, max_cells, *, balance_base_faces=False):
    # v2512's cell determinant uses internal and coupled faces. Exterior
    # patches and region mappedWall patches do not provide these directions.
    # A tetrahedron with two such boundary faces has at most two directions.
    # An interior point splits it into four children with all parent faces
    # unsplit, so neighbouring cells and different material meshes stay conformal.
    mesh = model.mesh
    progress("mesh-refine-boundary", volumes=len(region_of), maxCells=max_cells)
    selected, cells, subdivided = plan_subdivision(mesh, region_of, surfaces_by_volume, max_cells)
    next_node = mesh.getMaxNodeTag() + 1
    for volume, (parents, corners, masks) in selected.items():
        split_volume(mesh, volume, parents, corners, masks, next_node, balance_base_faces)
        next_node += len(parents)
    if selected:
        # Classify the added interior nodes on their volume and preserve boundary
        # node classification based on the unchanged surface/curve elements.
        mesh.reclassifyNodes()
    return cells, subdivided
