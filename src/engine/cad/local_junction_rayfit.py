"""Optional approximate source-intersection fitting of shared Cartesian columns.

The mapping changes only X and remains strictly increasing on each YZ column.
Source intersections guide the map; finite spacing prevents collapsed cells.
The resulting geometry still needs explicit deviation and contact acceptance.
"""
import json
import math
import os
from pathlib import Path
import shutil
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
for key in ('THERMAL_NUMERIC_PYTHON_DIR', 'THERMAL_OCP_PYTHON_DIR'):
    sys.path.insert(0, os.environ[key])
import numpy as np
from OCP.gp import gp_Pnt, gp_Dir, gp_Lin
from local_junction_approximation import source_intersectors, strict
from local_junction_contract import digest
from local_junction_fem import conduction
from local_junction_native_mesh import fit_points, skin_metrics


def increasing_projection(target, minimum_spacing):
    """Least-squares isotonic projection after removing minimum increments."""
    index = np.arange(len(target))
    transformed = target-index*minimum_spacing
    transformed = np.clip(transformed, transformed[0], transformed[-1])
    blocks = []
    for i, value in enumerate(transformed):
        blocks.append([i, i+1, float(value), 1])
        while len(blocks) > 1 and blocks[-2][2] > blocks[-1][2]:
            b, a = blocks.pop(), blocks.pop()
            weight = a[3]+b[3]
            blocks.append([a[0], b[1], (a[2]*a[3]+b[2]*b[3])/weight, weight])
    result = np.empty(len(target))
    for first, last, value, _ in blocks:
        result[first:last] = value
    return result+index*minimum_spacing


def fitted_field(entries, axes, distance_cells=1.1, spacing_fraction=.25):
    x, y, z = axes
    field = np.empty((len(x), len(y), len(z)))
    spacing = x[1]-x[0]
    diagnostics = {'sourceIntersectionColumns': 0, 'failedColumns': [], 'intersectionTargets': 0,
                   'minimumSpacingFraction': spacing_fraction, 'maximumFitDistanceCells': distance_cells}
    for j, yy in enumerate(y):
        for k, zz in enumerate(z):
            locations = []
            failed = False
            for native, low, high, _, _ in entries:
                try:
                    native.Perform(gp_Lin(gp_Pnt(0, float(yy), float(zz)), gp_Dir(1, 0, 0)), low, high)
                    if not native.IsDone():
                        failed = True
                        break
                    locations.extend(native.WParameter(i) for i in range(1, native.NbPnt()+1)
                                     if x[0]+1e-8 < native.WParameter(i) < x[-1]-1e-8)
                except Exception as error:
                    diagnostics['failedColumns'].append({'yMm': float(yy), 'zMm': float(zz), 'error': str(error)})
                    failed = True
                    break
            targets = x.copy()
            if failed:
                diagnostics['failedColumns'].append({'yMm': float(yy), 'zMm': float(zz), 'error': 'Source intersection unavailable; identity column retained.'})
            elif locations:
                diagnostics['sourceIntersectionColumns'] += 1
                distances = abs(np.asarray(locations)[:, None]-x[None, :])
                nearest = np.argmin(distances, axis=0)
                allowed = distances[nearest, np.arange(len(x))] < distance_cells*spacing
                allowed[[0, -1]] = False
                targets[allowed] = np.asarray(locations)[nearest[allowed]]
                diagnostics['intersectionTargets'] += int(allowed.sum())
            targets[0], targets[-1] = x[0], x[-1]
            field[:, j, k] = increasing_projection(targets, spacing_fraction*spacing)
        print(json.dumps({'stage': 'ray-fit-columns', 'completedY': j+1, 'totalY': len(y)}), flush=True)
    diagnostics['maximumDisplacementMm'] = float(abs(field-x[:, None, None]).max())
    diagnostics['minimumColumnSpacingMm'] = float(np.diff(field, axis=0).min())
    if diagnostics['minimumColumnSpacingMm'] < spacing_fraction*spacing*(1-1e-10):
        raise ValueError('The source-fitted mapping did not preserve positive column spacing.')
    return field, diagnostics


def witness_region(point, field, axes, labels):
    # Invert the same piecewise trilinear X map used by the native hexahedra.
    x, y, z = axes
    indices, fractions = [], []
    for value, axis in zip(point[1:], (y, z)):
        index = min(len(axis)-2, max(0, int(np.searchsorted(axis, value)-1)))
        indices.append(index)
        fractions.append((value-axis[index])/(axis[index+1]-axis[index]))
    j, k = indices
    a, b = fractions
    column = ((1-a)*(1-b)*field[:, j, k]+a*(1-b)*field[:, j+1, k]
              +(1-a)*b*field[:, j, k+1]+a*b*field[:, j+1, k+1])
    original_x = np.interp(point[0], column, x)
    i = min(len(x)-2, max(0, int(np.searchsorted(x, original_x)-1)))
    return int(labels[i, j, k])


def main():
    exact, voxel, output = map(Path, sys.argv[1:4])
    output.mkdir(exist_ok=False)
    job = json.loads((exact/'job.json').read_text())
    reference = json.loads((exact/'junction-result.json').read_text())
    approximation = json.loads((voxel/'approximation-result.json').read_text())
    if digest(job['file']) != job['sourceSha256'] or approximation['sourceSha256'] != job['sourceSha256']:
        raise ValueError('The fitted experiment and original source identities differ.')
    names = ['air', *job['regionNames']]
    widths = [job['boundsMm'][i+3]-job['boundsMm'][i] for i in range(3)]
    origin = np.asarray(reference['candidate']['originMm'])
    entries = source_intersectors(exact/'original-local.brep', reference['candidate'].get('sourceSnapshotBodies'), widths)
    coefficients = job.get('conductivitiesWPerMK') or approximation['levels'][-1]['conduction'].get('conductivityWmK')
    if coefficients and set(coefficients) != set(names):
        raise ValueError('The fitted conduction coefficients do not match the selected source regions.')
    result = {'status': 'review_required', 'geometryAccepted': False, 'approximation': True,
              'method': 'source-CAD-intersection-fitted-monotone-shared-hexahedral-columns',
              'sourceSha256': job['sourceSha256'], 'sourceSnapshotSha256': digest(exact/'original-local.brep'),
              'boundsMm': job['boundsMm'], 'originMm': origin.tolist(), 'levels': [],
              'scopeLimitations': ['Source intersections move a pre-existing material topology; this is an approximate candidate.',
                                   'Finite positive column spacing limits exact fitting of near-coincident source boundaries.']}
    for count in map(int, sys.argv[4:] or [8, 16]):
        source_level = voxel/f'n{count}'
        level = output/f'n{count}'
        level.mkdir()
        with np.load(source_level/'grid.npz') as grid:
            labels = grid['labels'].repeat(2, axis=0).repeat(2, axis=1).repeat(2, axis=2)
            axes = [np.linspace(float(grid[k][0]), float(grid[k][-1]), len(grid[k])*2-1) for k in ('x', 'y', 'z')]
        field, fitting = fitted_field(entries, axes)
        np.savez_compressed(level/'fitted-grid.npz', xFieldMm=field, x=axes[0], y=axes[1], z=axes[2], labels=labels)
        case = level/'case'
        shutil.copytree(source_level/'case', case)
        point_protection = fit_points(case, names, field, axes)
        native = strict(case)
        metrics, preview = skin_metrics(case, names, origin, level/'preview.json')
        thermal = (conduction(labels, field, axes, [coefficients[name] for name in names]) if coefficients else
                   {'status': 'not-run', 'reason': 'Material conductivities were not supplied.'})
        witnesses = []
        for row in job['gapWitnesses']:
            found = names[witness_region(np.asarray(row['pointMm'])-origin, field, axes, labels)]
            witnesses.append({**row, 'fittedRegion': found, 'preserved': found == row['expectedRegion']})
        row = {'sourceCellsPerAxis': count, 'nativeCells': int(labels.size), 'fitDiagnostics': fitting,
               'strict': native, 'skinMetrics': metrics, 'pointProtection': point_protection,
               'witnesses': witnesses, 'conduction': thermal, 'preview': preview, 'case': str(case)}
        if result['levels'] and 'hotFluxW' in thermal:
            thermal['relativeFluxChangeFromPrevious'] = thermal['hotFluxW']/result['levels'][-1]['conduction']['hotFluxW']-1
        result['levels'].append(row)
        result['sourcePreserved'] = digest(job['file']) == job['sourceSha256']
        (output/'rayfit-result.json').write_text(json.dumps(result, indent=2, allow_nan=False))
        print(json.dumps(row), flush=True)


if __name__ == '__main__':
    main()
