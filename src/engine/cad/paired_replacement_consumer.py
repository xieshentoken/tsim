"""Consume one accepted native pair at the shared domain/mesh normal entry."""
from dataclasses import replace
import json
import os
from pathlib import Path
import sys


def apply(gmsh, job, volumes, sources, source_sha):
    sys.path.insert(0, os.environ.get('THERMAL_OCP_PYTHON_DIR', ''))
    from OCP.BOPAlgo import BOPAlgo_CUT
    from assembly_repair import empty_compound, tolerance_limit, valid
    from assembly_step import inventory, read_step
    from local_junction_identity import gmsh_signature, native_signature
    from local_overlap_partition import _StrictBooleans
    from owned_patch_native import read, solids, volume
    from paired_replacement import sha
    from source_shell_identity import serialized_signatures, readback_validity
    selection = job['pairedReplacement']
    if sha(selection['receiptFile']) != selection['receiptSha256']:
        raise ValueError('The paired CAD receipt changed before partition.')
    receipt = json.loads(Path(selection['receiptFile']).read_text())
    if (receipt.get('contract') != 'paired-source-replacement' or receipt.get('status') != 'verified'
            or receipt.get('canAdopt') is not True or receipt.get('blockers') != []
            or receipt.get('source', {}).get('sha256') != source_sha or sha(job['file']) != source_sha):
        raise ValueError('A blocked or stale paired revision cannot enter native partition or meshing.')
    for key, field in [('brep', 'brepFile'), ('regionMap', 'regionMapFile')]:
        if sha(selection[field]) != receipt['candidate'][key]['sha256']:
            raise ValueError('The paired native CAD or material map changed.')
    mapping = json.loads(Path(selection['regionMapFile']).read_text())
    indices, names = receipt['scope']['bodyIndices'], receipt['scope']['regionNames']
    region_by_index = {b['index']: b['region'] for b in job['bodies']}
    if (len(volumes) != receipt['source']['bodyCount'] or mapping.get('sourceBodyCount') != len(volumes)
            or mapping.get('sourceSha256') != source_sha or mapping.get('units') != 'mm'
            or len(indices) != 2 or len(set(indices)) != 2 or [region_by_index.get(i) for i in indices] != names
            or [r['sourceBodyIndex'] for r in mapping['bodies']] != indices
            or [r['region'] for r in mapping['bodies']] != names):
        raise ValueError('Paired revision no longer matches the current task occurrence and material assignments.')
    # No same-pair finite patch may run again, even if the caller forgot filtering.
    consumed = {r['receiptSha256'] for r in receipt['patches']}
    for graft in job.get('junctionGrafts', []):
        other = json.loads(Path(graft['receiptFile']).read_text())
        if graft['receiptSha256'] in consumed or set(other['scope']['bodyIndices']) & set(indices):
            raise ValueError('An additional finite graft touches an already replaced occurrence.')
    candidate = solids(read(selection['brepFile']))
    if len(candidate) != 2 or any(not all(valid(s)) for s in candidate):
        raise ValueError('The actual paired native BREP failed exact independent readback at partition.')
    if any(native_signature(s) != r['candidateSignature'] for s, r in zip(candidate, mapping['bodies'])):
        raise ValueError('The paired candidate lost its independent occurrence mapping.')
    _, occurrences, _ = inventory(read_step(job['file']))
    pool = [(native_signature(o.shape), o.shape) for o in occurrences]
    original = []
    for index, row in zip(indices, mapping['bodies']):
        current = gmsh_signature(gmsh, (3, volumes[index]))
        hits = [s for signature, s in pool if signature == row['sourceSignature'] == current]
        if len(hits) != 1 or not all(valid(hits[0])):
            raise ValueError('The accepted pair cannot recover its exact original source occurrence.')
        original.append(hits[0])
    owner = indices.index(receipt['scope']['overlapOwnerBodyIndex'])
    if any(after > before + 1e-14 for old, new in zip(original, candidate)
           for before, after in zip(tolerance_limit(old), tolerance_limit(new))):
        raise ValueError('The accepted pair increased a source native tolerance.')
    run = _StrictBooleans()
    expected = list(original)
    expected[1-owner] = run(BOPAlgo_CUT, original[1-owner], original[owner], 'Recheck complete native ownership at partition')
    for actual, wanted in zip(candidate, expected):
        for first, second in ((actual, wanted), (wanted, actual)):
            if not empty_compound(run(BOPAlgo_CUT, first, second, 'Recheck complete pair material identity at partition')):
                raise ValueError('The actual paired BREP does not preserve complete-source material ownership.')
    imported = gmsh.model.occ.importShapes(selection['brepFile'], highestDimOnly=True)
    gmsh.model.occ.synchronize()
    signatures = [(e, gmsh_signature(gmsh, e)) for e in imported]
    matched = []
    for row in mapping['bodies']:
        hits = [e for e, signature in signatures if e[0] == 3 and signature == row['candidateSignature']]
        if len(hits) != 1 or hits[0] in matched:
            raise ValueError('Gmsh import lost the paired BREP occurrence identity.')
        matched.append(hits[0])
    if len(matched) != len(imported):
        raise ValueError('The paired BREP imported an unassigned native entity.')
    folder = Path(job['out']).parent/'paired-partition-readback'
    folder.mkdir()
    _, serialized = serialized_signatures(gmsh, [e[1] for e in matched], folder)
    if any(readback_validity(row['file'], 1)['status'] != 'passed' for row in serialized):
        raise ValueError('Gmsh changed exact native validity while importing the accepted pair.')
    gmsh.model.occ.remove([(3, volumes[i]) for i in indices], recursive=True)
    gmsh.model.occ.synchronize()
    for index, entity, shape in zip(indices, matched, candidate):
        volumes[index] = entity[1]
        sources = [replace(s, volume=volume(shape)) if s.index == index else s for s in sources]
    return volumes, sources
