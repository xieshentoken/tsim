import { remoteFiles } from "./remote-files.ts";
import { remoteReturn } from "./remote-return.ts";
import { remoteResident } from "./remote-resident.ts";
import { remoteRuntime } from "./remote-runtime.ts";
import { remoteMpiTrial } from "./remote-mpi-trial.ts";
import { remotePreview } from "./remote-preview.ts";

/** Remote supervisor code runs in a private directory of the explicitly selected CPU VM. */
export const remoteJob = remoteFiles + remotePreview + remoteResident + remoteRuntime + remoteMpiTrial + remoteReturn + String.raw`
import contextlib
import signal
import subprocess
import sys
import time

PREFIX = 'THERMAL_COLAB_V1 '
TERMINAL = {'succeeded', 'cancelled', 'failed', 'timed-out'}

def verify_contract(contract):
    if not all(re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', contract[key]) for key in ('id', 'exportId')) or not re.fullmatch(r'[a-f0-9]{64}', contract['inputFingerprint']):
        raise Refused('invalid-job')
    if contract['destinationIdentity'] != boot_identity():
        raise Refused('runtime-changed')
    if 'mode' in contract and contract['mode'] not in ('mesh', 'resident-mesh', 'resident-solve', 'mpi-trial'):
        raise Refused('invalid-job')
    resident = contract.get('residentSource')
    if contract.get('mode') == 'resident-solve':
        if (not isinstance(resident, dict) or set(resident) != {'meshJobId', 'receiptSha256'}
                or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', resident['meshJobId'])
                or resident['meshJobId'] == contract['id'] or not re.fullmatch(r'[a-f0-9]{64}', resident['receiptSha256'])):
            raise Refused('invalid-job')
    elif resident is not None:
        raise Refused('invalid-job')
    if type(contract['cores']) is not int or not 1 <= contract['cores'] <= 32:
        raise Refused('insufficient-cores')
    memory = contract['memoryGiB']
    if type(memory) not in (int, float) or not 0.1 <= memory <= 1024:
        raise Refused('insufficient-memory')
    if type(contract['wallSeconds']) is not int or not 60 <= contract['wallSeconds'] <= 7200:
        raise Refused('invalid-wall-time')
    verify_trial_contract(contract)

def check_capacity(contract, running=False):
    if contract['cores'] > cpu_count():
        raise Refused('insufficient-cores')
    if contract['memoryGiB'] > memory_gib()[int(running)]:
        raise Refused('insufficient-memory')

def processes(pid):
    try:
        values = (Path('/proc') / str(pid) / 'stat').read_text().rsplit(') ', 1)[1].split()
        return values[19] if values[0] != 'Z' else None
    except (FileNotFoundError, ProcessLookupError):
        return None

def optional_record(root, name):
    try:
        return read_record(root, name)
    except FileNotFoundError:
        return None

def current_process(job, name):
    row = optional_record(job, name)
    return row if row and row['pid'] > 1 and processes(row['pid']) == row['start'] else None

def public_status(job, contract):
    state = optional_record(job, 'state.json')
    if state is None:
        return None
    now = time.monotonic()
    end = state.get('finished', now)
    status = state['status']
    if status not in TERMINAL and now - state['submitted'] > 10 and not current_process(job, 'worker.json') and not current_process(job, 'solver.json'):
        status = 'cancelled' if (job / 'cancel.json').is_file() else 'failed'
    result = {'id': contract['id'], 'status': status, 'elapsedSeconds': max(0, int(end - state['submitted']))}
    if status == 'failed' and state.get('diagnostic'):
        result['diagnostic'] = state['diagnostic']
    return result

def state_write(job, state, status):
    state['status'] = status
    if status in TERMINAL:
        state['finished'] = time.monotonic()
    atomic_record(job / 'state.json', state)

def stopping(job, state):
    if (job / 'cancel.json').is_file():
        return 'cancelled'
    if time.monotonic() - state['submitted'] >= state['wallSeconds']:
        return 'timed-out'
    return None

def kill_group(pid):
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    limit = time.monotonic() + 5
    while time.monotonic() < limit:
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.2)
    with contextlib.suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)

def run_solver(job, contract, state):
    status = stopping(job, state)
    if status:
        return status
    foundation()
    check_capacity(contract, running=True)
    status = stopping(job, state)
    if status:
        return status
    # The standard CPU VM is already allocated. Only one ThermalSim solver may enter it at a time.
    state_write(job, state, 'running')
    home = directory(job / 'home', True)
    environment = {**ENV, 'HOME': str(home), 'USER': 'thermal-sim', 'LOGNAME': 'thermal-sim'}
    if contract['cores'] > 1:
        # Colab can expose sibling CPU threads as separate allocated CPUs. Match
        # the already-checked affinity/quota without permitting oversubscription.
        environment['OMPI_MCA_hwloc_base_use_hwthreads_as_cpus'] = '1'
    if os.geteuid() == 0:
        environment.update({'OMPI_ALLOW_RUN_AS_ROOT': '1', 'OMPI_ALLOW_RUN_AS_ROOT_CONFIRM': '1'})
    if contract.get('mode') in ('resident-mesh', 'resident-solve'):
        verify_staged(job, contract)
    trial = contract.get('mode') == 'mpi-trial'
    runner = regular(job, 'supervise.py') if trial else regular(job / 'input', 'run-remote.py')
    flags = ['--mpi-trial', str(job)] if trial else ['--cores', str(contract['cores'])]
    if contract.get('mode') == 'resident-solve':
        try:
            source, receipt = verify_retained(job, contract, lambda: stopping(job, state))
        except (OSError, Refused, KeyError, TypeError, ValueError) as error:
            if str(error) not in ('insufficient-disk', 'return-interrupted'):
                state['diagnostic'] = 'retained-mesh-changed'
            raise
        flags.extend(['--retained-mesh', str(source), '--mesh-receipt', str(receipt)])
    status = stopping(job, state)
    if status:
        return status
    with (job / 'solver.log').open('xb') as out:
        child = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c',
            'thermal_rc=$1; thermal_python=$2; thermal_runner=$3; shift 3; thermal_args=("$@"); set --; source "$thermal_rc" && exec "$thermal_python" "$thermal_runner" "${'$'}{thermal_args[@]}"',
            'thermal-colab', str(FOAM_RC), sys.executable, str(runner), *flags],
            cwd=job / 'input', env=environment, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
            start_new_session=True)
        try:
            atomic_record(job / 'solver.json', {'pid': child.pid, 'start': processes(child.pid)})
            while child.poll() is None:
                status = stopping(job, state)
                if status and child.poll() is None:
                    return status
                time.sleep(0.25)
            if child.returncode:
                if trial:
                    detail = optional_record(job, 'mpi-failure.json')
                    state['diagnostic'] = detail.get('diagnostic', 'mpi-trial-runtime') if detail else 'mpi-trial-runtime'
                return 'failed'
        finally:
            kill_group(child.pid)
            child.wait()
            (job / 'solver.json').unlink(missing_ok=True)
    if trial:
        mpi_receipt_descriptor(job)
    elif contract.get('mode') == 'resident-mesh':
        publish_mesh_receipt(job, contract)
    elif contract.get('mode') == 'mesh':
        split_return(job, contract, lambda: stopping(job, state))
    else:
        source, files, length = check_return(job, contract)
        try:
            remaining = state['wallSeconds'] - (time.monotonic() - state['submitted'])
            publish_preview(job, contract, source, files, length, lambda: stopping(job, state), remaining - 2)
        except (Refused, OSError, ValueError, TypeError, KeyError, struct.error, subprocess.SubprocessError) as error:
            # Optional post-processing cannot make a valid full return unavailable.
            print('temperature-preview: ' + (str(error) if isinstance(error, Refused) else type(error).__name__), file=sys.stderr)
    return 'succeeded'

def worker(job):
    state = read_record(job, 'state.json')
    contract = read_record(job, 'binding.json')
    status = 'failed'
    try:
        verify_contract(contract)
        atomic_record(job / 'worker.json', {'pid': os.getpid(), 'start': processes(os.getpid())})
        with lock(job.parent / 'queue.lock') as queue:
            while True:
                status = stopping(job, state)
                if status:
                    break
                try:
                    fcntl.flock(queue, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    time.sleep(0.5)
            if not status:
                status = run_solver(job, contract, state)
    except BaseException as error:
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        if contract.get('mode') == 'mpi-trial' and isinstance(error, Refused):
            state['diagnostic'] = str(error)
        status = 'failed'
    finally:
        with lock(job / 'rpc.lock') as gate:
            fcntl.flock(gate, fcntl.LOCK_EX)
            # A late stop during receipt verification or optional preview cannot undo a valid return.
            final_status = status if status == 'succeeded' else (stopping(job, state) or status)
            state_write(job, state, final_status)

def operation(request, worker_source):
    if request['op'] == 'probe':
        foundation()
        return {'boot': boot_identity(), 'cores': cpu_count(), 'memoryGiB': memory_gib()[0]}
    contract, op = request['job'], request['op']
    verify_contract(contract)
    creating = op == 'plan'
    if creating:
        check_capacity(contract, running=contract.get('mode') == 'mpi-trial')
    # Scope file API paths to the VM boot and job; a VM assigned to a reused name lacks this directory.
    try:
        root = directory(CONTENT / ('thermal-sim-cloud-v1-' + contract['destinationIdentity']), creating)
        job = directory(root / contract['id'], creating)
    except FileNotFoundError:
        if op in ('query', 'resume', 'cancel-unconfirmed'):
            return None
        raise Refused('job-missing')

    # Observing state and receipts does not start a solver. Full result retrieval may start a splitter.
    if op in ('query', 'mesh-receipt', 'preview', 'result', 'mpi-receipt'):
        saved = optional_record(job, 'binding.json')
        if saved is None and op == 'query':
            return None
        if saved != contract:
            raise Refused('job-mismatch')
        status = public_status(job, contract)
        if op == 'query':
            return status
        if not status or status['status'] != 'succeeded':
            raise Refused('return-not-ready')
        if op == 'mesh-receipt':
            if contract.get('mode') != 'resident-mesh':
                raise Refused('invalid-command')
            _, raw = receipt_bytes(job)
            return {'bytes': len(raw), 'sha256': sha(raw)}
        if op == 'mpi-receipt':
            if contract.get('mode') != 'mpi-trial':
                raise Refused('invalid-command')
            return mpi_receipt_descriptor(job)
        if contract.get('mode') == 'mpi-trial':
            raise Refused('invalid-command')
        if op == 'preview':
            return None if contract.get('mode') in ('mesh', 'resident-mesh') else preview_descriptor(job)
        if contract.get('mode') == 'resident-mesh':
            raise Refused('invalid-command')
        return full_return_layout(job, worker_source)

    with lock(job / 'rpc.lock') as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        saved = optional_record(job, 'binding.json')
        if saved is None and creating:
            atomic_record(job / 'binding.json', contract)
        elif saved is None and op in ('resume', 'cancel-unconfirmed'):
            return None
        elif saved != contract:
            raise Refused('job-mismatch')
        status = public_status(job, contract)
        if op in ('submit', 'resume'):
            if status:
                return status
            if not (job / 'input').exists():
                if op == 'resume':
                    return None
                raise Refused('upload-incomplete')
            verify_staged(job, contract)
            if contract.get('mode') == 'resident-solve':
                retained_reference(job, contract)
            state = {'submitted': time.monotonic(), 'wallSeconds': contract['wallSeconds']}
            state_write(job, state, 'queued')
            script = job / 'supervise.py'
            try:
                with script.open('x', encoding='utf-8') as out:
                    out.write(worker_source)
                with (job / 'supervisor.log').open('xb') as log:
                    subprocess.Popen([sys.executable, '-I', str(script), str(job)], cwd=job, env={**ENV, 'HOME': str(job)},
                        stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            except BaseException:
                state_write(job, state, 'failed')
                raise
            return public_status(job, contract)
        if op in ('cancel', 'cancel-unconfirmed'):
            if not status:
                if op == 'cancel':
                    raise Refused('job-missing')
                if not (job / 'input').exists():
                    return None
                # Claims, same-ID recovery, and this cancellation serialize under the same lock.
                # A late submit sees this terminal state and never starts the supervisor.
                verify_staged(job, contract)
                state_write(job, {'submitted': time.monotonic(), 'wallSeconds': contract['wallSeconds']}, 'cancelled')
                return public_status(job, contract)
            if status['status'] not in TERMINAL:
                atomic_record(job / 'cancel.json', {'requested': time.monotonic()})
                if not current_process(job, 'worker.json') and time.monotonic() - read_record(job, 'state.json')['submitted'] > 10:
                    orphan = current_process(job, 'solver.json')
                    if orphan:
                        kill_group(orphan['pid'])
                    state_write(job, read_record(job, 'state.json'), 'cancelled')
            return public_status(job, contract)
        if op in ('plan', 'assemble'):
            layout = request['layout']
            length = check_layout(layout)
            planned = optional_record(job, 'upload-layout.json')
            if planned is None and op == 'plan':
                atomic_record(job / 'upload-layout.json', layout)
            elif planned != layout:
                raise Refused('wrong-package')
            if (job / 'input').exists():
                if verify_package(directory(job / 'input'), contract) != layout['files']:
                    raise Refused('wrong-package')
                return []
            if status:
                raise Refused('job-already-submitted')
            if op == 'plan':
                if contract.get('mode') == 'resident-solve':
                    retained_reference(job, contract)
                chunks = directory(job / 'upload', True)
                missing = [index for index, part in enumerate(layout['chunks']) if not part_ok(chunks, index, part)]
                if shutil.disk_usage(job).free < length * 2 + sum(layout['chunks'][i]['bytes'] for i in missing):
                    raise Refused('insufficient-disk')
                return missing
            assemble_input(job, layout, contract)
            shutil.rmtree(directory(job / 'upload'))
            return []
        raise Refused('invalid-command')

def rpc(request, worker_source):
    try:
        message = {'ok': True, 'value': operation(request, worker_source)}
    except Refused as error:
        message = {'ok': False, 'error': str(error)}
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        message = {'ok': False, 'error': 'runtime-operation'}
    print(PREFIX + json.dumps(message, separators=(',', ':'), allow_nan=False), flush=True)

if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--mpi-trial':
        job = directory(Path(sys.argv[2]))
        try:
            mpi_trial(job)
        except (Refused, OSError, TypeError, KeyError, ValueError, subprocess.SubprocessError) as error:
            code = str(error) if isinstance(error, Refused) else 'mpi-trial-runtime'
            atomic_record(job / 'mpi-failure.json', {'diagnostic': code})
            print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
            sys.exit(1)
    elif len(sys.argv) == 4 and sys.argv[1] == '--split':
        split_worker(directory(Path(sys.argv[2])), int(sys.argv[3]))
    else:
        worker(directory(Path(sys.argv[1])))
`;
