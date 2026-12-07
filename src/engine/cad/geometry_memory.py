"""Resource monitor for native CAD calls that can block Python progress."""
from contextlib import contextmanager
import ctypes
import os
import signal
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from worker_progress import progress


def resident_bytes(pid):
    if sys.platform == "darwin":
        # XNU bsd/sys/resource.h: rusage_info_v0, 16-byte UUID and ten uint64 fields.
        usage = (ctypes.c_uint64 * 12)()
        libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        if libproc.proc_pid_rusage(pid, 0, ctypes.byref(usage)) != 0:
            raise OSError(ctypes.get_errno(), "Reading CAD resident memory failed.")
        return usage[8]
    if sys.platform.startswith("linux"):
        with open(f"/proc/{pid}/statm", encoding="ascii") as stats:
            return int(stats.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    raise OSError("CAD memory monitoring requires macOS or Linux.")


@contextmanager
def watch_memory(maximum, operation="assembly-repair"):
    pid = os.getpid()
    resident_bytes(pid)  # Fail before native work on a host that cannot measure it.
    monitor = subprocess.Popen([sys.executable, "-I", "-B", __file__, str(pid), str(maximum), operation],
                               stdin=subprocess.DEVNULL)
    try:
        yield
    finally:
        if monitor.poll() is None:
            monitor.terminate()
            try:
                monitor.wait(timeout=2)
            except subprocess.TimeoutExpired:
                monitor.kill()
                monitor.wait()


def monitor(pid, maximum, operation):
    # The watcher also exits after a cancellation or forced termination of the
    # CAD process. A new process reusing its number cannot become this parent.
    while os.getppid() == pid:
        try:
            measured = resident_bytes(pid)
            if measured <= maximum:
                time.sleep(0.25)
                continue
            progress(f"{operation}-memory-limit", residentBytes=measured, maximumBytes=maximum)
        except (OSError, ValueError) as exc:
            progress(f"{operation}-memory-monitor-error", reason=str(exc))
        if os.getppid() == pid:
            os.kill(pid, signal.SIGKILL)
        return


if __name__ == "__main__":
    monitor(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3])
