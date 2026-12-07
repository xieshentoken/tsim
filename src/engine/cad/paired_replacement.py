"""Joint finite-patch construction and independent full-pair CAD acceptance.

The second command starts in a fresh worker. Exact local patches are useful
preview geometry even when a full-pair Boolean or source-restoration gate fails.
No display mesh, finite samples or zero-volume Boolean warning proves closure.
"""
import hashlib
import json
import math
from pathlib import Path
from types import SimpleNamespace


def sha(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def asset(path):
    return {'path': str(path), 'sha256': sha(path)}


def store(path, value):
    Path(path).write_text(json.dumps(value, indent=2, allow_nan=False))


def compound(shapes, path):
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.TopoDS import TopoDS_Compound
    builder, root = BRep_Builder(), TopoDS_Compound()
    builder.MakeCompound(root)
    for shape in shapes:
        builder.Add(root, shape)
    if not BRepTools.Write_s(root, str(path)):
        raise ValueError('Could not serialize the paired native CAD revision.')


def inputs(job, gmsh, load):
    from assembly_step import inventory, read_step
    from local_junction_identity import gmsh_signature, native_signature
    from owned_patch_native import read, solids
    if sha(job['file']) != job['sourceSha256']:
        raise ValueError('The source STEP changed before paired reconstruction.')
    indices, names = job['bodyIndices'], job['regionNames']
    if (len(indices) != 2 or len(set(indices)) != 2 or any(type(i) is not int or i < 0 for i in indices)
            or len(names) != 2 or len(set(names)) != 2 or job['overlapOwnerBodyIndex'] not in indices):
        raise ValueError('Paired reconstruction requires two distinct source occurrences and their owner.')
    tags, labels = load(job['file'], target_unit='MM')
    if max(indices) >= len(tags):
        raise ValueError('Paired source occurrence leaves the current STEP inventory.')
    _, occurrences, _ = inventory(read_step(job['file']))
    pool = [(native_signature(o.shape), o.shape) for o in occurrences]
    source = []
    for index in indices:
        signature = gmsh_signature(gmsh, (3, tags[index]))
        hits = [shape for identity, shape in pool if signature and identity == signature]
        if len(hits) != 1:
            raise ValueError('The original STEP/XDE occurrence has no unique world-coordinate identity.')
        source.append(hits[0])
    patches, boxes = [], []
    for selection in job['selections']:
        if sha(selection['receiptFile']) != selection['receiptSha256']:
            raise ValueError('A paired source patch receipt changed.')
        receipt = json.loads(Path(selection['receiptFile']).read_text())
        scope = receipt.get('scope', {})
        if (receipt.get('contract') != 'two-solid-source-ownership' or receipt.get('status') != 'verified'
                or receipt.get('blockers') != [] or receipt.get('source', {}).get('sha256') != job['sourceSha256']
                or scope.get('bodyIndices') != indices or scope.get('regionNames') != names
                or scope.get('overlapOwnerBodyIndex') != job['overlapOwnerBodyIndex']):
            raise ValueError('Every patch must be an exact verified current-source ownership decision for this same pair.')
        bounds = scope['boundsMm']
        if (len(bounds) != 6 or any(not math.isfinite(v) for v in bounds)
                or any(bounds[k] >= bounds[k+3] for k in range(3))
                or any(all(bounds[k] < old[k+3] and bounds[k+3] > old[k] for k in range(3)) for old in boxes)):
            raise ValueError('Paired source repair windows must be finite, ordered and disjoint.')
        for key, file in [('brep', 'brepFile'), ('regionMap', 'regionMapFile')]:
            if sha(selection[file]) != receipt['candidate'][key]['sha256']:
                raise ValueError('A paired native patch or material map changed.')
        proof = selection.get('continuousProofFile')
        if not proof or sha(proof) != receipt['continuousProof']['sha256']:
            raise ValueError('A paired patch lost its continuous original-CAD proof.')
        from owned_patch_proof import validate_proof
        validate_proof(json.loads(Path(proof).read_text()), job['sourceSha256'], receipt['source']['brepSha256'], indices, bounds)
        boxes.append(bounds)
        patches.append((selection, receipt))
    if not patches or len(patches) > 8 or len({s['receiptSha256'] for s, _ in patches}) != len(patches):
        raise ValueError('Choose distinct verified patches for the joint revision.')
    return source, labels, patches


def restore_tolerance_limits(candidate, source):
    """Remove conservative seam tolerance growth only when exact validity survives."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.ShapeFix import ShapeFix_ShapeTolerance
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
    from assembly_repair import tolerance_limit, valid

    maxima = tolerance_limit(source)
    if all(after <= before + 1e-14 for before, after in zip(maxima, tolerance_limit(candidate))):
        return candidate
    staged = BRepBuilderAPI_Copy(candidate, False, False).Shape()
    limiter = ShapeFix_ShapeTolerance()
    for kind, maximum in zip((TopAbs_EDGE, TopAbs_VERTEX, TopAbs_FACE), maxima):
        limiter.LimitTolerance(staged, 0., maximum, kind)
    # The independent verifier still checks the saved shape, source materials
    # and protected trim evidence. An inexact trial never replaces the candidate.
    return staged if all(valid(staged)) else candidate


def build(job, gmsh, load, _unit):
    from OCP.BOPAlgo import BOPAlgo_CUT, BOPAlgo_FUSE
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec
    from assembly_repair import valid
    from local_overlap_partition import _StrictBooleans
    from owned_patch_native import read, solids, volume
    from source_solid_repair import prepare
    from worker_progress import progress
    source, labels, patches = inputs(job, gmsh, load)
    folder = Path(job['candidateDir'])
    folder.mkdir()
    indices, names = job['bodyIndices'], job['regionNames']
    result = {'schemaVersion': 1, 'contract': 'paired-source-replacement', 'status': 'blocked',
              'canPreview': False, 'canAdopt': False, 'engineeringAccepted': False,
              'source': {'sha256': job['sourceSha256'], 'preserved': True, 'bodyCount': len(labels)},
              'scope': {k: job[k] for k in ('bodyIndices', 'regionNames', 'overlapOwnerBodyIndex')},
              'patches': [{'receiptSha256': s['receiptSha256'], 'boundsMm': r['scope']['boundsMm']} for s, r in patches],
              'candidate': {}, 'checks': {}, 'blockers': []}
    sources = [SimpleNamespace(index=i, region=n) for i, n in zip(indices, names)]
    current = list(source)
    try:
        tolerance = job.get('volumeRelativeTolerance', .001)
        if not isinstance(tolerance, (int, float)) or not math.isfinite(tolerance) or not 0 < tolerance <= .1:
            raise ValueError('Source restoration needs the confirmed positive volume tolerance.')
        current, restoration = prepare(Path(job['file']), job['sourceSha256'], current, sources, folder/'source-restoration',
                                       tolerance, progress, use_xde=False,
                                       protections=[p for p in job.get('protections', []) if p['region'] in names])
        result['checks']['sourceRestoration'] = restoration
        run = _StrictBooleans()
        for ordinal, (selection, receipt) in enumerate(patches):
            bounds, origin = receipt['scope']['boundsMm'], receipt['candidate']['originMm']
            mapping = json.loads(Path(selection['regionMapFile']).read_text())
            if mapping.get('originMm') != origin or mapping.get('units') != 'mm':
                raise ValueError('The patch material map has a different frame.')
            pieces = solids(read(selection['brepFile']))
            from assembly_step import mass_properties
            matched, used = [], set()
            for name in names:
                rows = [r for r in mapping['volumes'] if r['region'] == name]
                if len(rows) != 1:
                    raise ValueError('Each patch must contain one uniquely mapped solid per selected material.')
                row = rows[0]
                hits = [i for i, s in enumerate(pieces) if i not in used
                        and math.isclose(mass_properties(s)[0], row['volumeMm3'], rel_tol=1e-7, abs_tol=1e-10)
                        and math.dist(mass_properties(s)[1], row['centerMm']) < 1e-7]
                if len(hits) != 1:
                    raise ValueError('A native patch solid does not uniquely identify its assigned material.')
                used.add(hits[0])
                transform = gp_Trsf()
                transform.SetTranslation(gp_Vec(*origin))
                matched.append(BRepBuilderAPI_Transform(pieces[hits[0]], transform, True).Shape())
            if len(used) != len(pieces):
                raise ValueError('The paired patch contains an unassigned solid.')
            box = BRepPrimAPI_MakeBox(gp_Pnt(*bounds[:3]), gp_Pnt(*bounds[3:])).Shape()
            for k in range(2):
                progress('paired-source-replacement', patch=ordinal, region=names[k])
                outside = run(BOPAlgo_CUT, current[k], box, 'Remove bounded source window')
                replacement = run(BOPAlgo_FUSE, outside, matched[k], 'Join both sides of paired source patch') if solids(outside) else matched[k]
                if len(solids(replacement)) != 1 or not all(valid(replacement)):
                    raise ValueError(f'The paired patch did not close one exact native solid for {names[k]}.')
                current[k] = restore_tolerance_limits(solids(replacement)[0], source[k])
    except (ValueError, RuntimeError) as error:
        result['blockers'].append(str(error))
    # Even a blocked operation remains inspectable. Only completed exact output
    # can be considered by the independent verifier, never this live process.
    path, map_file, display = folder/'candidate-pair.brep', folder/'region-map.json', folder/'preview.json'
    compound(current, path)
    from local_junction_identity import native_signature
    mapping = {'schemaVersion': 1, 'units': 'mm', 'sourceSha256': job['sourceSha256'], 'sourceBodyCount': len(labels),
               'bodies': [{'sourceBodyIndex': index, 'region': name, 'sourceCadName': labels[index], 'candidateOrdinal': k,
                           'sourceSignature': native_signature(before), 'candidateSignature': native_signature(after)}
                          for k, (index, name, before, after) in enumerate(zip(indices, names, source, current))]}
    store(map_file, mapping)
    result['candidate'] = {'brep': {**asset(path), 'units': 'mm'}, 'regionMap': asset(map_file)}
    from paired_replacement_preview import preview, PairedPreviewError
    try:
        result['candidate']['preview'] = preview(current, names, source, display)
        result['canPreview'] = True
    except PairedPreviewError as error:
        result['blockers'].append(str(error))
    store(folder/'construction.json', result)
    return {'constructed': True}


def verify(job, gmsh, load, _unit):
    from OCP.BOPAlgo import BOPAlgo_COMMON, BOPAlgo_CUT
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.gp import gp_Pnt
    from assembly_repair import LocalBooleanError, empty_compound, tolerance_limit, valid
    from local_junction_identity import native_signature
    from local_overlap import _alert_locations
    from local_overlap_partition import _StrictBooleans
    from owned_patch_native import read, solids
    source, labels, patches = inputs(job, gmsh, load)
    folder = Path(job['candidateDir'])
    result = json.loads((folder/'construction.json').read_text())
    for record in result['candidate'].values():
        if sha(folder/Path(record['path']).name) != record['sha256']:
            raise ValueError('The staged paired revision changed before independent readback.')
    mapping = json.loads((folder/'region-map.json').read_text())
    current = solids(read(folder/'candidate-pair.brep'))
    rows = mapping['bodies']
    exact = len(current) == 2 and all(all(valid(s)) for s in current)
    identified = len(current) == 2 and all(native_signature(s) == row['candidateSignature'] for s, row in zip(current, rows))
    result['checks']['independentReadback'] = {'passed': exact and identified, 'exact': exact, 'bodies': len(current), 'newNativeProcess': True}
    if not exact or not identified:
        result['blockers'].append('Independent readback did not recover exactly two exact-valid identified native solids.')
    before_tolerances = [tolerance_limit(s) for s in source]
    after_tolerances = [tolerance_limit(s) for s in current]
    tolerances_preserved = len(current) == 2 and all(
        after <= before + 1e-14 for old, new in zip(before_tolerances, after_tolerances)
        for before, after in zip(old, new))
    result['checks']['nativeTolerances'] = {'passed': tolerances_preserved,
                                          'sourceMaximaMm': before_tolerances, 'candidateMaximaMm': after_tolerances}
    if not tolerances_preserved:
        result['blockers'].append('The paired reconstruction increased a source maximum native face, edge or vertex tolerance.')
    protections = []
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_FACE
    from cad_validity import indexed
    for p in job.get('protections', []):
        if p['region'] not in job['regionNames']:
            continue
        k = job['regionNames'].index(p['region'])
        before_file = folder/f'protected-original-{k}.brep'
        BRepTools.Write_s(source[k], str(before_file))
        passed = sha(before_file) == p['originalBrepSha256']
        original_faces, candidate_faces = indexed(source[k], TopAbs_FACE), indexed(current[k], TopAbs_FACE)
        candidate_digests = set()
        face_file = folder/'protection-face.brep'
        for i in range(1, candidate_faces.Extent()+1):
            BRepTools.Write_s(candidate_faces.FindKey(i), str(face_file))
            candidate_digests.add(sha(face_file))
        for i in p['faces']:
            if type(i) is not int or not 1 <= i <= original_faces.Extent():
                passed = False
                continue
            BRepTools.Write_s(original_faces.FindKey(i), str(face_file))
            passed = passed and sha(face_file) in candidate_digests
        protections.append({'region': p['region'], 'passed': passed, 'faces': p['faces']})
    result['checks']['protection'] = {'passed': all(p['passed'] for p in protections), 'rows': protections}
    if not result['checks']['protection']['passed']:
        result['blockers'].append('A protected original support or trim changed during paired reconstruction.')
    pair_check = {'complete': False, 'alerts': []}
    try:
        final_common = _StrictBooleans()(BOPAlgo_COMMON, *current, 'Independent complete candidate material exclusivity')
        if not exact or solids(final_common):
            raise ValueError('The complete readback pair is inexact or still contains double occupied material.')
        pair_check['complete'] = True
    except (ValueError, RuntimeError) as error:
        pair_check['reason'] = str(error)
        if isinstance(error, LocalBooleanError):
            pair_check['alerts'] = _alert_locations(error, dict(zip(job['bodyIndices'], current)))
        result['blockers'].append(str(error))
    result['checks']['candidatePair'] = pair_check
    # Source restoration may be enough to preview the pair. A geometry-changing
    # restoration still needs its own full material proof before adoption.
    whole = {'complete': False, 'alerts': []}
    try:
        run = _StrictBooleans()
        overlap = run(BOPAlgo_COMMON, *source, 'Complete original pair overlap')
        for _, receipt in patches:
            b = receipt['scope']['boundsMm']
            if not empty_compound(overlap):
                box = BRepPrimAPI_MakeBox(gp_Pnt(*b[:3]), gp_Pnt(*b[3:])).Shape()
                overlap = run(BOPAlgo_CUT, overlap, box, 'Original overlap outside all paired windows')
        if solids(overlap):
            raise ValueError('Original material overlap continues outside the complete selected window union.')
        if not all(all(valid(s)) for s in source):
            raise ValueError('The original full pair is exact-invalid. Source restoration remains a separate material-coverage obligation.')
        owner = job['bodyIndices'].index(job['overlapOwnerBodyIndex'])
        expected = list(source)
        expected[1-owner] = run(BOPAlgo_CUT, source[1-owner], source[owner], 'Complete ideal-contact ownership reference')
        for k in range(2):
            for first, second in ((current[k], expected[k]), (expected[k], current[k])):
                difference = run(BOPAlgo_CUT, first, second, 'Complete paired material symmetric difference')
                if not empty_compound(difference):
                    raise ValueError('The complete candidate differs from the exact full-source owner rule; air and seams are not certified.')
        whole.update(complete=True, method='zero-fuzzy-native-complete-source-set-equality', preservesAllPositiveAirGaps=True)
    except (ValueError, RuntimeError) as error:
        whole['reason'] = str(error)
        if isinstance(error, LocalBooleanError):
            whole['alerts'] = _alert_locations(error, dict(zip(job['bodyIndices'], current)))
        result['blockers'].append(str(error))
    result['checks']['wholePairCoverage'] = whole
    result['blockers'] = list(dict.fromkeys(result['blockers']))
    result['canAdopt'] = exact and identified and whole['complete'] and result['checks']['protection']['passed'] and not result['blockers']
    result['status'] = 'verified' if result['canAdopt'] else 'blocked'
    result['source']['preserved'] = sha(job['file']) == job['sourceSha256']
    if not result['source']['preserved']:
        raise ValueError('The source STEP changed during independent paired acceptance.')
    return result
