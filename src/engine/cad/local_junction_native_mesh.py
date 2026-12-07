"""Read candidate-only Cartesian native skins for fitted geometry evidence."""
import json
import math
from pathlib import Path
import re
import numpy as np
from local_junction_contract import digest

POINT = re.compile(r'^\(([-+.\deE]+)\s+([-+.\deE]+)\s+([-+.\deE]+)\)$', re.M)
FACE = re.compile(r'^4\((\d+)\s+(\d+)\s+(\d+)\s+(\d+)\)$', re.M)


def points(path):
    text = path.read_text()
    return text, np.asarray(POINT.findall(text), dtype=float)


def fit_points(case, names, field_mm, axes_mm):
    reports = []
    steps = np.asarray([axis[1]-axis[0] for axis in axes_mm])
    lower = np.asarray([axis[0] for axis in axes_mm])
    for name in names:
        path = case/'constant'/name/'polyMesh/points'
        text, vertices = points(path)
        before = digest(path)
        indices = np.rint((vertices*1000-lower)/steps).astype(int)
        reconstructed = lower+indices*steps
        if np.max(abs(vertices*1000-reconstructed)) > 1e-7:
            raise ValueError('A native candidate vertex left its source structured-grid identity.')
        target = field_mm[tuple(indices.T)]*.001
        maximum = float(abs(target-vertices[:, 0]).max()*1000)
        vertices[:, 0] = target
        iterator = iter(vertices)
        path.write_text(POINT.sub(lambda _: '('+' '.join(format(v, '.17g') for v in next(iterator))+')', text))
        reports.append({'region': name, 'beforePointsSha256': before, 'afterPointsSha256': digest(path),
                        'points': len(vertices), 'maximumDisplacementMm': maximum})
    return reports


def skin_metrics(case, names, origin, preview_path):
    result, quads = {}, []
    for name in names:
        folder = case/'constant'/name/'polyMesh'
        _, vertices = points(folder/'points')
        faces = np.asarray(FACE.findall((folder/'faces').read_text()), dtype=int)
        boundary = (folder/'boundary').read_text()
        patches = re.findall(r'(\w+)\s*\{([^{}]*)\}', boundary)
        areas, signed_volume = {}, 0.
        for patch, body in patches:
            count = re.search(r'nFaces\s+(\d+)', body)
            start = re.search(r'startFace\s+(\d+)', body)
            if not count or not start:
                continue
            first, n = int(start[1]), int(count[1])
            polygons = vertices[faces[first:first+n]]
            # Use the same face-centre fan as the native polyhedral skin.
            center = polygons.mean(axis=1)
            area, volume = np.zeros(n), np.zeros(n)
            for i in range(4):
                a, b = polygons[:, i], polygons[:, (i+1) % 4]
                area += np.linalg.norm(np.cross(a-center, b-center), axis=1)/2
                volume += np.einsum('ij,ij->i', center, np.cross(a, b))/6
            areas[patch] = float(area.sum()*1e6)
            signed_volume += float(volume.sum()*1e9)
            quads.extend((name, polygon*1000+origin) for polygon in polygons)
        result[name] = {'volumeMm3': signed_volume, 'patchAreasMm2': areas}
    stride = max(1, math.ceil(len(quads)*2/30000))
    rows = {name: {'region': name, 'positions': [], 'indices': []} for name in names}
    for name, polygon in quads[::stride]:
        row = rows[name]
        start = len(row['positions'])//3
        row['positions'].extend(float(v) for point in polygon for v in point)
        row['indices'].extend([start, start+1, start+2, start, start+2, start+3])
    preview_path.write_text(json.dumps({'schemaVersion': 1, 'units': 'mm', 'coordinateFrame': 'source',
        'approximation': True, 'displayOnly': True, 'sampleStride': stride, 'regions': list(rows.values())}, separators=(',', ':')))
    return result, {'path': str(preview_path), 'sha256': digest(preview_path),
                    'triangles': sum(len(row['indices'])//3 for row in rows.values()), 'sampleStride': stride}
