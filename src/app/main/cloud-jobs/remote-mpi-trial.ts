import { remoteMeasurements } from "../../../engine/cloud-handoff/remote-measurements.ts";
import { CLOUD_MPI_TRIAL_MAX_BYTES, CLOUD_MPI_TRIAL_MAX_ITERATIONS, CLOUD_MPI_TRIAL_MAX_MINUTES, CLOUD_MPI_TRIAL_RECEIPT } from "../../shared/cloud-mpi.ts";

/** Run approved ranks sequentially on fresh copies of the verified staged Case. */
export const remoteMpiTrial = remoteMeasurements + String.raw`
TRIAL_RECEIPT = '${CLOUD_MPI_TRIAL_RECEIPT}'

def verify_trial_contract(contract):
    trial = contract.get('trial')
    if contract.get('mode') != 'mpi-trial':
        if trial is not None:
            raise Refused('invalid-command')
        return
    keys = {'taskId', 'attemptId', 'setupFingerprint', 'meshSha256', 'inputsSha256', 'cells', 'ranks', 'iterations'}
    if (not isinstance(trial, dict) or set(trial) != keys
            or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', trial['taskId'])
            or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', trial['attemptId'])
            or any(not re.fullmatch(r'[a-f0-9]{64}', trial[key]) for key in ('setupFingerprint', 'meshSha256', 'inputsSha256'))
            or type(trial['cells']) is not int or trial['cells'] < 1
            or type(trial['iterations']) is not int or not 1 <= trial['iterations'] <= ${CLOUD_MPI_TRIAL_MAX_ITERATIONS}
            or not isinstance(trial['ranks'], list) or len(trial['ranks']) not in (1, 2)
            or any(type(rank) is not int or not 1 <= rank <= contract['cores'] for rank in trial['ranks'])
            or trial['ranks'] != sorted(set(trial['ranks'])) or max(trial['ranks']) != contract['cores']
            or contract['wallSeconds'] > ${CLOUD_MPI_TRIAL_MAX_MINUTES * 60}):
        raise Refused('invalid-command')

def mpi_sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(CHUNK), b''):
            digest.update(block)
    return digest.hexdigest()

def mpi_case(job, manifest, ranks):
    files = [item for item in manifest['files'] if item['path'].startswith('case/')]
    if shutil.disk_usage(job).free < sum(item['bytes'] for item in files) * (2 if ranks > 1 else 1):
        raise Refused('insufficient-disk')
    work = directory(job / ('trial-' + str(ranks)), True)
    if any(work.iterdir()):
        raise Refused('mpi-trial-already-started')
    source = job / 'input'
    for entry in files:
        name = entry['path']
        part = regular(source, name)
        target = work / name[5:]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(part, target)
        # A byte-for-byte private copy keeps rank groups independent and protects the input.
        if target.stat().st_size != entry['bytes'] or mpi_sha(target) != entry['sha256']:
            raise Refused('wrong-package')
    return work

def mpi_configure(work, regions, ranks, iterations):
    control = work / 'system/controlDict'
    control_text = control.read_text(encoding='utf-8')
    # Native dictionaries use plain scalar entries. Refuse if a required entry differs in shape.
    values = {'startFrom': 'startTime', 'startTime': '0', 'stopAt': 'endTime', 'endTime': str(iterations),
              'deltaT': '1', 'runTimeModifiable': 'false', 'writeControl': 'timeStep', 'writeInterval': str(iterations + 1)}
    for entry, value in values.items():
        control_text, count = re.subn(r'(^' + entry + r'[ \t]+)[\w.]+([ \t]*;)',
                                      lambda match: match[1] + value + match[2], control_text, flags=re.M)
        if count != 1:
            raise Refused('mpi-trial-control')
    control.write_text(control_text, encoding='utf-8')
    if ranks == 1:
        return
    for path in [work / 'system/decomposeParDict'] + [work / 'system' / region / 'decomposeParDict' for region in regions]:
        value, count = re.subn(r'(\bnumberOfSubdomains\s+)\d+(\s*;)',
                               lambda match: match[1] + str(ranks) + match[2], path.read_text(encoding='utf-8'))
        if count != 1:
            raise Refused('mpi-trial-decomposition')
        path.write_text(value, encoding='utf-8')

def mpi_decompose(work):
    start = time.monotonic()
    with (work / 'log.decomposePar').open('xb') as out:
        result = subprocess.run(['decomposePar', '-allRegions', '-force', '-time', '0'], cwd=work,
                                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)
        if result.returncode:
            raise Refused('mpi-trial-decomposition')
    return max(1, round((time.monotonic() - start) * 1000))

def mpi_iterations(log, expected):
    observed, ended = [], False
    trap = re.compile(r'^\s*trapFpe:\s*Floating point exception trapping enabled\s*\(FOAM_SIGFPE\)\.\s*$', re.I)
    failure = re.compile(r'FOAM\s+FATAL|Floating point exception|\bsigFpe\b|\bnan\b|signal\s+(?:8|SIGFPE)\b', re.I)
    with log.open(encoding='utf-8', errors='replace') as stream:
        for line in stream:
            if failure.search(line) and not trap.fullmatch(line):
                raise Refused('mpi-trial-solver')
            step = re.fullmatch(r'\s*Time\s*=\s*(\d+)\s*', line)
            if step:
                observed.append(int(step[1]))
                if len(observed) > expected:
                    raise Refused('mpi-trial-iterations')
            if line.strip() == 'End':
                ended = True
    if not ended or observed != list(range(1, expected + 1)):
        raise Refused('mpi-trial-iterations')

def mpi_group(work, ranks, iterations, decomposition):
    command = ['chtMultiRegionSimpleFoam', '-noFunctionObjects']
    if ranks > 1:
        command = ['mpirun', '-np', str(ranks)] + command + ['-parallel']
    samples, peak = 0, None
    log = work / 'log.solver'
    started = time.monotonic()
    with log.open('xb') as out:
        child = subprocess.Popen(command, cwd=work, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)
        while True:
            rss = solver_tree_rss(child.pid)
            if rss is not None:
                peak, samples = max(peak or 0, rss), samples + 1
            try:
                code = child.wait(timeout=0.05)
                break
            except subprocess.TimeoutExpired:
                pass
    elapsed = max(1, round((time.monotonic() - started) * 1000))
    if code != 0:
        raise Refused('mpi-trial-solver')
    mpi_iterations(log, iterations)
    return {'ranks': ranks, 'iterations': iterations, 'elapsedMs': elapsed, 'decompositionMs': decomposition,
            'msPerIteration': elapsed / iterations, 'peakSampledSolverTreeRssBytes': peak,
            'rssSamples': samples, 'workCaseAllocatedBytes': working_allocated_bytes(work), 'solverLogSha256': mpi_sha(log)}

def mpi_trial(job):
    contract = read_record(job, 'binding.json')
    verify_contract(contract)
    if contract.get('mode') != 'mpi-trial':
        raise Refused('invalid-command')
    trial, source = contract['trial'], job / 'input'
    verify_staged(job, contract)
    manifest = read_record(source, 'input-manifest.json')
    identity = manifest['identity']
    mesh = read_record(source, 'case/.thermal/mesh.json')
    counts = mesh.get('regions', [])
    strict = mesh.get('quality', {})
    if (identity['task'] != trial['taskId'] or identity['attempt'] != trial['attemptId']
            or identity['fingerprint'] != trial['setupFingerprint'] or identity['meshHash'] != trial['meshSha256']
            or identity['inputsHash'] != trial['inputsSha256'] or manifest.get('openfoam') != 'OpenCFD-v2512'
            or manifest.get('solver') != 'chtMultiRegionSimpleFoam' or mesh.get('cells') != trial['cells']
            or mesh.get('checkMeshPassed') is not True or mesh.get('problems') != []
            or strict.get('mode') != 'strict' or strict.get('passed') is not True or strict.get('exitCode') != 0
            or read_record(source, 'case/.thermal/case.json')['spec']['physics']['time']['kind'] != 'steady'
            or not counts or len(counts) != len({row['name'] for row in counts})
            or {row['name'] for row in counts} != {row['name'] for row in manifest['regions']}
            or any(type(row['cells']) is not int or row['cells'] < contract['cores'] for row in counts)
            or sum(row['cells'] for row in counts) != trial['cells']):
        raise Refused('wrong-package')
    capacity = mpi_capacity()
    groups = []
    for ranks in trial['ranks']:
        check_capacity(contract, running=True)
        work = mpi_case(job, manifest, ranks)
        mpi_configure(work, [r['name'] for r in counts], ranks, trial['iterations'])
        decomposition = mpi_decompose(work) if ranks > 1 else 0
        groups.append(mpi_group(work, ranks, trial['iterations'], decomposition))
    verify_staged(job, contract)
    atomic_record(job / TRIAL_RECEIPT, {'format': 'thermal-cloud-mpi-trial-v1', 'openfoam': 'OpenCFD-v2512',
                  'jobId': contract['id'], 'exportId': contract['exportId'], 'inputFingerprint': contract['inputFingerprint'],
                  'trial': trial, 'capacity': capacity, 'wallSeconds': contract['wallSeconds'], 'memoryGiB': contract['memoryGiB'],
                  'groups': groups})

def mpi_receipt_descriptor(job):
    path = regular(job, TRIAL_RECEIPT)
    count = path.stat().st_size
    if not 1 <= count <= ${CLOUD_MPI_TRIAL_MAX_BYTES}:
        raise Refused('invalid-trial-receipt')
    return {'bytes': count, 'sha256': mpi_sha(path)}
`;
