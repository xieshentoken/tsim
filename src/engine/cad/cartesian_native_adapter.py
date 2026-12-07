"""Bounded stages around native adaptive meshing; all outputs remain candidates.

Native tools perform refinement, convex decomposition, region splitting and
point-star separation. This adapter selects source-guided refinement cells,
assigns explicit approximate material zones, and audits the native split.
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cartesian_native_base import create_base
from cartesian_region_writer import header, write_dictionary
import numpy as np
from scipy.spatial import cKDTree


def file_hash(path, algorithm='sha256'):
    digest = hashlib.new(algorithm)
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def names_for(job):
    names = job.get('regionNames') or [job.get('fluidRegion', 'air')] + list(dict.fromkeys(b['region'] for b in job['bodies']))
    if len(names) > 256 or len(set(names)) != len(names) or any(not re.fullmatch('[A-Za-z_][A-Za-z0-9_]*', n) for n in names):
        raise ValueError('Expected distinct, valid native region names')
    return names


def source_data(job, grid_path, report_path):
    report = json.loads(report_path.read_text())
    if report.get('sourceSha256', report.get('sourceHash')) != job['sourceHash']:
        raise ValueError('Source tensor evidence does not match the current STEP')
    names = names_for(job)
    if [r['region'] for r in report['regions']] != names[1:]:
        raise ValueError('Source tensor label order differs from named CAD regions')
    data = np.load(grid_path)
    labels, axes = data['labels'], [data[k] for k in 'xyz']
    if labels.ndim != 3 or labels.dtype.kind not in 'iu' or labels.max() >= len(names):
        raise ValueError('Invalid source tensor material labels')
    if any(len(a) != n + 1 or not np.isfinite(a).all() or not (np.diff(a) > 0).all() for a, n in zip(axes, labels.shape)):
        raise ValueError('Source tensor axes do not bracket finite Cartesian cells')
    return labels, axes, report


def native_geometry(path, budget):
    if path.stat().st_size % 72:
        raise ValueError('Expected nine float64 native geometry values per cell')
    data = np.memmap(path, dtype='<f8', mode='r').reshape(-1, 9)
    if not 0 < len(data) <= budget:
        raise ValueError('Actual native cell count exceeds the configured budget')
    return data


def surface_centres(labels, axes):
    boundary = np.zeros(labels.shape, dtype=bool)
    for axis in range(3):
        a, b = [slice(None)] * 3, [slice(None)] * 3
        a[axis], b[axis] = slice(None, -1), slice(1, None)
        changes = labels[tuple(a)] != labels[tuple(b)]
        boundary[tuple(a)] |= changes
        boundary[tuple(b)] |= changes
    indices = np.nonzero(boundary)
    if len(indices[0]) == 0:
        raise ValueError('The source tensor contains no material boundary')
    centres = [(a[1:] + a[:-1]) * .5 for a in axes]
    return np.column_stack([c[i] for c, i in zip(centres, indices)])


def select_refine(job, case, geometry_path, grid_path, report_path, target, band):
    if not np.isfinite(target) or target <= 0 or not np.isfinite(band) or band < 0:
        raise ValueError('Target cell width must be positive and surface band nonnegative')
    labels, axes, _ = source_data(job, grid_path, report_path)
    geometry = native_geometry(geometry_path, job['maxCells'])
    tree = cKDTree(surface_centres(labels, axes))
    selected = []
    for first in range(0, len(geometry), 100000):
        cells = geometry[first:first+100000]
        widths = cells[:, 6:9] - cells[:, 3:6]
        if not np.isfinite(cells).all() or not (widths > 0).all():
            raise ValueError('Invalid native centroid or cell bounds')
        distances = tree.query(cells[:, :3], workers=1)[0]
        selected.append(np.flatnonzero((distances <= np.linalg.norm(widths, axis=1)/2 + band) & (widths.max(axis=1) > target * (1+1e-10))) + first)
    selected = np.concatenate(selected)
    maximum = len(geometry) + 7 * len(selected)
    if maximum > job['maxCells']:
        raise ValueError(f'Conservative refinement bound {maximum} exceeds explicit budget {job["maxCells"]}; no cellSet written')
    sets = case / 'constant/polyMesh/sets'
    sets.mkdir(parents=True, exist_ok=True)
    with (sets / 'cadBoundaryRefine').open('w') as stream:
        stream.write(header('cadBoundaryRefine', 'cellSet') + str(len(selected)) + '\n(\n')
        np.savetxt(stream, selected, fmt='%d')
        stream.write(')\n')
    report = dict(schemaVersion=1, sourceHash=job['sourceHash'], sourceGridSha256=file_hash(grid_path),
                  nativeCells=len(geometry), selectedCells=len(selected), maximumCellsAfterMinSetRefinement=maximum,
                  targetWidthMm=target, extraSurfaceBandMm=band, budget=job['maxCells'],
                  method='nearest-source-tensor-material-boundary', geometryAccepted=False)
    (case / 'native-refinement-selection.json').write_text(json.dumps(report, indent=2))
    return report


def assign_zones(job, case, geometry_path, volume_path, grid_path, report_path, cad_labels_path=None, cad_report_path=None, material_quality_path=None):
    labels, axes, source = source_data(job, grid_path, report_path)
    geometry = native_geometry(geometry_path, job['maxCells'])
    volumes = np.memmap(volume_path, dtype='<f8', mode='r')
    if len(volumes) != len(geometry) or not np.isfinite(volumes).all() or not (volumes > 0).all():
        raise ValueError('Expected one positive actual native SI volume per cell')
    names = names_for(job)
    native_labels = np.empty(len(geometry), dtype=np.uint8)
    for first in range(0, len(geometry), 100000):
        centres = geometry[first:first+100000, :3]
        if not np.isfinite(centres).all() or any((centres[:, d] < a[0]).any() or (centres[:, d] > a[-1]).any() for d, a in enumerate(axes)):
            raise ValueError('Native centroids escape the source classification enclosure')
        indices = tuple(np.clip(np.searchsorted(a, centres[:, d], side='right') - 1, 0, len(a)-2) for d, a in enumerate(axes))
        native_labels[first:first+len(centres)] = labels[indices]
    cad_evidence, aliasing = None, None
    if bool(cad_labels_path) != bool(cad_report_path):
        raise ValueError('Original CAD labels and their bound evidence must be supplied together')
    if cad_labels_path:
        cad_evidence = json.loads(cad_report_path.read_text())
        source_hash = cad_evidence.get('sourceHash', cad_evidence.get('sourceSha256'))
        body_order = Path(job['work']) / 'body-order.json'
        if source_hash != job['sourceHash'] or cad_evidence.get('geometrySha256') != file_hash(geometry_path) or cad_evidence.get('labelsSha256') != file_hash(cad_labels_path) or cad_evidence.get('bodyOrderSha256') != file_hash(body_order):
            raise ValueError('Original CAD classification is not bound to this source, native geometry, labels and body order')
        if cad_evidence.get('cells') != len(geometry) or cad_evidence.get('regionNames') != names or cad_labels_path.stat().st_size != len(geometry):
            raise ValueError('Original CAD classification cell count or region label order differs')
        exact = np.memmap(cad_labels_path, dtype=np.uint8, mode='r')
        if exact.max() >= len(names):
            raise ValueError('Original CAD classification contains an unknown region label')
        changed = exact != native_labels
        aliasing = dict(cells=int(np.count_nonzero(changed)), fraction=float(np.count_nonzero(changed)/len(geometry)),
                        actualNativeMm3=float(volumes[changed].sum()*1e9),
                        method='Source tensor labels versus original-CAD native-centroid labels; discrepancy is not an acceptance metric')
        native_labels[:] = exact
    counts = np.bincount(native_labels, minlength=len(names))
    if (counts == 0).any():
        raise ValueError('Approximate native classification lost at least one required material region')
    weighted = np.bincount(native_labels, weights=volumes, minlength=len(names)) * 1e9
    regions = []
    for label, name in enumerate(names):
        row = dict(name=name, bodyId=name, kind='fluid' if label == 0 else 'solid', cells=int(counts[label]), nativeMm3=float(weighted[label]))
        if label:
            cad = source['regions'][label - 1]['cadMm3']
            row.update(cadMm3=cad, relative=float(weighted[label]/cad-1))
        regions.append(row)
    native_quality = None
    if material_quality_path:
        native_quality = json.loads(material_quality_path.read_text())
        if native_quality.get('cells') != len(geometry) or native_quality.get('labelsSha1') != hashlib.sha1(native_labels.tobytes()).hexdigest() or native_quality.get('geometrySha1') != file_hash(geometry_path, 'sha1'):
            raise ValueError('Native material quality does not match these exact labels and geometry')
        indexed = {r['label']: r for r in native_quality['regions']}
        if set(indexed) != set(range(len(names))):
            raise ValueError('Native material quality lost a declared region')
        for label, row in enumerate(regions):
            measured = indexed[label]
            if measured['cells'] != row['cells'] or not 0 < measured['components'] <= row['cells'] or not 0 < measured['largestComponentCells'] <= row['cells']:
                raise ValueError('Invalid actual native component inventory')
            row.update(nativeComponents=measured['components'], nativeLargestComponentCells=measured['largestComponentCells'],
                       nativePredictedMinimumDeterminant=measured['minimumPredictedDeterminant'],
                       nativePredictedUnderdeterminedCells=measured['underdeterminedCells'])
    report = dict(schemaVersion=1, sourceHash=job['sourceHash'], settingsSha256=job.get('settingsSha256'), status='candidate',
                  cells=len(geometry), method='native-adaptive-material-assignment', geometryAccepted=False,
                  classificationMethod='original-CAD-native-cell-centroid' if cad_evidence else 'source-tensor-cell-centroid', physicalContactAdopted=False, strictChecksComplete=False,
                  sourceGridSha256=file_hash(grid_path),
                  geometrySha256=file_hash(geometry_path), nativeVolumesSha256=file_hash(volume_path),
                  labelSha256=hashlib.sha256(native_labels.tobytes()).hexdigest(), regions=regions,
                  limits='Material interfaces remain an approximate geometric candidate. Positive gaps, overlaps and contact laws require separate source evidence and approval.')
    if cad_evidence:
        report.update(cadClassificationEvidence=cad_evidence, sourceTensorAliasing=aliasing)
    if native_quality:
        report['nativeMaterialQuality'] = native_quality
    native_labels.tofile(case / 'native-material-labels.bin')
    with (case / 'constant/polyMesh/cellZones').open('w') as stream:
        stream.write(header('cellZones', 'regIOobject') + str(len(names)) + '\n(\n')
        for label, name in enumerate(names):
            cells = np.flatnonzero(native_labels == label)
            stream.write(name + '\n{\ntype cellZone;\ncellLabels List<label>\n' + str(len(cells)) + '\n(\n')
            np.savetxt(stream, cells, fmt='%d')
            stream.write(');\n}\n')
        stream.write(')\n')
    (case / 'native-region-assignment.json').write_text(json.dumps(report, indent=2))
    return report


def list_count(path):
    with path.open('rb') as stream:
        prefix = stream.read(32768).decode('ascii', errors='ignore')
    prefix = re.sub(r'/\*.*?\*/|//[^\n]*', '', prefix, flags=re.S)
    match = re.search(r'FoamFile\s*\{[^}]*\}\s*(\d+)\s*\(', prefix)
    if not match:
        raise ValueError(f'Invalid native list header: {path.name}')
    return int(match[1])


def inherit_zones(job, case, geometry_path, volume_path, labels_path, quality_path, parent_path, parent_labels_path, refinement_log):
    """Keep native refinement's parent material volumes, with explicit provenance.

    This does not claim that new child centroids were classified against CAD.
    The separate child ownership audit can quantify that discrepancy later.
    """
    parent = json.loads(parent_path.read_text())
    names = names_for(job)
    if parent['sourceHash'] != job['sourceHash'] or parent.get('settingsSha256') != job.get('settingsSha256') or [r['name'] for r in parent['regions']] != names:
        raise ValueError('Parent CAD assignment does not match this authorized source and settings')
    if parent['labelSha256'] != file_hash(parent_labels_path) or parent_labels_path.stat().st_size != parent['cells']:
        raise ValueError('Parent native material label bytes changed')
    cad = parent.get('cadClassificationEvidence')
    if not cad or cad.get('sourceHash', cad.get('sourceSha256')) != job['sourceHash'] or cad.get('bodyOrderSha256') != file_hash(Path(job['work'])/'body-order.json'):
        raise ValueError('Parent assignment is not bound to the original CAD inventory')
    geometry = native_geometry(geometry_path, job['maxCells'])
    labels = np.memmap(labels_path, dtype=np.uint8, mode='r')
    volumes = np.memmap(volume_path, dtype='<f8', mode='r')
    if len(labels) != len(geometry) or len(volumes) != len(geometry) or labels.max() >= len(names) or not np.isfinite(volumes).all() or not (volumes > 0).all():
        raise ValueError('Invalid actual inherited native cell partition or volumes')
    change = re.search(r'Refined from (\d+) to (\d+) cells\.', refinement_log.read_text())
    if not change or (int(change[1]), int(change[2])) != (parent['cells'], len(geometry)):
        raise ValueError('Native refinement log does not connect this exact parent and child inventory')
    quality = json.loads(quality_path.read_text())
    if quality['cells'] != len(geometry) or quality['labelsSha1'] != file_hash(labels_path, 'sha1') or quality['geometrySha1'] != file_hash(geometry_path, 'sha1'):
        raise ValueError('Inherited native quality is not bound to these exact labels and geometry')
    zone_names = re.findall(r'(?m)^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\{\s*type\s+cellZone\s*;', (case/'constant/polyMesh/cellZones').read_text())
    if zone_names != names:
        raise ValueError('Native inherited cellZone names changed order')
    counts = np.bincount(labels, minlength=len(names))
    weighted = np.bincount(labels, weights=volumes, minlength=len(names))*1e9
    measured = {r['label']: r for r in quality['regions']}
    if set(measured) != set(range(len(names))) or (counts == 0).any():
        raise ValueError('Native inherited partition lost a declared material')
    rows = []
    for label, name in enumerate(names):
        q = measured[label]
        if q['cells'] != counts[label] or not 0 < q['components'] <= counts[label]:
            raise ValueError('Native inherited component inventory disagrees with the cell labels')
        row = dict(name=name, bodyId=name, kind='fluid' if label == 0 else 'solid', cells=int(counts[label]),
                   nativeMm3=float(weighted[label]), nativeComponents=q['components'], nativeLargestComponentCells=q['largestComponentCells'],
                   nativePredictedMinimumDeterminant=q['minimumPredictedDeterminant'], nativePredictedUnderdeterminedCells=q['underdeterminedCells'])
        if label:
            cad_volume = parent['regions'][label]['cadMm3']
            row.update(cadMm3=cad_volume, relative=float(weighted[label]/cad_volume-1))
        rows.append(row)
    report = dict(schemaVersion=1, sourceHash=job['sourceHash'], settingsSha256=job.get('settingsSha256'), status='candidate',
                  cells=len(geometry), method='native-adaptive-material-assignment', geometryAccepted=False, physicalContactAdopted=False,
                  strictChecksComplete=False, classificationMethod='native-refinement-inherited-original-CAD-parent-control-volumes',
                  labelSha256=file_hash(labels_path), geometrySha256=file_hash(geometry_path), nativeVolumesSha256=file_hash(volume_path), nativeMaterialQuality=quality,
                  cadClassificationEvidence=cad, regions=rows,
                  parentCadAssignment=dict(sha256=file_hash(parent_path), labelSha256=parent['labelSha256'], cells=parent['cells'],
                                           geometrySha256=cad['geometrySha256'], refinementLogSha256=file_hash(refinement_log)),
                  childCentroidOwnershipAudit=dict(status='not-run', physicalAdoption=False),
                  limits='Native children inherit source-CAD-classified parent control volumes. New child-centroid CAD ownership is a separate audit. Positive gaps, overlaps and contact laws remain unaccepted.')
    labels.tofile(case/'native-material-labels.bin')
    (case/'native-region-assignment.json').write_text(json.dumps(report, indent=2))
    return report


def native_boundary(path):
    text = re.sub(r'/\*.*?\*/|//[^\n]*', '', path.read_text(), flags=re.S)
    result = []
    for name, content in re.findall(r'([A-Za-z_][A-Za-z0-9_]*)\s*\{([^{}]*)\}', text):
        if name == 'FoamFile':
            continue
        field = lambda key: re.search(r'\b' + key + r'\s+([^;\s]+)\s*;', content).group(1)
        row = dict(name=name, type=field('type'), first=int(field('startFace')), faces=int(field('nFaces')))
        if row['type'] == 'mappedWall':
            row.update(neighbour=field('sampleRegion'), samplePatch=field('samplePatch'))
        result.append(row)
    return result


def addressing_fingerprints(path, patches, expected):
    targets = sorted((p for p in patches if p.get('neighbour') and p['faces']), key=lambda p: p['first'])
    values = [[] for _ in targets]
    header_text, opened, index, target = '', False, 0, 0
    with path.open() as stream:
        for line in stream:
            if not opened:
                header_text += line
                if len(header_text) > 32768:
                    raise ValueError('Native addressing header too large')
                match = re.search(r'FoamFile\s*\{([^}]*)\}\s*(\d+)\s*\(', re.sub(r'/\*.*?\*/|//[^\n]*', '', header_text, flags=re.S))
                if not match:
                    continue
                if not re.search(r'\bformat\s+ascii\s*;', match[1]) or int(match[2]) != expected:
                    raise ValueError('Expected complete ASCII native faceRegionAddressing')
                opened = True
                line = re.sub(r'/\*.*?\*/|//[^\n]*', '', header_text, flags=re.S)[match.end():]
            for token in re.findall(r'-?\d+|\)', line):
                if token == ')':
                    if index != expected:
                        raise ValueError('Incomplete native face addressing')
                    result = {}
                    for patch, entries in zip(targets, values):
                        entries = np.sort(np.asarray(entries, dtype='<i8'))
                        if len(entries) != patch['faces'] or (entries[1:] == entries[:-1]).any():
                            raise ValueError('Duplicate or incomplete interface parent face identities')
                        result[patch['name']] = hashlib.sha256(entries.tobytes()).hexdigest()
                    return result
                if target < len(targets):
                    patch = targets[target]
                    if index >= patch['first']:
                        value = abs(int(token))
                        if value == 0:
                            raise ValueError('Native parent face identity cannot be zero')
                        values[target].append(value)
                        if len(values[target]) == patch['faces']:
                            target += 1
                index += 1
    raise ValueError('Native face addressing did not close')


def finalize(job, case):
    manifest = json.loads((case / 'native-region-assignment.json').read_text())
    if manifest['sourceHash'] != job['sourceHash'] or manifest.get('settingsSha256') != job.get('settingsSha256'):
        raise ValueError('Native region assignment identity changed')
    if [r['name'] for r in manifest['regions']] != names_for(job) or sum(r['cells'] for r in manifest['regions']) != manifest['cells'] or not 0 < manifest['cells'] <= job['maxCells']:
        raise ValueError('Native candidate region inventory or cell budget changed')
    by_region = {}
    for region in manifest['regions']:
        name = region['name']
        mesh = case / 'constant' / name / 'polyMesh'
        nf, ni = list_count(mesh / 'faces'), list_count(mesh / 'neighbour')
        if list_count(mesh / 'owner') != nf:
            raise ValueError('Native owner and face counts disagree')
        if list_count(mesh / 'cellRegionAddressing') != region['cells']:
            raise ValueError('Actual native region cell count differs from the material assignment')
        patches = native_boundary(mesh / 'boundary')
        next_face = ni
        for patch in patches:
            if patch['first'] != next_face:
                raise ValueError('Native boundary face ranges are not contiguous')
            next_face += patch['faces']
        if next_face != nf:
            raise ValueError('Native patches do not cover all boundary faces')
        fingerprints = addressing_fingerprints(mesh / 'faceRegionAddressing', patches, nf)
        for patch in patches:
            if patch['name'] in fingerprints:
                patch['faceIdentitySha256'] = fingerprints[patch['name']]
        region.update(points=list_count(mesh / 'points'), faces=nf, internalFaces=ni, patches=patches)
        by_region[name] = region
        for dictionary in ('fvSchemes', 'fvSolution'):
            target = case / 'system' / name / dictionary
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text((case / 'system' / dictionary).read_text())
    external_names = {side: side.lower() for side in ('xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax')}
    external_names.update({p['side']: p['name'] for p in job.get('patches', []) if p.get('kind') == 'domainFace'})
    expected_external = set(external_names.values())
    for region in manifest['regions']:
        external = {p['name'] for p in region['patches'] if not p.get('neighbour') and p['faces']}
        if external != (expected_external if region['kind'] == 'fluid' else set()):
            raise ValueError('Native exterior patch inventory differs from the enclosure')
    for name, region in by_region.items():
        for patch in region['patches']:
            other = patch.get('neighbour')
            if not other or patch['faces'] == 0:
                continue
            peer = next((p for p in by_region[other]['patches'] if p['name'] == patch['samplePatch']), None)
            if peer is None or peer.get('neighbour') != name or peer.get('samplePatch') != patch['name'] or peer['faces'] != patch['faces'] or peer.get('faceIdentitySha256') != patch['faceIdentitySha256']:
                raise ValueError('Native region contact addressing is not reciprocal')
    solids = [r['name'] for r in manifest['regions'] if r['kind'] == 'solid']
    fluid = [r['name'] for r in manifest['regions'] if r['kind'] == 'fluid']
    write_dictionary(case / 'constant/regionProperties', 'regions (fluid (' + ' '.join(fluid) + ') solid (' + ' '.join(solids) + '));')
    manifest.update(meshWritten=True, strictChecksComplete=False)
    (case / 'candidate-mesh.json').write_text(json.dumps(manifest, indent=2))
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', choices=('base', 'select-refine', 'assign-zones', 'inherit-zones', 'finalize'))
    parser.add_argument('--job', type=Path, required=True)
    parser.add_argument('--case', type=Path, required=True)
    parser.add_argument('--geometry', type=Path)
    parser.add_argument('--volumes', type=Path)
    parser.add_argument('--source-grid', type=Path)
    parser.add_argument('--source-report', type=Path)
    parser.add_argument('--cad-labels', type=Path)
    parser.add_argument('--cad-report', type=Path)
    parser.add_argument('--material-report', type=Path)
    parser.add_argument('--inherited-labels', type=Path)
    parser.add_argument('--parent-assignment', type=Path)
    parser.add_argument('--parent-labels', type=Path)
    parser.add_argument('--refinement-log', type=Path)
    parser.add_argument('--spacing-mm', type=float)
    parser.add_argument('--growth', type=float, default=1.25)
    parser.add_argument('--max-aspect', type=float, default=8.)
    parser.add_argument('--target-mm', type=float)
    parser.add_argument('--band-mm', type=float)
    args = parser.parse_args()
    required = {'base': ('spacing_mm',), 'select-refine': ('geometry', 'source_grid', 'source_report', 'target_mm', 'band_mm'),
                'assign-zones': ('geometry', 'volumes', 'source_grid', 'source_report'),
                'inherit-zones': ('geometry', 'volumes', 'inherited_labels', 'material_report', 'parent_assignment', 'parent_labels', 'refinement_log'), 'finalize': ()}
    missing = [name.replace('_', '-') for name in required[args.stage] if getattr(args, name) is None]
    if missing:
        parser.error('Missing stage arguments: ' + ', '.join('--' + name for name in missing))
    job = json.loads(args.job.read_text())
    if args.stage == 'base':
        result = create_base(job, args.case, args.spacing_mm, args.growth, args.max_aspect)
    elif args.stage == 'select-refine':
        result = select_refine(job, args.case, args.geometry, args.source_grid, args.source_report, args.target_mm, args.band_mm)
    elif args.stage == 'assign-zones':
        result = assign_zones(job, args.case, args.geometry, args.volumes, args.source_grid, args.source_report, args.cad_labels, args.cad_report, args.material_report)
    elif args.stage == 'inherit-zones':
        result = inherit_zones(job, args.case, args.geometry, args.volumes, args.inherited_labels, args.material_report, args.parent_assignment, args.parent_labels, args.refinement_log)
    else:
        result = finalize(job, args.case)
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    main()
