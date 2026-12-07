import { CLOUD_JOB_PREVIEW_MAX_BYTES, CLOUD_JOB_PREVIEW_MAX_POINTS } from "../../shared/cloud-job.ts";

/** Extract a small temperature point cloud from the same manifest-listed fields used for full return. */
export const remotePreview = String.raw`
import math
import random
import resource
import struct

PREVIEW_NAME = 'temperature-preview.json'
PREVIEW_LIMIT = ${CLOUD_JOB_PREVIEW_MAX_BYTES}
PREVIEW_POINTS = ${CLOUD_JOB_PREVIEW_MAX_POINTS}
PREVIEW_REGIONS = 128
FIELD_PREFIX = 65536
RESULT_MANIFEST = 'result-manifest.json'

def preview_member(source, name, files, pulse):
    info = files[name]
    path = regular(source, name)
    if path.stat().st_size != info['bytes']:
        raise Refused('invalid-preview-source')
    digest, count = hashlib.sha256(), 0
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(CHUNK), b''):
            pulse()
            count += len(block)
            if count > info['bytes']:
                raise Refused('invalid-preview-source')
            digest.update(block)
    if count != info['bytes'] or digest.hexdigest() != info['sha256']:
        raise Refused('invalid-preview-source')
    return path

def native_field(prefix, kind, name, field_format, dimensions):
    header = re.search(rb'(?m)^FoamFile\s*\{([^}]+)\}', prefix)
    field = re.search(rb'(?m)^internalField\s+', prefix)
    if not header or not field or header.end() > field.start():
        raise Refused('invalid-preview-field')
    body = header[1]
    for key, value in ((b'class', kind), (b'object', name), (b'format', field_format)):
        if not re.search(rb'(?m)^\s*' + key + rb'\s+' + value + rb'\s*;', body):
            raise Refused('invalid-preview-field')
    if not re.search(rb'(?m)^dimensions\s+\[\s*' + rb'\s+'.join(dimensions.split()) + rb'\s*\]\s*;', prefix[header.end():field.start()]):
        raise Refused('invalid-preview-field')
    return field.end(), body

def temperature_number(raw):
    value = float(raw)
    if not 0 < value <= 1e7:
        raise Refused('invalid-preview-temperature')
    return value

def scan_temperature(path, cells, selected, pulse):
    # Scanning a native scalar list retains only sampled values, extrema and bounded sum blocks.
    sampled, minimum, maximum = {}, (math.inf, -1), (-math.inf, -1)
    total, block = 0.0, []
    with path.open('rb') as stream:
        prefix = stream.read(FIELD_PREFIX)
        offset, _ = native_field(prefix, b'volScalarField', b'T', b'ascii', b'0 0 0 1 0 0 0')
        uniform = re.match(rb'uniform\s+([^;\s]+)\s*;', prefix[offset:])
        if uniform:
            value = temperature_number(uniform[1])
            return {index: value for index in selected}, (value, 0), (value, 0), value * cells
        listing = re.match(rb'nonuniform\s+(?:List<scalar>|scalarField)\s+(\d+)\s*\(', prefix[offset:])
        if not listing or int(listing[1]) != cells:
            raise Refused('invalid-preview-cell-count')
        stream.seek(offset + listing.end())
        index = 0
        while raw := stream.readline(FIELD_PREFIX):
            if len(raw) >= FIELD_PREFIX:
                raise Refused('invalid-preview-field')
            values, ending, after = raw.partition(b')')
            for token in values.split():
                if index >= cells:
                    raise Refused('invalid-preview-cell-count')
                value = temperature_number(token)
                block.append(value)
                if index in selected:
                    sampled[index] = value
                if value < minimum[0]:
                    minimum = (value, index)
                if value > maximum[0]:
                    maximum = (value, index)
                index += 1
                if len(block) == 8192:
                    pulse()
                    total += math.fsum(block)
                    block.clear()
            if ending:
                suffix = after.strip() or stream.readline(FIELD_PREFIX).strip()
                if index != cells or suffix != b';':
                    raise Refused('invalid-preview-cell-count')
                return sampled, minimum, maximum, total + math.fsum(block)
    raise Refused('invalid-preview-field')

def sample_centres(path, cells, indexes):
    with path.open('rb') as stream:
        prefix = stream.read(FIELD_PREFIX)
        offset, body = native_field(prefix, b'volVectorField', b'C', b'binary', b'0 1 0 0 0 0 0')
        arch = re.search(rb'(?m)^\s*arch\s+"(LSB|MSB);label=(?:32|64);scalar=(32|64)"\s*;', body)
        listing = re.match(rb'nonuniform\s+List<vector>\s+(\d+)\s*\(', prefix[offset:])
        if not arch or not listing or int(listing[1]) != cells:
            raise Refused('invalid-preview-centres')
        vector = struct.Struct(('<' if arch[1] == b'LSB' else '>') + ('3d' if arch[2] == b'64' else '3f'))
        start = offset + listing.end()
        stream.seek(start + cells * vector.size)
        if stream.read(2) != b');':
            raise Refused('invalid-preview-centres')
        points = {}
        for index in sorted(indexes):
            stream.seek(start + index * vector.size)
            point = vector.unpack(stream.read(vector.size))
            if not all(-1e9 <= value <= 1e9 for value in point):
                raise Refused('invalid-preview-centres')
            points[index] = point
        return points

def foam_dictionary(name, contents):
    return 'FoamFile { version 2.0; format ascii; class dictionary; object ' + name + '; }\n' + contents + '\n'

def preview_centres(job, source, files, region, cells, indexes, memory, pulse):
    # The native utility reads only the checked region mesh. No temperatures or task dictionaries
    # are exposed to this scratch case. Temporary C/Cx/Cy/Cz files use binary output.
    with tempfile.TemporaryDirectory(prefix='.centres-', dir=job) as temporary:
        case = Path(temporary)
        mesh = case / 'constant/polyMesh'
        mesh.mkdir(parents=True)
        (case / 'system').mkdir()
        (case / '1').mkdir()
        for name in ('boundary', 'faces', 'neighbour', 'owner', 'points'):
            original = preview_member(source, f'case/constant/{region}/polyMesh/{name}', files, pulse)
            (mesh / name).symlink_to(original)
        boundary = mesh / 'boundary'
        if boundary.stat().st_size > 2 * 1024 ** 2:
            raise Refused('preview-size-limit')
        faces = sum(int(count) for count in re.findall(rb'(?m)^\s*nFaces\s+(\d+)\s*;', boundary.read_bytes()))
        # Three scalar components and one vector, with reserve for OpenFOAM headers and small patches.
        disk = 48 * (cells + faces) + 8 * 1024 ** 2
        if disk > MAX_BYTES or shutil.disk_usage(case).free < disk:
            raise Refused('preview-size-limit')
        dictionaries = {
            'controlDict': 'application postProcess; startFrom startTime; startTime 0; stopAt endTime; endTime 1; deltaT 1; '
                'writeControl timeStep; writeInterval 1; writeFormat binary; writeCompression off; runTimeModifiable false;',
            'fvSchemes': 'ddtSchemes {} gradSchemes {} divSchemes {} laplacianSchemes {} interpolationSchemes {} snGradSchemes {}',
            'fvSolution': 'solvers {}',
        }
        for name, content in dictionaries.items():
            (case / 'system' / name).write_text(foam_dictionary(name, content))
        def bounded_native_process():
            resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
            resource.setrlimit(resource.RLIMIT_FSIZE, (disk, disk))
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        with (case / 'postprocess.log').open('wb') as log:
            child = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c',
                'thermal_rc=$1; set --; source "$thermal_rc" && exec postProcess -func writeCellCentres -time 1',
                'thermal-preview', str(FOAM_RC)], cwd=case, env={**ENV, 'HOME': str(case)},
                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
                preexec_fn=bounded_native_process)
            try:
                while child.poll() is None:
                    pulse()
                    time.sleep(0.1)
                if child.returncode:
                    raise Refused('preview-centres-unavailable')
            finally:
                if child.poll() is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
        return sample_centres(regular(case, '1/C'), cells, indexes)

def publish_preview(job, contract, source, entries, full_bytes, stop, seconds):
    deadline = time.monotonic() + min(180, seconds)
    def pulse():
        if stop() or time.monotonic() >= deadline:
            raise Refused('preview-interrupted')
    pulse()
    files = {entry['path']: entry for entry in entries}
    result_path = preview_member(source, RESULT_MANIFEST, files, pulse)
    result = read_record(source, result_path.name)
    final_time = result['finalTime']
    if not isinstance(final_time, str) or len(final_time) > 32 or not re.fullmatch(r'(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?', final_time) or not 0 < float(final_time) < math.inf:
        raise Refused('invalid-preview-time')
    mesh_path = 'case/.thermal/mesh.json'
    preview_member(source, mesh_path, files, pulse)
    mesh = read_record(source, mesh_path)
    regions, cells = mesh['regions'], mesh['cells']
    if not isinstance(regions, list) or not 1 <= len(regions) <= PREVIEW_REGIONS or type(cells) is not int or not 1 <= cells <= 100_000_000:
        raise Refused('invalid-preview-mesh')
    region_cells = {}
    for region in regions:
        name, count = region['name'], region['cells']
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}', name) or name in region_cells or type(count) is not int or not 1 <= count <= cells:
            raise Refused('invalid-preview-mesh')
        region_cells[name] = count
    identity = result['identity']
    mesh_digest = files[mesh_path]['sha256']
    if contract.get('mode') == 'resident-solve':
        uploaded = read_record(job / 'input', 'input-manifest.json')
        original = next((entry for entry in uploaded['files'] if entry['path'] == mesh_path), None)
        if not original or original['sha256'] != mesh_digest:
            raise Refused('invalid-preview-mesh')
        mesh_digest = contract['residentSource']['receiptSha256']
    if sum(region_cells.values()) != cells or mesh.get('checkMeshPassed') is not True or identity['meshHash'] != mesh_digest:
        raise Refused('invalid-preview-mesh')
    memory = int(contract['memoryGiB'] * 1024 ** 3)
    points, cold, hot, sums = {}, None, None, []
    budget = PREVIEW_POINTS - 2 - len(region_cells)
    for name, count in region_cells.items():
        pulse()
        quota = count if cells <= PREVIEW_POINTS else min(count, 1 + budget * count // cells)
        rng = random.Random(name)
        indexes = {rng.randrange(index * count // quota, (index + 1) * count // quota) for index in range(quota)}
        path = preview_member(source, f'case/{final_time}/{name}/T', files, pulse)
        sampled, minimum, maximum, total = scan_temperature(path, count, indexes, pulse)
        centres = preview_centres(job, source, files, name, count, indexes | {minimum[1], maximum[1]}, memory, pulse)
        def point(index, temperature):
            x, y, z = centres[index]
            return {'region': name, 'x': x, 'y': y, 'z': z, 'temperatureK': temperature}
        points.update(((name, index), point(index, value)) for index, value in sampled.items())
        if cold is None or minimum[0] < cold[1]['temperatureK']:
            cold = ((name, minimum[1]), point(minimum[1], minimum[0]))
        if hot is None or maximum[0] > hot[1]['temperatureK']:
            hot = ((name, maximum[1]), point(maximum[1], maximum[0]))
        sums.append(total)
    points.update((cold, hot))
    low, high = cold[1]['temperatureK'], hot[1]['temperatureK']
    mean = min(high, max(low, math.fsum(sums) / cells))
    data = {'finalTime': final_time, 'cells': cells, 'fullResultBytes': full_bytes,
        'temperatureK': {'min': low, 'max': high, 'mean': mean}, 'samples': list(points.values())}
    preview = {'format': 'thermal-cloud-temperature-preview-v1', 'jobId': contract['id'], 'remoteJobId': contract['id'],
        'exportId': contract['exportId'], 'inputFingerprint': contract['inputFingerprint'], 'destinationIdentity': contract['destinationIdentity'],
        'taskId': identity['task'], 'attemptId': identity['attempt'],
        'resultManifestSha256': files[RESULT_MANIFEST]['sha256'], 'data': data}
    pulse()
    if len(data['samples']) > PREVIEW_POINTS or len(json.dumps(preview, allow_nan=False, separators=(',', ':')).encode()) > PREVIEW_LIMIT:
        raise Refused('preview-size-limit')
    atomic_record(job / PREVIEW_NAME, preview)

def preview_descriptor(job):
    try:
        path = regular(job, PREVIEW_NAME)
    except FileNotFoundError:
        return None
    size = path.stat().st_size
    if not 1 <= size <= PREVIEW_LIMIT:
        raise Refused('preview-size-limit')
    with path.open('rb') as stream:
        body = stream.read(PREVIEW_LIMIT + 1)
    if len(body) != size:
        raise Refused('invalid-preview-source')
    return {'bytes': size, 'sha256': sha(body)}
`;
