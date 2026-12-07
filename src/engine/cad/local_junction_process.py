"""Bounded candidate subprocesses whose descendants stop on worker cancellation."""
import os
import signal
import subprocess


def run(argv, *, timeout=300, check=False, **options):
    child = subprocess.Popen(argv, start_new_session=True, **options)

    def terminate():
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait(timeout=2)

    def cancelled(signum, _):
        terminate()
        raise SystemExit(128+signum)

    previous = {signum: signal.signal(signum, cancelled) for signum in (signal.SIGTERM, signal.SIGINT)}
    try:
        try:
            code = child.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            terminate()
            raise
        completed = subprocess.CompletedProcess(argv, code)
        if check:
            completed.check_returncode()
        return completed
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)
