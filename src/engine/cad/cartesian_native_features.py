"""Source-derived plane alignment and measured worst-solid local refinement.

Local work is selected from actual native SI volumes and original-CAD labels.
Mapped Cartesian bounds guide cell selection, never final fidelity evidence.
"""
import argparse
import json
import math
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cartesian_sample import np, solid_inventory
from cartesian_verified_source import digest, verified_source
from cartesian_native_adapter import names_for, native_geometry
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.GeomAbs import GeomAbs_Plane
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS


def source_features(job):
    work, origin = verified_source(job)
    cache = work/'native-source-features.json'
    if cache.exists():
        saved = json.loads(cache.read_text())
        if saved.get('extractionVersion') == 1 and saved['sourceHash'] == job['sourceHash'] and saved['brepSha256'] == origin['brepSha256'] and saved['bodyOrderSha256'] == origin['inventorySha256'] and saved.get('assignments') == job['bodies']:
            return saved
    shapes, bounds, volumes = solid_inventory(work)
    bodies = []
    for assigned in job['bodies']:
        index, region = assigned['index'], assigned['region']
        b = bounds[index]
        areas = np.zeros((3, 2))
        explorer = TopExp_Explorer(shapes[index], TopAbs_FACE)
        while explorer.More():
            face = TopoDS.Face(explorer.Current())
            surface = BRepAdaptor_Surface(face, False)
            if surface.GetType() == GeomAbs_Plane:
                plane = surface.Plane()
                normal = np.asarray(plane.Axis().Direction().Coord())
                axis = int(np.argmax(np.abs(normal)))
                off_axis = normal.copy()
                off_axis[axis] = 0
                if np.linalg.norm(off_axis) <= 1e-10:
                    value = plane.Location().Coord()[axis]
                    for side in range(2):
                        if abs(value-b[axis+3*side]) <= 1e-6:
                            prop = GProp_GProps()
                            BRepGProp.SurfaceProperties_s(face, prop)
                            areas[axis, side] += prop.Mass()
            explorer.Next()
        bodies.append(dict(index=index, region=region, boundsMm=b.tolist(), cadMm3=volumes[index],
                           opposedFlatCaps=[dict(axis=axis, planesMm=[float(b[axis]), float(b[axis+3])],
                                                 areasMm2=areas[axis].tolist()) for axis in range(3) if (areas[axis] > 0).all()]))
    report = dict(schemaVersion=1, extractionVersion=1, sourceHash=job['sourceHash'], brepSha256=origin['brepSha256'], bodyOrderSha256=origin['inventorySha256'], assignments=job['bodies'], bodies=bodies)
    temporary = cache.with_name(cache.name+f'.{os.getpid()}.tmp')
    temporary.write_text(json.dumps(report, indent=2))
    temporary.replace(cache)
    return report


def axis_maps(planes, features, spacing, min_stretch=.5, max_stretch=1.5, guard_intervals=8):
    """Build deterministic bounded maps; conflicting source caps are skipped."""
    outputs, accepted, skipped = [], [], []
    for axis in range(3):
        native = planes[axis]
        anchors = {float(native[0]): float(native[0]), float(native[-1]): float(native[-1])}
        pending = []
        for body in features['bodies']:
            for cap in body['opposedFlatCaps']:
                if cap['axis'] != axis or cap['planesMm'][1]-cap['planesMm'][0] >= 4*spacing:
                    continue
                feature = dict(index=body['index'], region=body['region'], **cap)
                lo, hi = [int(np.argmin(abs(native-v))) for v in cap['planesMm']]
                reason = None
                if lo == hi or lo == 0 or hi == len(native)-1:
                    reason = 'No distinct interior native planes for both source caps'
                elif max(abs(native[lo]-cap['planesMm'][0]), abs(native[hi]-cap['planesMm'][1])) > spacing*.5+1e-7:
                    reason = 'Source cap displacement exceeds half the nominal spacing'
                else:
                    lower, upper = max(0, lo-guard_intervals), min(len(native)-1, hi+guard_intervals)
                    rows = [(float(native[lower]), float(native[lower])), (float(native[lo]), cap['planesMm'][0]),
                            (float(native[hi]), cap['planesMm'][1]), (float(native[upper]), float(native[upper]))]
                    slopes = np.diff([r[1] for r in rows])/np.diff([r[0] for r in rows])
                    if not np.isfinite(slopes).all() or slopes.min() < min_stretch or slopes.max() > max_stretch:
                        reason = 'Source feature map exceeds the declared monotone stretch bounds'
                    else:
                        pending.append((feature, rows))
                if reason:
                    skipped.append(dict(**feature, reason=reason))
        conflict = False
        for feature, rows in pending:
            for start, end in rows:
                if start in anchors and abs(anchors[start]-end) > 1e-7:
                    conflict = True
                anchors[start] = end
        ordered = sorted(anchors.items())
        slopes = np.diff([r[1] for r in ordered])/np.diff([r[0] for r in ordered])
        if conflict or not np.isfinite(slopes).all() or slopes.min() < min_stretch or slopes.max() > max_stretch:
            skipped.extend(dict(**feature, reason='Conflicting or incompatible source plane maps on this axis') for feature, _ in pending)
            ordered = [(float(native[0]), float(native[0])), (float(native[-1]), float(native[-1]))]
            slopes = np.ones(1)
        else:
            accepted.extend(dict(**feature, anchorsMm=rows) for feature, rows in pending)
        outputs.append(dict(axis=axis, anchorsMm=ordered, minStretch=float(slopes.min()), maxStretch=float(slopes.max())))
    return outputs, accepted, skipped


def alignment_plan(job, geometry_path, spacing, output, map_path):
    if not math.isfinite(spacing) or spacing <= 0:
        raise ValueError('Positive finite native spacing required')
    geometry = native_geometry(geometry_path, job['maxCells'])
    source = source_features(job)
    box = np.asarray([job['enclosure'][k] for k in ('min', 'max')])*1000
    for first in range(0, len(geometry), 100000):
        chunk = geometry[first:first+100000]
        if not np.isfinite(chunk).all() or not (chunk[:, 6:9] > chunk[:, 3:6]).all():
            raise ValueError('Native geometry must contain finite, positive Cartesian cell bounds')
    planes = []
    for axis in range(3):
        p = np.unique(np.round(np.r_[geometry[:, axis+3], geometry[:, axis+6]], 9))
        if not np.isfinite(p).all() or abs(p[0]-box[0, axis]) > 1e-6 or abs(p[-1]-box[1, axis]) > 1e-6:
            raise ValueError('Native grid planes do not match the verified enclosure')
        p[0], p[-1] = box[:, axis]
        planes.append(p)
    axes, accepted, skipped = axis_maps(planes, source, spacing)
    with map_path.open('w') as stream:
        for axis in axes:
            stream.write(f'{axis["axis"]} {len(axis["anchorsMm"])}\n')
            np.savetxt(stream, axis['anchorsMm'], fmt='%.17g %.17g')
    report = dict(schemaVersion=1, sourceHash=job['sourceHash'], bodyOrderSha256=source['bodyOrderSha256'],
                  nativeInputGeometrySha256=digest(geometry_path), nativeCells=len(geometry), mapSha256=digest(map_path),
                  axes=axes, acceptedFeatures=accepted, skippedFeatures=skipped, nominalSpacingMm=spacing,
                  minAllowedStretch=.5, maxAllowedStretch=1.5, maxCapDisplacementMm=spacing*.5,
                  geometryAccepted=False, purpose='Native background plane alignment; source CAD is unchanged')
    output.write_text(json.dumps(report, indent=2))
    return report


def mapped_bounds(cells, plan):
    lower, upper = np.empty((len(cells), 3)), np.empty((len(cells), 3))
    for axis in range(3):
        anchors = np.asarray(plan['axes'][axis]['anchorsMm'])
        lower[:, axis] = np.interp(cells[:, axis+3], anchors[:, 0], anchors[:, 1])
        upper[:, axis] = np.interp(cells[:, axis+6], anchors[:, 0], anchors[:, 1])
    return lower, upper


def local_plan(job, geometry_path, volume_path, labels_path, assignment_path, spacing, output, threshold=.05):
    if not math.isfinite(spacing) or spacing <= 0 or not math.isfinite(threshold) or threshold < 0:
        raise ValueError('Invalid nominal spacing or local refinement trigger')
    geometry = native_geometry(geometry_path, job['maxCells'])
    measured = json.loads(assignment_path.read_text())
    names = names_for(job)
    cad_evidence = measured.get('cadClassificationEvidence', {})
    if measured.get('sourceHash') != job['sourceHash'] or measured.get('classificationMethod') != 'original-CAD-native-cell-centroid' or [r['name'] for r in measured['regions']] != names:
        raise ValueError('Local refinement requires a complete original-CAD native assignment')
    if (cad_evidence.get('sourceHash', cad_evidence.get('sourceSha256')) != job['sourceHash'] or cad_evidence.get('cells') != len(geometry)
            or cad_evidence.get('regionNames') != names or cad_evidence.get('geometrySha256') != digest(geometry_path)
            or measured['labelSha256'] != digest(labels_path) or cad_evidence.get('labelsSha256') != digest(labels_path)):
        raise ValueError('Measured original-CAD labels are not bound to these native centres')
    labels = np.memmap(labels_path, dtype=np.uint8, mode='r')
    volumes = np.memmap(volume_path, dtype='<f8', mode='r')
    if len(labels) != len(geometry) or len(volumes) != len(geometry) or labels.max() >= len(names) or not np.isfinite(volumes).all() or not (volumes > 0).all():
        raise ValueError('Invalid measured native labels or actual SI volumes')
    if measured.get('nativeVolumesSha256') and measured['nativeVolumesSha256'] != digest(volume_path):
        raise ValueError('Native SI volume bytes differ from their assignment evidence')
    volume = np.bincount(labels, weights=volumes, minlength=len(names))*1e9
    source = source_features(job)
    if cad_evidence.get('bodyOrderSha256') != source['bodyOrderSha256']:
        raise ValueError('Original-CAD body order changed before local refinement')
    cad = {name: sum(b['cadMm3'] for b in source['bodies'] if b['region'] == name) for name in names[1:]}
    for i, row in enumerate(measured['regions']):
        if not math.isclose(row['nativeMm3'], volume[i], rel_tol=1e-8, abs_tol=1e-6):
            raise ValueError('Recorded native volume differs from the actual weighted SI cells')
    rows = [dict(region=name, nativeMm3=float(volume[i]), cadMm3=cad[name], relative=float(volume[i]/cad[name]-1)) for i, name in enumerate(names[1:], 1)]
    worst = max(rows, key=lambda r: abs(r['relative']))
    selected = worst['region'] if abs(worst['relative']) > threshold else None
    boxes = [[(np.asarray(b['boundsMm'][:3])-spacing).tolist(), (np.asarray(b['boundsMm'][3:])+spacing).tolist()]
             for b in source['bodies'] if b['region'] == selected]
    report = dict(schemaVersion=1, sourceHash=job['sourceHash'], selectedRegion=selected, regions=rows, boxesMm=boxes,
                  targetWidthMm=spacing/4, haloMm=spacing, selectionErrorThreshold=threshold,
                  nativeAssignmentSha256=digest(assignment_path), nativeGeometrySha256=digest(geometry_path),
                  nativeVolumesSha256=digest(volume_path), originalCadLabelsSha256=digest(labels_path),
                  method='Measured original-CAD native-volume error selects one region for bounded refinement',
                  geometryAccepted=False, actualNativeFidelityMeasured=True)
    output.write_text(json.dumps(report, indent=2))
    return report


def select_local(job, case, geometry_path, alignment_path, local_path):
    geometry = native_geometry(geometry_path, job['maxCells'])
    alignment = json.loads(alignment_path.read_text())
    local = json.loads(local_path.read_text())
    if alignment['sourceHash'] != job['sourceHash'] or local['sourceHash'] != job['sourceHash'] or alignment['nativeInputGeometrySha256'] != digest(geometry_path):
        raise ValueError('Local refinement is not bound to this source and current native geometry')
    boxes = np.asarray(local['boxesMm'], dtype=float)
    if not math.isfinite(local['targetWidthMm']) or local['targetWidthMm'] <= 0 or (len(boxes) and (boxes.shape[1:] != (2, 3) or not np.isfinite(boxes).all() or not (boxes[:, 1] > boxes[:, 0]).all())):
        raise ValueError('Invalid local source bounds or target cell width')
    selected = []
    widest = 0.
    for first in range(0, len(geometry), 100000):
        lower, upper = mapped_bounds(geometry[first:first+100000], alignment)
        pick = np.zeros(len(lower), dtype=bool)
        for lo, hi in local['boxesMm']:
            pick |= (upper >= lo).all(axis=1) & (lower <= hi).all(axis=1)
        widths = (upper-lower).max(axis=1)
        pick &= widths > local['targetWidthMm']*(1+1e-8)
        if pick.any():
            widest = max(widest, float(widths[pick].max()))
            selected.append(np.flatnonzero(pick)+first)
    selected = np.concatenate(selected) if selected else np.empty(0, dtype=np.int64)
    if len(geometry)+7*len(selected) > job['maxCells']:
        raise ValueError('Requested local refinement already exceeds the hard budget before native 2:1 closure')
    sets = case/'constant/polyMesh/sets'
    sets.mkdir(parents=True, exist_ok=True)
    with (sets/'cadLocalRequested').open('w') as stream:
        stream.write('FoamFile {version 2.0; format ascii; class cellSet; object cadLocalRequested;}\n'+str(len(selected))+'\n(\n')
        np.savetxt(stream, selected, fmt='%d')
        stream.write(')\n')
    report = dict(schemaVersion=1, sourceHash=job['sourceHash'], selectedRegion=local['selectedRegion'], nativeCells=len(geometry),
                  requestedCells=len(selected), targetWidthMm=local['targetWidthMm'], widestSelectedMappedWidthMm=widest,
                  nativeInputGeometrySha256=digest(geometry_path), geometryAccepted=False)
    (case/'native-local-selection.json').write_text(json.dumps(report, indent=2))
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', choices=('alignment', 'local-plan', 'select-local'))
    parser.add_argument('--job', type=Path, required=True)
    parser.add_argument('--geometry', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--map-file', type=Path)
    parser.add_argument('--alignment-plan', type=Path)
    parser.add_argument('--local-plan', type=Path)
    parser.add_argument('--assignment', type=Path)
    parser.add_argument('--volumes', type=Path)
    parser.add_argument('--cad-labels', type=Path)
    parser.add_argument('--case', type=Path)
    parser.add_argument('--spacing-mm', type=float)
    args = parser.parse_args()
    required = {'alignment': ('spacing_mm', 'output', 'map_file'),
                'local-plan': ('assignment', 'volumes', 'cad_labels', 'spacing_mm', 'output'),
                'select-local': ('alignment_plan', 'local_plan', 'case')}
    missing = [name for name in required[args.stage] if getattr(args, name) is None]
    if missing:
        parser.error('Missing arguments: '+', '.join('--'+name.replace('_', '-') for name in missing))
    job = json.loads(args.job.read_text())
    if args.stage == 'alignment':
        result = alignment_plan(job, args.geometry, args.spacing_mm, args.output, args.map_file)
    elif args.stage == 'local-plan':
        result = local_plan(job, args.geometry, args.volumes, args.cad_labels, args.assignment, args.spacing_mm, args.output)
    else:
        result = select_local(job, args.case, args.geometry, args.alignment_plan, args.local_plan)
    print(json.dumps({k: v for k, v in result.items() if k not in ('regions', 'axes', 'acceptedFeatures', 'skippedFeatures')}), flush=True)
