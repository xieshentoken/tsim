"""Source-ray subcell gas resistance on an independently checked local grid.

This experiment keeps a positive gas segment in its conductance even when the
segment is smaller than a volume cell. It is not an adopted solver input.
"""
import json
import math
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
for key in ('THERMAL_NUMERIC_PYTHON_DIR', 'THERMAL_OCP_PYTHON_DIR'):
    sys.path.insert(0, os.environ[key])
import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.TopoDS import TopoDS
from local_junction_approximation import source_intersectors, intervals, heat
from local_junction_contract import digest


def series_segments(spans, low, high, owner, coefficients):
    cuts = sorted({low, high, *(max(low, min(high, value)) for pairs in spans for pair in pairs for value in pair)})
    lengths = np.zeros(3)
    for a, b in zip(cuts, cuts[1:]):
        point = (a+b)/2
        members = [i+1 for i, pairs in enumerate(spans) if any(left < point < right for left, right in pairs)]
        region = owner if len(members) == 2 else (members[0] if members else 0)
        lengths[region] += b-a
    resistance = float(np.sum(lengths*.001/coefficients))
    if not math.isfinite(resistance) or resistance <= 0:
        raise ValueError('A source series segment has non-positive thermal resistance.')
    return lengths, resistance


def source_couplings(entries, labels, axes, owner, coefficients):
    midpoints = [(axis[:-1]+axis[1:])/2 for axis in axes]
    spacing = [float(axis[1]-axis[0]) for axis in axes]
    diagnostics = {'rays': 0, 'nativeClassifierFallbacks': 0}
    overrides, records = {}, []
    summary = {'meshSolidSolidAreaMm2': 0., 'sourceIdealContactProjectedAreaMm2': 0.,
               'sourceGasCouplingProjectedAreaMm2': 0., 'virtualGasVolumeNotMeshedEstimateMm3': 0.,
               'positiveGasCouplings': 0, 'idealContactCouplings': 0, 'unresolvedNormalCount': 0}
    for axis in range(3):
        first, second = [slice(None)]*3, [slice(None)]*3
        first[axis], second[axis] = slice(None, -1), slice(1, None)
        left, right = labels[tuple(first)], labels[tuple(second)]
        selected = (left > 0) & (right > 0) & (left != right)
        array = np.full(left.shape, np.nan)
        area_mm2 = math.prod(spacing)/spacing[axis]
        for index in np.argwhere(selected):
            point = [float(midpoints[i][index[i]]) for i in range(3)]
            low = point[axis]
            high = float(midpoints[axis][index[axis]+1])
            point[axis] = (low+high)/2
            spans = [intervals(entry, 0, 0, diagnostics, axis=axis, origin=point) for entry in entries]
            lengths, resistance = series_segments(spans, low, high, owner, coefficients)
            conductance = area_mm2*1e-6/resistance
            array[tuple(index)] = conductance
            native = entries[owner-1][0]
            hits = [i for i in range(1, native.NbPnt()+1) if low < native.WParameter(i) < high]
            projection = None
            if len(hits) == 1:
                hit, = hits
                surface = BRepAdaptor_Surface(TopoDS.Face(native.Face(hit)))
                properties = BRepLProp_SLProps(surface, native.UParameter(hit), native.VParameter(hit), 1, 1e-9)
                if properties.IsNormalDefined():
                    projection = abs(properties.Normal().Coord()[axis])
            if projection is None:
                summary['unresolvedNormalCount'] += 1
            gas = float(lengths[0])
            kind = 'source-positive-gas-resistance' if gas > 1e-9 else 'source-approved-ideal-contact'
            summary['meshSolidSolidAreaMm2'] += area_mm2
            summary['positiveGasCouplings' if gas > 1e-9 else 'idealContactCouplings'] += 1
            if projection is not None:
                summary['sourceGasCouplingProjectedAreaMm2' if gas > 1e-9 else 'sourceIdealContactProjectedAreaMm2'] += area_mm2*projection
                summary['virtualGasVolumeNotMeshedEstimateMm3'] += gas*area_mm2*projection**2
            records.append({'axis': axis, 'lowerCell': index.tolist(), 'faceCentreLocalMm': point,
                'kind': kind, 'sourceLengthsAlongFaceNormalMm': lengths.tolist(),
                'sourcePositiveGasLengthMm': gas, 'sourceNormalProjection': projection,
                'sourceGasNormalThicknessEstimateMm': gas*projection if projection is not None else None,
                'gasResistanceAlongFaceNormalM2KPerW': gas*.001/coefficients[0],
                'totalSeriesResistanceM2KPerW': resistance, 'faceAreaMm2': area_mm2,
                'faceConductanceWPerK': conductance})
        overrides[axis] = array
        print(json.dumps({'stage': 'source-subcell-resistance', 'axis': axis, 'couplings': int(selected.sum())}), flush=True)
    return overrides, summary, records, diagnostics


def main():
    exact, voxel, output = map(Path, sys.argv[1:4])
    output.mkdir(exist_ok=False)
    job = json.loads((exact/'job.json').read_text())
    reference_path = exact/'cad-reference.json'
    if not reference_path.exists():
        reference_path = exact/'junction-result.json'
    reference = json.loads(reference_path.read_text())
    approximation = json.loads((voxel/'approximation-result.json').read_text())
    if digest(job['file']) != job['sourceSha256'] or approximation['sourceSha256'] != job['sourceSha256']:
        raise ValueError('The source-resistance experiment has mismatched original CAD identity.')
    names = ['air', *job['regionNames']]
    material = job.get('conductivitiesWPerMK') or approximation['levels'][-1]['conduction'].get('conductivityWmK')
    if material is None or set(material) != set(names) or any(not math.isfinite(v) or v <= 0 for v in material.values()):
        raise ValueError('Supply all three positive material conductivities for the gas-resistance trial.')
    coefficients = np.asarray([material[name] for name in names])
    widths = [job['boundsMm'][i+3]-job['boundsMm'][i] for i in range(3)]
    entries = source_intersectors(exact/'original-local.brep', reference['candidate'].get('sourceSnapshotBodies'), widths)
    owner = job['bodyIndices'].index(job['overlapOwnerBodyIndex'])+1
    result = {'status': 'review_required', 'geometryAccepted': False, 'solverAdopted': False, 'approximation': True,
        'method': 'source-positive-gas-series-resistance-on-mixed-solid-interface',
        'sourceSha256': job['sourceSha256'], 'sourceSnapshotSha256': digest(exact/'original-local.brep'),
        'conductivitiesWPerMK': material, 'boundsMm': job['boundsMm'], 'levels': [],
        'geometryEvidence': {'rawNativeMeshAreaIsUnchanged': True, 'sourceProjectionIsActualCurvedArea': False,
            'projectionDefinition': 'Sum facet area * abs(source normal dot facet normal) from face-centre rays.',
            'geometryAccepted': False, 'fullFiniteFaceCoverageProved': False},
        'physicalEvidence': {'model': 'source-resolved series conduction resistance along adjacent cell-centre rays',
            'physicalAccepted': False, 'engineeringSolverAdopted': False, 'requiresCurrentConductivities': True},
        'scopeLimitations': ['Positive subcell gas thickness is retained as resistance, not volume air cells.',
            'The parent native grid remains approximate; these couplings have not been adopted by the engineering solver.',
            'Gas/contact classification and normal weights sample face centres; no full finite-face coverage proof is claimed.',
            'Projected source-normal contact areas are an independent reconstruction estimate, not native staircase face area.']}
    for count in map(int, sys.argv[4:] or [8, 16, 32]):
        level = output/f'n{count}'
        level.mkdir()
        with np.load(voxel/f'n{count}/grid.npz') as data:
            labels, axes = data['labels'], [data[key] for key in ('x', 'y', 'z')]
        overrides, summary, records, diagnostics = source_couplings(entries, labels, axes, owner, coefficients)
        (level/'source-couplings.json').write_text(json.dumps(records, indent=2))
        baseline = heat(labels, widths, coefficients, names)
        corrected = heat(labels, widths, coefficients, names, overrides)
        corrected['relativeFluxChangeFromIdealStaircase'] = corrected['hotFluxW']/baseline['hotFluxW']-1
        if result['levels']:
            corrected['relativeFluxChangeFromPrevious'] = corrected['hotFluxW']/result['levels'][-1]['sourceResistanceConduction']['hotFluxW']-1
        native_level = next(row for row in approximation['levels'] if row['sourceCellsPerAxis'] == count)
        case = Path(native_level['case'])
        row = {'sourceCellsPerAxis': count, 'thermalAgglomeratedCells': int(labels.size),
               'nativeCheckGridCells': native_level['nativeCells'], 'nativeStrict': native_level['strict'],
               'nativeManifestSha256': digest(case/'candidate-mesh.json'), 'couplingSummary': summary,
               'sourceRayDiagnostics': diagnostics, 'couplings': {'path': str(level/'source-couplings.json'), 'sha256': digest(level/'source-couplings.json')},
               'idealStaircaseConduction': baseline, 'sourceResistanceConduction': corrected}
        result['levels'].append(row)
        result['sourcePreserved'] = digest(job['file']) == job['sourceSha256']
        (output/'gap-resistance-result.json').write_text(json.dumps(result, indent=2, allow_nan=False))
        print(json.dumps(row), flush=True)


if __name__ == '__main__':
    main()
