"""Independent, explicitly approximate CAD-ray junction convergence experiment.

Arguments: exact-candidate-directory new-output-directory [cell-counts ...].
Never replaces the source CAD or labels this staircase surface as exact repair.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

CAD_DIRECTORY = Path(__file__).resolve().parent
sys.path.insert(0, str(CAD_DIRECTORY))
for key in ('THERMAL_OCP_PYTHON_DIR', 'THERMAL_NUMERIC_PYTHON_DIR'):
    sys.path.insert(0, os.environ[key])
import numpy as np
from scipy.sparse import coo_matrix, diags
from scipy.sparse.linalg import cg
from OCP.BRep import BRep_Builder
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepTools import BRepTools
from OCP.Bnd import Bnd_Box
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.IntCurveSurface import IntCurveSurface_TransitionOnCurve as Transition
from OCP.TopAbs import TopAbs_SOLID, TopAbs_IN, TopAbs_ON, TopAbs_OUT
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS_Shape
from OCP.gp import gp_Pnt, gp_Dir, gp_Lin
from local_junction_contract import digest
from local_junction_process import run
from local_junction_identity import native_signature


def preview_grid(grid, origin, path, names):
    from cartesian_region_writer import OFFSETS, QUADS
    with np.load(grid) as data:
        labels = data['labels']
        axes = [data[key] for key in ('x', 'y', 'z')]
    quads = []
    for cell in np.ndindex(labels.shape):
        region = int(labels[cell])
        for direction in range(6):
            axis, positive = divmod(direction, 2)
            neighbour = list(cell)
            neighbour[axis] += 1 if positive else -1
            if 0 <= neighbour[axis] < labels.shape[axis] and labels[tuple(neighbour)] == region:
                continue
            vertices = []
            for corner in QUADS[direction]:
                vertices.append([float(axes[i][cell[i]+OFFSETS[corner][i]])+origin[i] for i in range(3)])
            quads.append((region, vertices))
    stride = max(1, math.ceil(len(quads)*2/30000))
    rows = [{'region': name, 'positions': [], 'indices': []} for name in names]
    for region, quad in quads[::stride]:
        row = rows[region]
        start = len(row['positions'])//3
        row['positions'].extend(v for point in quad for v in point)
        row['indices'].extend([start, start+1, start+2, start, start+2, start+3])
    path.write_text(json.dumps({'schemaVersion': 1, 'units': 'mm', 'coordinateFrame': 'source',
        'displayOnly': True, 'approximation': True, 'sampleStride': stride,
        'sampledFrom': 'Native Cartesian candidate skin; coplanar child faces represented together.', 'regions': rows}, separators=(',', ':')))
    return {'path': str(path), 'sha256': digest(path), 'triangles': sum(len(row['indices'])//3 for row in rows), 'sampleStride': stride}


def run_candidate(job, directory, exact_reference):
    """Expose the separate staircase experiment through the ordinary job receipt."""
    (directory/'cad-reference.json').write_text(json.dumps(exact_reference, indent=2))
    width = min(job['boundsMm'][i+3]-job['boundsMm'][i] for i in range(3))
    fine = max(4, math.ceil(width/job['meshSizeMm']))
    if fine > 64 and not job.get('approximationLevels'):
        raise ValueError('The requested spacing exceeds the 64-source-cell approximate budget; no coarser grid was substituted.')
    levels = job.get('approximationLevels') or sorted({max(4, fine//4), max(4, fine//2), fine})
    output = directory/'approximate'
    run([sys.executable, str(Path(__file__).resolve()), str(directory), str(output), *map(str, levels)], check=True, timeout=1200)
    receipt = json.loads((output/'approximation-result.json').read_text())
    last = receipt['levels'][-1]
    old = exact_reference['geometryChecks']
    original_witnesses = {tuple(row['pointMm']): row for row in old['gapWitnesses']}
    witnesses = [{**original_witnesses[tuple(row['pointMm'])], 'candidateMatches': row['preserved'],
                  'candidateRegions': [row['approximateRegion']]} for row in last['witnesses']]
    native = last['strict']
    candidate = exact_reference['candidate']
    if 'brep' in candidate:
        candidate['referenceBrep'] = candidate.pop('brep')
    if 'regionMap' in candidate:
        candidate['referenceRegionMap'] = candidate.pop('regionMap')
    case = Path(last['case'])
    candidate['nativeCase'] = {'path': str(case), 'manifestSha256': digest(case/'candidate-mesh.json')}
    candidate['preview'] = preview_grid(output/f'n{levels[-1]}/grid.npz', candidate['originMm'], directory/'preview.json', ['air', *job['regionNames']])
    candidate['approximationEvidence'] = {'path': str(output/'approximation-result.json'), 'sha256': digest(output/'approximation-result.json')}
    exact_reference.update(method='source-ray-cartesian', approximation=True,
        approximationScope='Source CAD centre labels on staircase interfaces; material volumes, normals and contact areas are approximated.',
        status='blocked', geometryChecks={'geometryAccepted': False, 'gapWitnesses': witnesses,
            'regionVolumesMm3': last['regionVolumesMm3'], 'interfaceAreasMm2': last['meshInterfaceAreasMm2'],
            'volumeRelativeErrors': last['volumeRelativeErrors'], 'levels': receipt['levels'],
            'exactReference': old}, meshChecks={'status': 'passed' if native['passed'] else 'blocked',
            'cellCount': last['nativeCells'], 'native': {'status': 'passed' if native['passed'] else 'blocked', **native},
            'conduction': last['conduction']}, blockers=['Staircase CAD deviation and contact area have not passed geometry acceptance.'])
    if not all(row['candidateMatches'] for row in witnesses):
        exact_reference['blockers'].append('A positive-gap or material witness changed in the approximate candidate.')
    if job.get('subcellGasResistance'):
        if not job.get('conductivitiesWPerMK'):
            exact_reference['meshChecks']['subcellGasResistance'] = {'status': 'not-run',
                'reason': 'Current conductivities for all three selected materials are required.'}
        else:
            gas_output = directory/'subcell-gas'
            run([sys.executable, str(CAD_DIRECTORY/'local_junction_gap_resistance.py'), str(directory), str(output),
                 str(gas_output), *map(str, levels)], check=True, timeout=1200)
            evidence_path = gas_output/'gap-resistance-result.json'
            evidence = json.loads(evidence_path.read_text())
            finest = evidence['levels'][-1]
            candidate['gapResistanceEvidence'] = {'path': str(evidence_path), 'sha256': digest(evidence_path)}
            candidate['sourceCouplings'] = finest['couplings']
            exact_reference['geometryChecks']['sourceContactProjectionEstimate'] = {
                'areaMm2': finest['couplingSummary']['sourceIdealContactProjectedAreaMm2'],
                'definition': 'Sum of native staircase facet area times abs(source-face normal dot facet normal), classified by a centre ray.',
                'coverage': 'Face-centre samples; no full finite-face coverage proof.',
                'isActualCurvedSurfaceArea': False, 'usableForGeometryAcceptance': False}
            exact_reference['geometryChecks']['subcellGasResistance'] = {
                'physicalAccepted': False, 'geometryAccepted': False, 'solverAdopted': False,
                'couplingSummary': finest['couplingSummary'], 'sourceRayDiagnostics': finest['sourceRayDiagnostics']}
            exact_reference['meshChecks']['referenceConduction'] = exact_reference['meshChecks']['conduction']
            exact_reference['meshChecks']['conduction'] = {**finest['sourceResistanceConduction'],
                'subcellGasResistance': True, 'thermalAgglomeratedCells': finest['thermalAgglomeratedCells'],
                'nativeCheckGridCells': finest['nativeCheckGridCells'], 'conductivitiesWPerMK': job['conductivitiesWPerMK']}
            exact_reference['meshChecks']['subcellGasResistance'] = {'status': 'measured',
                'physicalAccepted': False, 'solverAdopted': False}
            exact_reference['blockers'].append('Subcell gas couplings are centre-ray experiments and have not been adopted by the engineering solver.')
    return exact_reference


def source_intersectors(path, source_bodies=None, widths=None):
    shape = TopoDS_Shape()
    if not BRepTools.Read_s(shape, str(path), BRep_Builder()):
        raise ValueError('Could not read the source-bound native snapshot.')
    explorer = TopExp_Explorer(shape, TopAbs_SOLID)
    result = []
    bounds = []
    signatures = []
    while explorer.More():
        solid = explorer.Current()
        box = Bnd_Box()
        BRepBndLib.Add_s(solid, box, False)
        lo, hi = box.CornerMin().Coord(), box.CornerMax().Coord()
        is_crop = widths is not None and all(abs(lo[i]+widths[i]/2) < 1e-5 and abs(hi[i]-widths[i]/2) < 1e-5 for i in range(3))
        if not is_crop and (widths is not None or max(b-a for a, b in zip(lo, hi)) > 10):
            ray = IntCurvesFace_ShapeIntersector()
            ray.Load(solid, 1e-9)
            result.append((ray, lo[0]-1, hi[0]+1, BRepClass3d_SolidClassifier(solid), [*lo, *hi]))
            bounds.append([*lo, *hi])
            signatures.append(native_signature(solid))
        explorer.Next()
    if len(result) != 2:
        raise ValueError('The isolated original snapshot must contain exactly two full source bodies.')
    if source_bodies:
        order = []
        for row in source_bodies:
            if row.get('vertexSignature'):
                matches = [i for i, signature in enumerate(signatures) if signature == row['vertexSignature']]
            else:
                matches = [i for i, box in enumerate(bounds) if max(abs(a-b) for a, b in zip(row['boundsMm'], box)) < .01]
            if len(matches) != 1 or matches[0] in order:
                raise ValueError('The source-ray body order does not match its source-bound native snapshot.')
            order.append(matches[0])
        result = [result[i] for i in order]
    return result


def intervals(entry, y, z, diagnostics, *, axis=0, origin=None):
    native, low, high, classifier, bounds = entry
    point_origin = list(origin) if origin is not None else [0., y, z]
    point_origin[axis] = 0.
    direction = [0., 0., 0.]
    direction[axis] = 1.
    low, high = bounds[axis]-1, bounds[axis+3]+1
    diagnostics['rays'] += 1
    native.Perform(gp_Lin(gp_Pnt(*point_origin), gp_Dir(*direction)), low, high)
    if not native.IsDone():
        raise ValueError('An exact source CAD ray did not complete.')
    events = []
    for i in range(1, native.NbPnt()+1):
        sense = native.Transition(i)
        if sense in (Transition.IntCurveSurface_In, Transition.IntCurveSurface_Out):
            events.append((native.WParameter(i), 1 if sense == Transition.IntCurveSurface_In else -1))
    groups = []
    for coordinate, sense in sorted(events):
        if groups and abs(coordinate-groups[-1][0]) < 1e-9:
            groups[-1][1] += sense
        else:
            groups.append([coordinate, sense])
    start, spans = None, []
    def classified_intervals():
        diagnostics['nativeClassifierFallbacks'] += 1
        points = sorted({low, high, *(native.WParameter(i) for i in range(1, native.NbPnt()+1))})
        result = []
        for a, b in zip(points, points[1:]):
            if b-a <= 1e-9:
                continue
            point = point_origin.copy()
            point[axis] = (a+b)/2
            classifier.Perform(gp_Pnt(*point), 1e-9)
            if classifier.State() == TopAbs_ON:
                raise ValueError('A fallback CAD-ray interval remains on a source boundary.')
            if classifier.State() == TopAbs_IN:
                result.append((a, b))
            elif classifier.State() != TopAbs_OUT:
                raise ValueError(f'An unresolved native CAD-ray interval cannot be treated as air at {point}.')
        return result
    for point, delta in groups:
        if not delta:
            continue
        if (delta > 0) != (start is None):
            return classified_intervals()
        if delta > 0:
            start = point
        else:
            spans.append((start, point))
            start = None
    if start is not None:
        return classified_intervals()
    return spans


def sample(entries, count, widths, owner):
    axes = [np.linspace(-w/2, w/2, count+1) for w in widths]
    mid = [(a[:-1]+a[1:])/2 for a in axes]
    labels = np.zeros((count, count, count), dtype=np.uint8)
    reference = np.zeros(3)
    overlap = 0.
    diagnostics = {'rays': 0, 'nativeClassifierFallbacks': 0}
    for j, y in enumerate(mid[1]):
        for k, z in enumerate(mid[2]):
            spans = [intervals(entry, y, z, diagnostics) for entry in entries]
            breaks = sorted({axes[0][0], axes[0][-1], *(max(axes[0][0], min(axes[0][-1], t)) for pairs in spans for pair in pairs for t in pair)})
            for a, b in zip(breaks, breaks[1:]):
                point = (a+b)/2
                contains = [i+1 for i, pairs in enumerate(spans) if any(lo < point < hi for lo, hi in pairs)]
                region = owner if len(contains) == 2 else (contains[0] if contains else 0)
                reference[region] += b-a
                if len(contains) == 2:
                    overlap += b-a
            for region in [3-owner, owner]:
                for a, b in spans[region-1]:
                    labels[(mid[0] > a) & (mid[0] < b), j, k] = region
        print(json.dumps({'stage': 'source-rays', 'count': count, 'completedRows': j+1}), flush=True)
    area = (widths[1]/count)*(widths[2]/count)
    return axes, labels, reference*area, overlap*area, diagnostics


def heat(labels, widths, conductivities, names, overrides=None):
    shape = labels.shape
    h = np.asarray(widths)*.001/np.asarray(shape)
    conductivity = np.asarray(conductivities)[labels]
    ids = np.arange(labels.size).reshape(shape)
    diagonal, rhs = np.zeros(labels.size), np.zeros(labels.size)
    row, col, values = [], [], []
    for axis in range(3):
        first = [slice(None)]*3
        second = first.copy()
        first[axis], second[axis] = slice(None, -1), slice(1, None)
        first, second = tuple(first), tuple(second)
        left, right = ids[first].ravel(), ids[second].ravel()
        a, b = conductivity[first].ravel(), conductivity[second].ravel()
        conductance = 2*a*b/(a+b)*math.prod(h)/h[axis]**2
        if overrides is not None and axis in overrides:
            override = overrides[axis].ravel()
            conductance = np.where(np.isfinite(override), override, conductance)
        np.add.at(diagonal, left, conductance)
        np.add.at(diagonal, right, conductance)
        row.extend((left, right))
        col.extend((right, left))
        values.extend((-conductance, -conductance))
    hot, cold = ids[0].ravel(), ids[-1].ravel()
    gh, gc = 2*conductivity[0].ravel()*h[1]*h[2]/h[0], 2*conductivity[-1].ravel()*h[1]*h[2]/h[0]
    diagonal[hot] += gh
    diagonal[cold] += gc
    rhs[hot] = gh
    row.append(np.arange(labels.size)); col.append(np.arange(labels.size)); values.append(diagonal)
    matrix = coo_matrix((np.concatenate(values), (np.concatenate(row), np.concatenate(col))), shape=(labels.size, labels.size)).tocsr()
    temperature, info = cg(matrix, rhs, M=diags(1/diagonal), rtol=1e-9, atol=0, maxiter=20000)
    if info != 0:
        raise ValueError(f'The independent conduction solve did not converge ({info}).')
    inflow = float(np.sum(gh*(1-temperature[hot])))
    outflow = float(np.sum(gc*temperature[cold]))
    return {'status': 'passed', 'method': 'independent cell-centred FV; harmonic face conductivity; hot/cold X planes, insulated other planes',
            'temperatureDifferenceK': 1, 'conductivityWmK': dict(zip(names, conductivities)),
            'hotFluxW': inflow, 'coldFluxW': outflow, 'relativeEnergyImbalance': abs(inflow-outflow)/abs(inflow),
            'relativeLinearResidual': float(np.linalg.norm(matrix@temperature-rhs)/np.linalg.norm(rhs))}


def strict(case, regions):
    command = 'cd ' + shlex.quote(str(case)) + ' && checkMesh -allRegions -allTopology -allGeometry'
    launcher = os.environ.get('THERMAL_OPENFOAM_LAUNCHER')
    env_file = os.environ.get('THERMAL_OPENFOAM_BASHRC') or os.environ.get('THERMAL_OPENFOAM_ENV')
    if launcher:
        argv = [launcher, '-c', command]
    elif env_file and Path(env_file).is_absolute() and Path(env_file).is_file():
        argv = ['/bin/bash', '-c', 'env_file=$1; cmd=$2; set --; source "$env_file" && exec /bin/bash -c "$cmd"',
                'local-mesh-check', env_file, command]
    else:
        return {'passed': False, 'regions': [], 'reason': 'An OpenFOAM launcher or environment script is required.'}
    log = case/'log.allRegions'
    with log.open('w') as stream:
        completed = run(argv, stdout=stream, stderr=subprocess.STDOUT, timeout=180, check=False, cwd=case)
    content = log.read_text()
    sections = re.split(r'\nMesh stats\s+', content)[1:]
    rows = []
    for section in sections:
        name = section.splitlines()[0].strip(" :'\"'")
        failures = [line.strip() for line in section.splitlines() if '***' in line or re.search(r'Failed \d+ mesh checks|FOAM FATAL', line)]
        rows.append({'region': name, 'passed': bool(re.search(r'^Mesh OK\.', section, re.M)) and not failures, 'failures': failures})
    return {'passed': completed.returncode == 0 and sorted(r['region'] for r in rows) == sorted(regions) and all(row['passed'] for row in rows), 'regions': rows, 'log': str(log)}


def main():
    source, output = Path(sys.argv[1]), Path(sys.argv[2])
    output.mkdir(exist_ok=False)
    job = json.loads((source/'job.json').read_text())
    if digest(job['file']) != job['sourceSha256']:
        raise ValueError('The STEP identity changed since source-bound local extraction.')
    snapshot = source/'original-local.brep'
    widths = [job['boundsMm'][i+3]-job['boundsMm'][i] for i in range(3)]
    owner = job['bodyIndices'].index(job['overlapOwnerBodyIndex'])+1
    reference_path = source/'cad-reference.json'
    if not reference_path.exists():
        reference_path = source/'junction-result.json'
    reference = json.loads(reference_path.read_text())
    entries = source_intersectors(snapshot, reference['candidate'].get('sourceSnapshotBodies'), widths)
    names = ['air', *job['regionNames']]
    coefficients = job.get('conductivitiesWPerMK')
    if coefficients is not None and (set(coefficients) != set(names)
            or any(type(v) not in (int, float) or not math.isfinite(v) or v <= 0 for v in coefficients.values())):
        raise ValueError('All three material conductivities must be positive finite W/(m K).')
    result = {'status': 'review_required', 'approximation': True, 'method': 'source-CAD-ray-centre-labelled-staircase-Cartesian',
              'geometryAccepted': False, 'sourceSha256': job['sourceSha256'], 'sourceSnapshotSha256': digest(snapshot),
              'boundsMm': job['boundsMm'], 'originMm': reference['candidate']['originMm'],
              'scopeLimitations': ['Staircase interfaces alter normals and contact area; mesh checks cannot approve this geometry.',
                                   'Local conduction convergence is not whole-arm or submicron gas-gap thermal acceptance.'], 'levels': []}
    for count in map(int, sys.argv[3:] or [8, 16, 32]):
        if not 4 <= count <= 64:
            raise ValueError('Limit each source grid axis to 4..64 cells.')
        level = output/f'n{count}'
        level.mkdir()
        axes, labels, volumes, overlap, diagnostics = sample(entries, count, widths, owner)
        grid = level/'grid.npz'
        np.savez_compressed(grid, x=axes[0], y=axes[1], z=axes[2], labels=labels)
        request = {'regionNames': ['air', *job['regionNames']], 'sourceHash': job['sourceSha256'], 'maxCells': 3000000}
        request_path = level/'writer-job.json'
        request_path.write_text(json.dumps(request))
        case = level/'case'
        with (level/'writer.log').open('w') as stream:
            run([sys.executable, str(CAD_DIRECTORY/'cartesian_region_writer.py'), '--job', str(request_path),
                            '--grid', str(grid), '--case', str(case), '--split', '2'], check=True, stdout=stream, stderr=subprocess.STDOUT)
        mesh_labels = labels.repeat(2, axis=0).repeat(2, axis=1).repeat(2, axis=2)
        areas = {}
        for axis in range(3):
            a, b = np.take(labels, range(count-1), axis=axis), np.take(labels, range(1, count), axis=axis)
            for x, y in ((0, 1), (0, 2), (1, 2)):
                area = np.count_nonzero(((a == x) & (b == y)) | ((a == y) & (b == x)))*math.prod(widths)/(widths[axis]*count**2)
                key = '/'.join(sorted([request['regionNames'][x], request['regionNames'][y]]))
                areas[key] = areas.get(key, 0)+float(area)
        native = strict(case, request['regionNames'])
        thermal = (heat(mesh_labels, widths, [coefficients[name] for name in names], names) if coefficients else
                   {'status': 'not-run', 'reason': 'Material conductivities were not supplied; geometry and native mesh checks remain available.'})
        actual = np.bincount(labels.ravel(), minlength=3)*math.prod(widths)/count**3
        witness_rows = []
        for row in job['gapWitnesses']:
            local = np.asarray(row['pointMm'])-result['originMm']
            index = tuple(min(count-1, max(0, int((local[i]+widths[i]/2)*count/widths[i]))) for i in range(3))
            found = request['regionNames'][int(labels[index])]
            witness_rows.append({**row, 'approximateRegion': found, 'preserved': found == row['expectedRegion']})
        result['levels'].append({'sourceCellsPerAxis': count, 'nativeCells': int(mesh_labels.size), 'spacingMm': [w/count for w in widths],
            'regionVolumesMm3': dict(zip(request['regionNames'], actual.tolist())),
            'rayIntegratedSourceVolumesMm3': dict(zip(request['regionNames'], volumes.tolist())),
            'volumeRelativeErrors': dict(zip(request['regionNames'], (actual/volumes-1).tolist())),
            'sourceOverlapAssignedToOwnerMm3': overlap, 'meshInterfaceAreasMm2': areas,
            'sourceRayDiagnostics': diagnostics,
            'provisionalFragmentInterfaceAreasMm2': reference['geometryChecks']['interfaceAreasMm2'],
            'witnesses': witness_rows, 'strict': native, 'conduction': thermal, 'case': str(case)})
        if len(result['levels']) > 1 and thermal.get('status') == 'passed':
            thermal['relativeFluxChangeFromPrevious'] = thermal['hotFluxW']/result['levels'][-2]['conduction']['hotFluxW']-1
        result['sourcePreserved'] = digest(job['file']) == job['sourceSha256']
        (output/'approximation-result.json').write_text(json.dumps(result, indent=2, allow_nan=False))
        print(json.dumps(result['levels'][-1]), flush=True)


if __name__ == '__main__':
    main()
