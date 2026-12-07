"""Bounded, face-complete display skins for an independently stored native pair."""
import hashlib
import json
from pathlib import Path

MAX_PREVIEW_BYTES = 12 * 1024 * 1024
DISPLAY_LEVELS = ((.1, .35), (.25, .5), (.5, .65), (1., .85), (2., 1.))


class PairedPreviewError(ValueError):
    pass


def preview(shapes, names, source, path, *, max_bytes=MAX_PREVIEW_BYTES, levels=DISPLAY_LEVELS):
    from OCP.BRep import BRep_Tool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS
    from assembly_step import subshapes

    def skin(shape, name, deflection, angle, count):
        # A cached finer triangulation would defeat coarsening. This only drops
        # display data on private in-memory shapes; the saved native BREP stays intact.
        BRepTools.Clean_s(shape)
        mesher = BRepMesh_IncrementalMesh(shape, deflection, False, angle, False)
        positions, indices, missing = [], [], []
        faces = subshapes(shape, TopAbs_FACE)
        for face_index, item in enumerate(faces, 1):
            face, location = TopoDS.Face(item), TopLoc_Location()
            tri = BRep_Tool.Triangulation_s(face, location)
            if tri is None or not tri.NbTriangles():
                missing.append(face_index)
                continue
            # Every emitted number needs at least one character and a separator.
            # Stop oversized levels before allocating unbounded coordinate lists.
            count[0] += 3 * tri.NbNodes() + 3 * tri.NbTriangles()
            if 2 * count[0] > max_bytes:
                raise PairedPreviewError('Display numeric inventory already exceeds the preview byte budget.')
            offset = len(positions)//3
            for i in range(1, tri.NbNodes()+1):
                positions.extend(tri.Node(i).Transformed(location.Transformation()).Coord())
            for i in range(1, tri.NbTriangles()+1):
                nodes = list(tri.Triangle(i).Get())
                if face.Orientation() == TopAbs_REVERSED:
                    nodes[1], nodes[2] = nodes[2], nodes[1]
                indices.extend(offset+n-1 for n in nodes)
        return ({'region': name, 'positions': positions, 'indices': indices},
                {'region': name, 'faces': len(faces), 'coveredFaces': len(faces)-len(missing),
                 'missingFaceIndices': missing, 'mesherDone': mesher.IsDone()})

    attempts = []
    for deflection, angle in levels:
        count = [0]
        attempt = {'deflectionMm': deflection, 'angleRad': angle}
        attempts.append(attempt)
        try:
            candidate = [skin(s, n, deflection, angle, count) for s, n in zip(shapes, names)]
            original = [skin(s, n, deflection, angle, count) for s, n in zip(source, names)]
            coverage = {'candidate': [row[1] for row in candidate], 'source': [row[1] for row in original]}
            attempt['faceCoverage'] = coverage
            if any(row['missingFaceIndices'] or not row['faces'] or not row['mesherDone']
                   for rows in coverage.values() for row in rows):
                raise PairedPreviewError('The display tessellation did not cover every native face.')
            payload = {'schemaVersion': 1, 'units': 'mm', 'coordinateFrame': 'source', 'displayOnly': True,
                       'sourceDeflectionMm': deflection, 'faceCoverage': coverage,
                       'regions': [row[0] for row in candidate], 'sourceRegions': [row[0] for row in original]}
            if len(attempts) > 1:
                payload['sourceWarnings'] = [f'Display deflection is {deflection:g} mm to keep every face within the preview size limit; native geometry is unchanged.']
            encoded = json.dumps(payload, separators=(',', ':'), allow_nan=False).encode('utf8')
            attempt['bytes'] = len(encoded)
            if len(encoded) > max_bytes:
                raise PairedPreviewError(f'Display JSON has {len(encoded)} bytes; the limit is {max_bytes}.')
            Path(path).write_bytes(encoded)
            return {'path': str(path), 'sha256': hashlib.sha256(encoded).hexdigest(), 'bytes': len(encoded),
                    'faceCoverageComplete': True, 'deflectionMm': deflection, 'attempts': attempts}
        except (ValueError, RuntimeError) as error:
            attempt['reason'] = str(error)
    raise PairedPreviewError(f'No face-complete paired display fits the {max_bytes}-byte preview limit. Attempts: '
                             + json.dumps(attempts, separators=(',', ':')))
