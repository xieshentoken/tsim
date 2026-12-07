"""CLI: native_neighbor_transition.py <job.json>.

Creates an isolated native neighbour transition and joined CASE. It never
changes the source CASE or authorizes adoption of unexamined outer seams.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys

for key in ('THERMAL_NUMERIC_PYTHON_DIR', 'THERMAL_OCP_PYTHON_DIR'):
    if os.environ.get(key):
        sys.path.insert(0, os.environ[key])
import numpy as np
from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.TopoDS import TopoDS_Shape

from local_junction_contract import digest
from local_junction_native import check
from native_neighbor_transition_geometry import build
from native_neighbor_transition_mesh import read, write, parent_preservation, merge_parent_nodes
from native_neighbor_transition_source import uniform_box


def evidence(value, label):
    if not isinstance(value, dict) or set(value) != {'file', 'sha256'} or not isinstance(value.get('file'), str) or not re.fullmatch(r'[a-f0-9]{64}', value.get('sha256', '')):
        raise ValueError(f'{label} needs an absolute file and SHA-256 identity.')
    path = Path(value['file'])
    if not path.is_absolute() or not path.is_file() or digest(path) != value['sha256']:
        raise ValueError(f'{label} identity does not match its current file.')
    return path


def run(job):
    fields = {'schemaVersion', 'candidateDir', 'sourceStep', 'sourceFreezeReceipt', 'parentMesh',
              'parentReceipt', 'parentMaterialAudit', 'nativeCellEvidence', 'nativeCellIndex',
              'regionName', 'sourceBodyIndex', 'sharedNativeFace', 'extrusionAxis', 'fitAxis',
              'direction', 'layerDepthsMm'}
    if not isinstance(job, dict) or not fields <= set(job) or set(job)-fields-{'fitBothSides'}:
        raise ValueError('The native neighbour job must match native_neighbor_transition.schema.json exactly.')
    if type(job.get('schemaVersion')) is not int or job['schemaVersion'] != 1:
        raise ValueError('Unsupported native neighbour transition schema.')
    output = Path(job['candidateDir'])
    if not output.is_absolute() or output.exists():
        raise ValueError('candidateDir must be a new absolute directory.')
    freeze_path = evidence(job['sourceFreezeReceipt'], 'Source freeze receipt')
    freeze = json.loads(freeze_path.read_text())
    step = evidence(job['sourceStep'], 'Original source STEP')
    brep = freeze_path.parent/'source.brep'
    if (not step.is_absolute() or digest(step) != freeze['sourceSha256'] or
            digest(brep) != freeze['sourceBrepSha256']):
        raise ValueError('The source STEP/frozen BREP identity changed.')
    parent_file = evidence(job['parentMesh'], 'Parent mesh')
    parent_receipt_file = evidence(job['parentReceipt'], 'Parent candidate receipt')
    parent_receipt = json.loads(parent_receipt_file.read_text())
    chained = parent_receipt.get('method') == 'native-same-material-neighbor-layer-transition'
    parent_mesh_sha = parent_receipt.get('candidate', {}).get('mesh', {}).get('sha256') if chained else parent_receipt.get('meshSha256')
    parent_step_sha = parent_receipt.get('source', {}).get('stepSha256') if chained else parent_receipt.get('sourceStepSha256')
    parent_brep_sha = parent_receipt.get('source', {}).get('brepSha256') if chained else parent_receipt.get('sourceBrepSha256')
    parent_native = parent_receipt.get('nativeStrict', {}).get('joined', {}) if chained else parent_receipt.get('nativeStrict', {})
    if (parent_mesh_sha != job['parentMesh']['sha256'] or parent_step_sha != freeze['sourceSha256'] or
            parent_brep_sha != freeze['sourceBrepSha256'] or parent_native.get('status') != 'passed'):
        raise ValueError('The parent candidate needs matching source identity and actual native strict acceptance.')
    audit_file = evidence(job['parentMaterialAudit'], 'Parent material audit')
    audit = json.loads(audit_file.read_text())
    if audit.get('method') == 'native-same-material-neighbor-layer-transition':
        if (audit.get('candidate', {}).get('mesh', {}).get('sha256') != parent_mesh_sha or
                audit.get('source', {}).get('brepSha256') != freeze['sourceBrepSha256'] or
                not audit.get('materialCoverage', {}).get('passed') or
                audit.get('nativeStrict', {}).get('joined', {}).get('status') != 'passed'):
            raise ValueError('The chained parent lacks complete source material coverage.')
        proof = audit['sourceOwnership']
        proof_file = evidence({'file': proof['path'], 'sha256': proof['sha256']}, 'Chained uniform source proof')
        if not json.loads(proof_file.read_text()).get('passed'):
            raise ValueError('The chained uniform source proof failed.')
    else:
        matches = [row for row in audit.get('cases', {}).values() if row.get('meshSha256') == job['parentMesh']['sha256']]
        if (audit.get('sourceBrepSha256') != freeze['sourceBrepSha256'] or len(matches) != 1 or
                not matches[0].get('passed') or not matches[0].get('complete')):
            raise ValueError('The parent mesh needs a complete matching original-CAD material audit.')
    native_file = evidence(job['nativeCellEvidence'], 'Native cell evidence')
    native_document = json.loads(native_file.read_text())
    region = job['regionName']
    if not isinstance(region, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', region) or native_document.get('region') != region:
        raise ValueError('The native cell evidence and transition material region must match.')
    body_index = job.get('sourceBodyIndex')
    if (region == 'air') != (body_index is None):
        raise ValueError('Explicit air requires a null source body; a solid requires its native source body index.')
    if body_index is not None:
        assignments = [row for row in freeze.get('sourceAssignments', []) if body_index in row.get('indices', [])]
        if len(assignments) != 1 or assignments[0].get('region') != region:
            raise ValueError('The requested body/region does not match the frozen source assignment.')
    if isinstance(job['nativeCellIndex'], bool) or not isinstance(job['nativeCellIndex'], int):
        raise ValueError('A native cell integer identity is required.')
    if (job['nativeCellIndex'] < 0 or isinstance(job['sharedNativeFace'], bool) or
            not isinstance(job['sharedNativeFace'], int) or job['sharedNativeFace'] < 0):
        raise ValueError('Native cell and face identities must be nonnegative integer indices.')
    cells = [cell for cell in native_document.get('cells', []) if cell.get('cell') == job['nativeCellIndex']]
    if len(cells) != 1 or cells[0].get('pointInCell') is not True:
        raise ValueError('The actual native cell must be uniquely present with native pointInCell evidence.')
    origin = np.asarray(parent_receipt['candidate']['originMm'] if chained else parent_receipt['originMm'], dtype=float)
    if origin.shape != (3,) or not np.all(np.isfinite(origin)):
        raise ValueError('The source-bound parent origin is invalid.')
    selected = [f for f in cells[0]['faces'] if f['face'] == job['sharedNativeFace']]
    if len(selected) != 1:
        raise ValueError('The actual shared native face was not found.')
    axis, fit = job['extrusionAxis'], job['fitAxis']
    if isinstance(axis, bool) or isinstance(fit, bool) or axis not in (0, 1, 2) or fit not in (0, 1, 2) or axis == fit:
        raise ValueError('Distinct extrusion and fit axis integers are required.')
    shared_polygon = np.asarray(selected[0]['verticesMm'], dtype=float)
    plane = float(shared_polygon[0, axis])
    low, high = shared_polygon.min(axis=0), shared_polygon.max(axis=0)
    transverse = [d for d in range(3) if d != axis]
    names, nodes, elements = read(parent_file)
    # This finite route only extends an exposed global half-space. It must not
    # insert a new host through an unexamined part of the existing parent mesh.
    parent_world_axis = np.asarray([point[axis]*1000+origin[axis] for point in nodes.values()])
    if np.max(job['direction']*(parent_world_axis-plane)) > 1e-6:
        raise ValueError('The host is not outside a complete parent half-space; a general local collision/graft proof is required.')
    material_tags = [int(re.fullmatch(r'3\s+(\d+)\s+"'+re.escape(region)+r'"', name)[1]) for name in names if re.fullmatch(r'3\s+(\d+)\s+"'+re.escape(region)+r'"', name)]
    if len(material_tags) != 1:
        raise ValueError('The selected material is not uniquely named in the parent MSH.')
    shared_elements, shared_quads = [], []
    for kind, tags, ids in elements:
        if kind != 3:
            continue
        points = np.asarray([nodes[n] for n in ids])*1000+origin
        if (np.max(np.abs(points[:, axis]-plane)) <= 1e-6 and
                all(np.all(points[:, d] >= low[d]-1e-6) and np.all(points[:, d] <= high[d]+1e-6) for d in transverse)):
            shared_elements.append((kind, tags, ids))
            shared_quads.append(points.tolist())
    shared_keys = {tuple(sorted(ids)) for _, _, ids in shared_elements}
    actual_owners = {key: [] for key in shared_keys}
    face_offsets = ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7))
    for kind, tags, ids in elements:
        if kind == 5:
            for offsets in face_offsets:
                key = tuple(sorted(ids[i] for i in offsets))
                if key in actual_owners:
                    actual_owners[key].append(tags[0])
    if not actual_owners or any(owners != material_tags for owners in actual_owners.values()):
        raise ValueError('The complete selected shared skin must be an external face of the requested parent material.')
    transition = build(cells[0], job['sharedNativeFace'], shared_quads, axis, fit, job['direction'], job['layerDepthsMm'], fit_both_sides=job.get('fitBothSides', False))
    bounds = transition['hostBoundsMm']
    # Expand the source proof to cover all interpolation vertices and numerical
    # plane normalization. Hexes and boundary fans stay in their convex box.
    generated_world = np.asarray(transition['nodesMm'])
    bounds = [*(np.minimum(generated_world.min(axis=0), bounds[:3])-1e-8),
              *(np.maximum(generated_world.max(axis=0), bounds[3:])+1e-8)]
    source = TopoDS_Shape()
    if not BRepTools.Read_s(source, str(brep), BRep_Builder()):
        raise ValueError('The source-bound original BREP could not be read.')
    ownership = uniform_box(source, bounds, job.get('sourceBodyIndex'))
    if not ownership['passed']:
        raise ValueError('A same-material transition is not valid here: '+' '.join(ownership['blockers']))
    output.mkdir(parents=True)
    (output/'job.json').write_text(json.dumps(job, indent=2))
    (output/'source-ownership.json').write_text(json.dumps(ownership, indent=2))
    boundary_tag = shared_elements[0][1][0]
    if any(tags[0] != boundary_tag for _, tags, _ in shared_elements):
        raise ValueError('The fixed interface must have one isolated exterior patch label.')
    generated_nodes = {i+1: tuple((point-origin)/1000) for i, point in enumerate(generated_world)}
    neighbor_elements = [(3, [boundary_tag, 1], [n+1 for n in face]) for face in transition['boundaryQuads']]
    neighbor_elements += [(5, [material_tags[0], 1], [n+1 for n in cell]) for cell in transition['hexahedra']]
    neighbor = output/'neighbor'
    neighbor.mkdir()
    write(neighbor/'mesh-si.msh', names, generated_nodes, neighbor_elements)
    nodes, mapping, merge_error = merge_parent_nodes(nodes, generated_nodes, maximum_distance=1e-10)
    maximum_join_error = merge_error*1000
    joined_elements, neighbor_keys = [], set()
    for kind, tags, ids in elements:
        if kind != 3 or tuple(sorted(ids)) not in shared_keys:
            joined_elements.append((kind, tags, ids))
    for kind, tags, ids in neighbor_elements:
        mapped = [mapping[n] for n in ids]
        key = tuple(sorted(mapped))
        if kind == 3 and all(abs(nodes[n][axis]*1000+origin[axis]-plane) <= 1e-6 for n in mapped):
            neighbor_keys.add(key)
        else:
            joined_elements.append((kind, tags, mapped))
    if neighbor_keys != shared_keys or maximum_join_error > 1e-7:
        raise ValueError('The generated and parent interfaces do not have identical complete quad connectivity.')
    write(output/'mesh-si.msh', names, nodes, joined_elements)
    preservation = parent_preservation(parent_file, output/'mesh-si.msh')
    preview = {'schemaVersion': 1, 'units': 'mm', 'coordinateFrame': 'source', 'displayOnly': True, 'regions': [{'region': region, 'positions': [], 'indices': []}]}
    preview_region = preview['regions'][0]
    for face in transition['boundaryQuads'][::max(1, math.ceil(len(transition['boundaryQuads'])*2/30000))]:
        start = len(preview_region['positions'])//3
        preview_region['positions'].extend(float(v) for n in face for v in generated_world[n])
        preview_region['indices'].extend([start, start+1, start+2, start, start+2, start+3])
    (output/'preview.json').write_text(json.dumps(preview, separators=(',', ':')))
    active_regions = [re.fullmatch(r'3\s+\d+\s+"([A-Za-z_][A-Za-z0-9_]*)"', name)[1] for name in names if re.fullmatch(r'3\s+\d+\s+"([A-Za-z_][A-Za-z0-9_]*)"', name)]
    neighbor_native = check(neighbor, [region], retain_case=True)
    joined_native = check(output, active_regions, retain_case=True)
    result = {'schemaVersion': 1, 'method': 'native-same-material-neighbor-layer-transition',
        'status': 'local-mesh-verified' if neighbor_native['status'] == joined_native['status'] == 'passed' else 'blocked',
        'source': {'stepFile': str(step), 'stepSha256': freeze['sourceSha256'], 'brepSha256': freeze['sourceBrepSha256'],
                   'freezeReceipt': job['sourceFreezeReceipt'], 'bodyIndex': job.get('sourceBodyIndex'), 'regionName': region},
        'nativeHost': {'evidence': job['nativeCellEvidence'], 'region': region, 'cell': job['nativeCellIndex'], 'sharedFace': job['sharedNativeFace']},
        'parent': {'mesh': job['parentMesh'], 'receipt': job['parentReceipt'], 'materialAudit': job['parentMaterialAudit']},
        'candidate': {'caseDir': str(output), 'mesh': {'path': str(output/'mesh-si.msh'), 'sha256': digest(output/'mesh-si.msh')},
                      'preview': {'path': str(output/'preview.json'), 'sha256': digest(output/'preview.json')}, 'originMm': origin.tolist()},
        'geometry': {key: transition[key] for key in ('sharedNodeCount', 'hostBoundsMm', 'sharedAreaMm2', 'depthMm', 'completeNativeGraphProjection')},
        'layerDepthsMm': job['layerDepthsMm'], 'newHexahedra': len(transition['hexahedra']),
        'sourceOwnership': {'path': str(output/'source-ownership.json'), 'sha256': digest(output/'source-ownership.json'), 'passed': True},
        'materialCoverage': {'passed': True, 'sourceBrepSha256': freeze['sourceBrepSha256'],
            'method': 'Exact unchanged parent nodes/cells inherit the complete bound parent audit; the complete new host box is continuously proved to contain only the selected source material. The exposed half-space excludes parent/new-volume overlap.',
            **preservation, 'newHostUniformSourceBox': True, 'parentNewVolumeHalfSpacesDisjoint': True},
        'sharedInterface': {'completeQuadConnectivityIdentical': True, 'quads': len(shared_keys), 'maximumCoordinateDifferenceMm': maximum_join_error},
        'nativeStrict': {'neighbor': neighbor_native, 'joined': joined_native},
        'geometryAccepted': False, 'outerBoundaryGraftAccepted': False, 'engineeringAdoption': False,
        'limits': ['The local native strict and complete source-material box proof do not certify the new outer skin against every original neighbour.',
                   'Finite outer-skin deviation, native volume error and every remaining seam must be separately accepted before engineering adoption.']}
    for label in ('sourceStep', 'sourceFreezeReceipt', 'parentMesh', 'parentReceipt', 'parentMaterialAudit', 'nativeCellEvidence'):
        evidence(job[label], label)
    if digest(step) != freeze['sourceSha256'] or digest(brep) != freeze['sourceBrepSha256']:
        raise ValueError('A protected source file changed during the transition.')
    (output/'transition-result.json').write_text(json.dumps(result, indent=2))
    return result


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('Usage: native_neighbor_transition.py <job.json>')
    job = {}
    try:
        job = json.loads(Path(sys.argv[1]).read_text())
        result = run(job)
    except Exception as error:
        result = {'schemaVersion': 1, 'status': 'blocked', 'engineeringAdoption': False, 'error': str(error)}
        directory = Path(job.get('candidateDir', '')) if isinstance(job, dict) else Path()
        if directory.is_absolute() and directory.is_dir() and (directory/'job.json').is_file():
            (directory/'transition-result.json').write_text(json.dumps(result, indent=2))
        print(json.dumps(result), flush=True)
        raise SystemExit(2)
    print(json.dumps({'status': result['status'], 'resultFile': str(Path(job['candidateDir'])/'transition-result.json')}), flush=True)
