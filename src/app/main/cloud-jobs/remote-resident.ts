import { RESIDENT_MESH_RECEIPT_MAX_BYTES, RESIDENT_MESH_RECEIPT_NAME } from "../../../engine/cloud-handoff/resident-contract.ts";

/** A verified mesh stays under its original job. A solve receives only its immutable reference. */
export const remoteResident = String.raw`
RESIDENT_RECEIPT = '${RESIDENT_MESH_RECEIPT_NAME}'
RESIDENT_LIMIT = ${RESIDENT_MESH_RECEIPT_MAX_BYTES}

def receipt_bytes(job):
    path = regular(job, RESIDENT_RECEIPT)
    with path.open('rb') as stream:
        raw = stream.read(RESIDENT_LIMIT + 1)
    if not 1 <= len(raw) <= RESIDENT_LIMIT:
        raise Refused('invalid-mesh-receipt')
    return path, raw

def publish_mesh_receipt(job, contract):
    source, files, _ = check_return(job, contract)
    files = [row for row in files if row['path'] != 'result-manifest.json']
    evidence = read_record(job / 'input', 'resident-mesh-evidence.json', RESIDENT_LIMIT)
    plan = read_record(job / 'input', 'input-manifest.json')
    if evidence['quality']['passed'] is not True or sum(row['cells'] for row in evidence['regions']) != plan['meshPolicy']['cells']:
        raise Refused('invalid-mesh-receipt')
    receipt = {
        'format': 'thermal-cloud-resident-mesh-v1', 'openfoam': 'OpenCFD-v2512',
        'geometry': 'exact-structured-box-grid', 'jobId': contract['id'], 'handoffId': contract['exportId'],
        'inputFingerprint': contract['inputFingerprint'], 'destinationIdentity': contract['destinationIdentity'],
        **plan['identity'], **evidence, 'cells': plan['meshPolicy']['cells'], 'files': files,
        'meshBytes': sum(row['bytes'] for row in files),
    }
    if len(json.dumps(receipt, allow_nan=False, separators=(',', ':')).encode()) > RESIDENT_LIMIT:
        raise Refused('invalid-mesh-receipt')
    atomic_record(job / RESIDENT_RECEIPT, receipt)

def retained_reference(job, contract):
    parent = contract['residentSource']
    try:
        mesh_job = directory(job.parent / parent['meshJobId'])
        binding = read_record(mesh_job, 'binding.json')
        status = public_status(mesh_job, binding)
        path, raw = receipt_bytes(mesh_job)
        receipt = json.loads(raw)
        if (not status or status['status'] != 'succeeded' or binding.get('mode') != 'resident-mesh'
                or binding['id'] != parent['meshJobId'] or binding['destinationIdentity'] != contract['destinationIdentity']
                or sha(raw) != parent['receiptSha256'] or receipt.get('jobId') != binding['id']
                or receipt.get('inputFingerprint') != binding['inputFingerprint']
                or receipt.get('destinationIdentity') != binding['destinationIdentity']):
            raise Refused('retained-mesh-changed')
        return mesh_job, binding, path, receipt
    except (OSError, Refused, ValueError, KeyError, TypeError):
        raise Refused('retained-mesh-changed')

def verify_retained(job, contract, stop):
    mesh, binding, path, receipt = retained_reference(job, contract)
    source, files, _ = check_return(mesh, binding)
    if [row for row in files if row['path'] != 'result-manifest.json'] != receipt['files']:
        raise Refused('retained-mesh-changed')
    if shutil.disk_usage(job).free < 2 * receipt['meshBytes']:
        raise Refused('insufficient-disk')
    for item in receipt['files']:
        digest = hashlib.sha256()
        with regular(source, item['path']).open('rb') as stream:
            for block in iter(lambda: stream.read(CHUNK), b''):
                if stop():
                    raise Refused('return-interrupted')
                digest.update(block)
        if digest.hexdigest() != item['sha256']:
            raise Refused('retained-mesh-changed')
    return source, path
`;
