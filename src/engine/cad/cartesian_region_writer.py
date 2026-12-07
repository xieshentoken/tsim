"""Write a conforming, labelled Cartesian candidate to native OpenFOAM.

Input axes are millimetres and labels are 0=fluid, index+1=job.bodies.
No material labels are repaired here. Local vertex stars are separated only
when their incident cells are not connected through faces at that vertex.
The output is a candidate, never geometry or solver acceptance evidence.
"""
import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

if os.environ.get('THERMAL_NUMERIC_PYTHON_DIR'):
    sys.path.insert(0, os.environ['THERMAL_NUMERIC_PYTHON_DIR'])
import numpy as np


OFFSETS = np.array([(x, y, z) for x in range(2) for y in range(2) for z in range(2)], dtype=np.int32)
# Counter-clockwise when viewed from outside the owner cell.
QUADS = ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3))
SIDES = ('xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax')


def star_components():
    table = np.zeros((256, 8), dtype=np.uint8)
    counts = np.zeros(256, dtype=np.uint8)
    for mask in range(1, 256):
        unseen = {i for i in range(8) if mask & (1 << i)}
        while unseen:
            stack = [min(unseen)]
            unseen.remove(stack[0])
            while stack:
                here = stack.pop()
                table[mask, here] = counts[mask]
                for other in (here ^ 1, here ^ 2, here ^ 4):
                    if other in unseen:
                        unseen.remove(other)
                        stack.append(other)
            counts[mask] += 1
    return table, counts


def header(name, cls):
    return 'FoamFile\n{\nversion 2.0;\nformat ascii;\nclass ' + cls + ';\nobject ' + name + ';\n}\n'


def begin_list(path, cls, count):
    stream = path.open('w')
    stream.write(header(path.name, cls) + str(count) + '\n(\n')
    return stream


def end_list(stream):
    stream.write(')\n')
    stream.close()


def write_dictionary(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(header(path.name, 'dictionary') + text + '\n')


def split_axes(axis, factor):
    return np.r_[np.concatenate([axis[:-1] + (axis[1:] - axis[:-1]) * i / factor for i in range(factor)]).reshape(factor, -1).T.ravel(), axis[-1]]


def boundary_text(region, patches, starts):
    text = header('boundary', 'polyBoundaryMesh') + str(len(patches)) + '\n(\n'
    for patch, first, count in zip(patches, starts[:-1], np.diff(starts)):
        name, other = patch
        text += name + '\n{\n'
        if other:
            text += f'type mappedWall;\nsampleMode nearestPatchFace;\nsampleRegion {other};\nsamplePatch {other}_to_{region};\noffsetMode uniform;\noffset (0 0 0);\n'
        else:
            text += 'type patch;\n'
        text += f'nFaces {count};\nstartFace {first};\n}}\n'
    return text + ')\n'


def export_region(folder, labels, axes, value, names, external, components, component_counts):
    shape = labels.shape
    mask = labels == value
    ijk = np.column_stack(np.nonzero(mask)).astype(np.int32)
    n = len(ijk)
    if not n:
        raise ValueError(f'Region {names[value]} contains no cells')
    cell_ids = np.full(shape, -1, dtype=np.int32)
    cell_ids[mask] = np.arange(n, dtype=np.int32)
    vertex_shape = tuple(i + 1 for i in shape)
    pattern = np.zeros(vertex_shape, dtype=np.uint8)
    for corner, offset in enumerate(OFFSETS):
        sl = tuple(slice(int(o), int(o) + size) for o, size in zip(offset, shape))
        pattern[sl] |= mask.astype(np.uint8) << corner
    used = np.flatnonzero(pattern.ravel())
    point_ids = np.full(vertex_shape, -1, dtype=np.int32)
    point_ids.ravel()[used] = np.arange(len(used), dtype=np.int32)
    extra = component_counts[pattern.ravel()[used]].astype(np.int32) - 1
    extra_start = np.cumsum(np.r_[0, extra[:-1]], dtype=np.int32) + len(used)
    duplicate_start = np.zeros(vertex_shape, dtype=np.int32)
    duplicate_start.ravel()[used] = extra_start
    split_count = int(extra.sum())
    poly = folder / 'constant' / names[value] / 'polyMesh'
    poly.mkdir(parents=True)
    point_stream = begin_list(poly / 'points', 'vectorField', len(used) + split_count)
    for chunk in np.array_split(used, max(1, len(used) // 150000 + 1)):
        corners = np.unravel_index(chunk, vertex_shape)
        points = np.column_stack([axis[index] / 1000 for axis, index in zip(axes, corners)])
        np.savetxt(point_stream, points, fmt='(%.17g %.17g %.17g)')
    duplicate_vertices = np.repeat(used, extra)
    if len(duplicate_vertices):
        corners = np.unravel_index(duplicate_vertices, vertex_shape)
        np.savetxt(point_stream, np.column_stack([axis[index] / 1000 for axis, index in zip(axes, corners)]), fmt='(%.17g %.17g %.17g)')
    end_list(point_stream)
    del used, duplicate_vertices

    # Group faces by internal vs. boundary destination. Only positive-directed
    # internal faces are stored. Cell numbering is lexicographic, owner<neighbour.
    groups = []
    contacts = {}
    ni = 0
    for direction in range(6):
        axis, positive = divmod(direction, 2)
        inside = (ijk[:, axis] + (1 if positive else -1) >= 0) & (ijk[:, axis] + (1 if positive else -1) < shape[axis])
        ids = np.flatnonzero(inside)
        adj = ijk[ids].copy()
        adj[:, axis] += 1 if positive else -1
        neighbor = np.full(n, -1, dtype=np.int16)
        neighbor[ids] = labels[tuple(adj.T)]
        if positive:
            own = np.flatnonzero(neighbor == value).astype(np.int32)
            groups.append((direction, own, None, True))
            ni += len(own)
        for target in np.unique(neighbor[neighbor != value]):
            own = np.flatnonzero(neighbor == target).astype(np.int32)
            patch = (external[SIDES[direction]], None) if target == -1 else (f'{names[value]}_to_{names[int(target)]}', names[int(target)])
            contacts.setdefault(patch, []).append((direction, own, None, False))
    # OpenFOAM requires upper-triangular order: owner then neighbour, not
    # merely owner<neighbour on each individual face.
    inner_cells = np.concatenate([g[1] for g in groups])
    inner_dirs = np.concatenate([np.full(len(g[1]), g[0], dtype=np.int8) for g in groups])
    order = np.lexsort((-inner_dirs, inner_cells))
    groups = [(inner_dirs[order], inner_cells[order], None, True)]
    del inner_cells, inner_dirs, order
    patches = sorted(contacts)
    fingerprints = {}
    for patch in patches:
        keys = []
        for direction, owned, _, _ in contacts[patch]:
            xyz = ijk[owned].copy()
            axis, positive = divmod(direction, 2)
            xyz[:, axis] += positive
            key = np.ravel_multi_index(tuple(xyz.T), vertex_shape).astype(np.int64)
            keys.append(key * 3 + axis)
        fingerprints[patch] = hashlib.sha256(np.sort(np.concatenate(keys)).astype('<i8').tobytes()).hexdigest()
    starts = [ni]
    for patch in patches:
        groups.extend(contacts[patch])
        starts.append(starts[-1] + sum(len(g[1]) for g in contacts[patch]))
    nf = starts[-1]
    faces = begin_list(poly / 'faces', 'faceList', nf)
    owners = begin_list(poly / 'owner', 'labelList', nf)
    neighbours = begin_list(poly / 'neighbour', 'labelList', ni)
    for direction, owned, _, internal in groups:
        for first in range(0, len(owned), 150000):
            cells = owned[first:first + 150000]
            directions = direction[first:first + 150000] if internal else np.full(len(cells), direction, dtype=np.int8)
            xyz = ijk[cells]
            quad = np.empty((len(cells), 4), dtype=np.int32)
            for index in range(4):
                corner = np.asarray(QUADS)[directions, index]
                v = tuple((xyz + OFFSETS[corner]).T)
                comp = components[pattern[v], corner]
                quad[:, index] = np.where(comp == 0, point_ids[v], duplicate_start[v] + comp - 1)
            np.savetxt(faces, quad, fmt='4(%d %d %d %d)')
            np.savetxt(owners, cells, fmt='%d')
            if internal:
                xyz[np.arange(len(xyz)), directions // 2] += 1
                np.savetxt(neighbours, cell_ids[tuple(xyz.T)], fmt='%d')
    for stream in (faces, owners, neighbours):
        end_list(stream)
    (poly / 'boundary').write_text(boundary_text(names[value], patches, starts))
    return dict(name=names[value], label=value, cells=n, faces=nf, internalFaces=ni,
                points=int(np.count_nonzero(pattern)) + split_count, splitVertexCopies=split_count,
                patches=[dict(name=p[0], neighbour=p[1], first=int(first), faces=int(count), faceIdentitySha256=fingerprints[p])
                         for p, first, count in zip(patches, starts[:-1], np.diff(starts))])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--grid', type=Path, required=True)
    parser.add_argument('--job', type=Path, required=True)
    parser.add_argument('--case', type=Path, required=True)
    parser.add_argument('--split', type=int, default=2, choices=(1, 2))
    args = parser.parse_args()
    job = json.loads(args.job.read_text())
    names = job.get('regionNames') or [job.get('fluidRegion', 'air')] + [b['region'] for b in sorted(job['bodies'], key=lambda b: b['index'])]
    if len(set(names)) != len(names) or any(not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', n) for n in names):
        raise ValueError('Region names must be distinct OpenFOAM words')
    if not job.get('regionNames') and [b['index'] for b in sorted(job['bodies'], key=lambda b: b['index'])] != list(range(len(names) - 1)):
        raise ValueError('Body indices must be consecutive, starting at zero')
    with np.load(args.grid) as grid:
        labels = grid['labels']
        axes = [np.asarray(grid[k], dtype=np.float64) for k in ('x', 'y', 'z')]
    if labels.ndim != 3 or labels.dtype.kind not in 'iu' or labels.min() != 0 or labels.max() >= len(names):
        raise ValueError('Invalid Cartesian material labels')
    for i, axis in enumerate(axes):
        if axis.ndim != 1 or len(axis) != labels.shape[i] + 1 or not np.isfinite(axis).all() or not (np.diff(axis) > 0).all():
            raise ValueError('Axes must be finite, increasing, and bracket all cells')
    count = int(labels.size) * args.split**3
    if count > job.get('maxCells', 12000000):
        raise ValueError(f'{count} cells exceed configured hard budget')
    if args.case.exists() and any(args.case.iterdir()):
        raise FileExistsError('Refuse to replace a nonempty case')
    args.case.mkdir(parents=True, exist_ok=True)
    axes = [split_axes(axis, args.split) for axis in axes]
    for axis in range(3):
        labels = labels.repeat(args.split, axis=axis)
    components, component_counts = star_components()
    external = {side: side.lower() for side in SIDES}
    external.update({p['side']: p['name'] for p in job.get('patches', []) if p.get('kind') == 'domainFace'})
    source_hash = job.get('sourceHash')
    if source_hash is None and job.get('file'):
        source_hash = hashlib.sha256(Path(job['file']).read_bytes()).hexdigest()
    inventory = dict(schemaVersion=1, sourceHash=source_hash, settingsSha256=job.get('settingsSha256'), cells=count, status='candidate',
                     method='physical-axis-graded-conforming-cartesian', inputGrid=str(args.grid.resolve()),
                     inputGridSha256=hashlib.sha256(args.grid.read_bytes()).hexdigest(), split=args.split,
                     totalCells=count, geometryAccepted=False, strictChecksComplete=False, regions=[])
    for value, name in enumerate(names):
        row = dict(name=name, bodyId=name, kind='fluid' if value == 0 else 'solid')
        if value and not job.get('regionNames'):
            row['bodyId'] = sorted(job['bodies'], key=lambda b: b['index'])[value - 1].get('bodyId', name)
        inventory['regions'].append(row)
    manifest = args.case / 'candidate-mesh.json'
    manifest.write_text(json.dumps(inventory, indent=2))
    write_dictionary(args.case / 'system/controlDict', 'application checkMesh; startFrom startTime; startTime 0; stopAt endTime; endTime 1; deltaT 1; writeControl timeStep; writeInterval 1; writePrecision 17;')
    write_dictionary(args.case / 'system/fvSchemes', 'ddtSchemes {default steadyState;} gradSchemes {default Gauss linear;} divSchemes {default none;} laplacianSchemes {default none;} interpolationSchemes {default linear;} snGradSchemes {default corrected;}')
    write_dictionary(args.case / 'system/fvSolution', 'solvers {}')
    write_dictionary(args.case / 'constant/regionProperties', 'regions (fluid (' + names[0] + ') solid (' + ' '.join(names[1:]) + '));')
    for value, name in enumerate(names):
        for dictionary in ('fvSchemes', 'fvSolution'):
            target = args.case / 'system' / name / dictionary
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text((args.case / 'system' / dictionary).read_text())
        print(json.dumps(dict(stage='region-start', region=name)), flush=True)
        stats = export_region(args.case, labels, axes, value, names, external, components, component_counts)
        inventory['regions'][value].update(stats)
        manifest.write_text(json.dumps(inventory, indent=2))
        print(json.dumps(dict(stage='region-written', **stats)), flush=True)
    # Independent reciprocal counts: an interface must exist with equal face count.
    patches = {(r['name'], p['name']): p for r in inventory['regions'] for p in r['patches']}
    for row in inventory['regions']:
        for patch in row['patches']:
            other = patch['neighbour']
            if other:
                reciprocal = patches[(other, other + '_to_' + row['name'])]
                if reciprocal['faces'] != patch['faces'] or reciprocal['faceIdentitySha256'] != patch['faceIdentitySha256']:
                    raise ValueError('Nonreciprocal material contact face inventory')
    inventory['meshWritten'] = True
    manifest.write_text(json.dumps(inventory, indent=2))


if __name__ == '__main__':
    main()
