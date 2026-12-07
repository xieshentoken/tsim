/** Colab result preparation is separate from the solver and survives a lost RPC reply. */
export const remoteReturn = String.raw`
import subprocess
import sys

def ready_return_layout(job):
    try:
        layout = read_record(directory(job / 'download'), 'layout.json')
        check_layout(layout)
    except FileNotFoundError:
        if not os.path.lexists(job / 'download'):
            return None
        raise Refused('invalid-return')
    except (Refused, ValueError, TypeError, KeyError):
        raise Refused('invalid-return')
    return layout

def full_return_layout(job, worker_source):
    layout = ready_return_layout(job)
    if layout is not None:
        return layout
    if worker_source is None:
        # The read-only SSH stream can only serve an already prepared layout.
        raise Refused('return-not-ready')
    with lock(job / 'split.lock') as gate:
        try:
            fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'preparing': True}
        layout = ready_return_layout(job)
        if layout is not None:
            return layout
        failure = optional_record(job, 'split-failure.json')
        if failure is not None:
            (job / 'split-failure.json').unlink()
            code = failure.get('diagnostic')
            raise Refused(code if code in ('invalid-return', 'return-split-failed', 'insufficient-disk') else 'return-split-failed')
        # An interrupted splitter may leave its unpublished staging directory.
        for stale in job.glob('.return-*'):
            shutil.rmtree(directory(stale))
        script = job / 'split.py'
        try:
            with tempfile.NamedTemporaryFile(dir=job, prefix='.split-script-', delete=False) as out:
                pending = Path(out.name)
                try:
                    out.write(worker_source.encode('utf-8'))
                    out.flush()
                    os.replace(pending, script)
                finally:
                    pending.unlink(missing_ok=True)
            log_fd = os.open(job / 'split.log', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            with os.fdopen(log_fd, 'ab') as log:
                # The child inherits the held lock. No PID file or registration window can
                # allow a retry to start another writer before this worker exits.
                subprocess.Popen([sys.executable, '-I', str(script), '--split', str(job), str(gate.fileno())],
                    cwd=job, env={**ENV, 'HOME': str(job)}, stdin=subprocess.DEVNULL,
                    stdout=log, stderr=subprocess.STDOUT, start_new_session=True, pass_fds=(gate.fileno(),))
        except (OSError, subprocess.SubprocessError):
            raise Refused('return-split-failed')
    return {'preparing': True}

def split_worker(job, gate):
    try:
        contract = read_record(job, 'binding.json')
        verify_contract(contract)
        split_return(job, contract, lambda: False)
    except (TypeError, KeyError, ValueError, Refused, OSError) as error:
        if isinstance(error, Refused) and str(error) == 'insufficient-disk':
            code = 'insufficient-disk'
        elif isinstance(error, OSError) and not isinstance(error, FileNotFoundError):
            code = 'return-split-failed'
        else:
            code = 'invalid-return'
        atomic_record(job / 'split-failure.json', {'diagnostic': code})
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
    finally:
        os.close(gate)
`;
