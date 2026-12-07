"""Detached bounded study supervisor. Receipts survive chat and desktop restarts.

Only the native runner creates requests. This process owns receipt updates after launch;
cancel is a separate marker, never a competing receipt write or an automatic restart.
"""
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time
import traceback


def atomic(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, allow_nan=False, indent=2))
    tmp.replace(path)


def run(directory, loop):
    directory = Path(directory).resolve()
    receipt_path = directory / "receipt.json"
    receipt = json.loads(receipt_path.read_text())
    request = json.loads((directory / "request.json").read_text())
    started = time.monotonic()
    prior_elapsed = float(receipt.get("elapsedSeconds", 0.0))
    receipt["executionAttempts"] = int(receipt.get("executionAttempts", 0)) + 1
    receipt.update(status="running", pid=os.getpid(), progress="Checking numerical and CAD runtimes")
    child = None
    stop = threading.Event()
    lock = threading.Lock()

    def save():
        with lock:
            receipt["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            receipt["elapsedSeconds"] = round(prior_elapsed + time.monotonic() - started, 1)
            atomic(receipt_path, receipt)

    def heartbeat():
        while not stop.wait(2):
            save()

    try:
        save()
        threading.Thread(target=heartbeat, daemon=True).start()
        # Imports from explicit app runtime paths; -I forbids user site / PYTHONPATH.
        verify = "import sys; assert sys.version_info[:2] == (3,12); "
        verify += "sys.path[:0]=[" + repr(os.environ["THERMAL_NUMERIC_PYTHON_DIR"]) + "," + repr(os.environ["THERMAL_OCP_PYTHON_DIR"]) + "," + repr(os.environ["GMSH_PYTHON_DIR"]) + "]; "
        verify += "import numpy, scipy, OCP, gmsh; assert numpy.__version__ == '2.5.5'; assert scipy.__version__ == '1.18.1'"
        subprocess.run([sys.executable, "-I", "-B", "-c", verify], check=True, capture_output=True, text=True, timeout=60)
        if hashlib.sha256((directory / "source.step").read_bytes()).hexdigest() != receipt["sourceStepSha256"]:
            raise ValueError("Frozen source STEP digest changed before launch.")
        if (directory / "CANCEL").exists():
            receipt.update(status="cancelled", progress="Cancelled before numerical execution")
            return
        output = open(directory / "worker.log", "w")
        resume = (directory / "RESUME").exists()
        if resume:
            marker = json.loads((directory / "RESUME").read_text())
            checkpoint = directory / "output/optimisation/checkpoint.npz"
            if marker.get("inputDigest") != receipt["inputDigest"] or marker.get("checkpointSha256") != hashlib.sha256(checkpoint.read_bytes()).hexdigest():
                raise ValueError("Explicit resume checkpoint identity changed.")
        child = subprocess.Popen([sys.executable, "-I", "-B", "-u", str(loop), str(directory / "domain-job.json"),
                                  str(directory / "settings.json"), str(directory / "output"), "--desktop-budget"] + (["--resume"] if resume else []),
                                 stdout=subprocess.PIPE, stderr=output, text=True, start_new_session=True)

        def progress():
            for line in child.stdout:
                line = line.strip()[-1200:]
                if line:
                    with lock:
                        receipt["progress"] = line
                    output.write(line + "\n"); output.flush()

        progress_thread = threading.Thread(target=progress, daemon=True)
        progress_thread.start()
        while child.poll() is None:
            reason = "cancelled" if (directory / "CANCEL").exists() else "failed" if time.monotonic() - started > 1800 else None
            if reason:
                optimizer = directory / "output/optimisation"
                optimizer.mkdir(parents=True, exist_ok=True)
                (optimizer / "STOP").write_text("stop requested by supervisor\n")
                # Give the current numerical iteration time to save an atomic checkpoint.
                try:
                    child.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGTERM)
                    try:
                        child.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        os.killpg(child.pid, signal.SIGKILL); child.wait()
                receipt.update(status=reason, progress="Cancelled" if reason == "cancelled" else "Study exceeded the 30 minute execution budget")
                return
            time.sleep(0.2)
        progress_thread.join(timeout=2)
        output.close()
        # A cooperative worker can notice CANCEL and exit between two polls.
        # Keep that requested stop distinct from a completed no-eligible search.
        if (directory / "CANCEL").exists():
            receipt.update(status="cancelled", progress="Cancelled; numerical checkpoint retained")
            return
        if child.returncode:
            tail = (directory / "worker.log").read_text(errors="replace")[-2400:]
            raise ValueError(f"Topology worker exited {child.returncode}: {tail}")
        # JS validates every success flag, limits, file identity and output hash on retrieval.
        report_path = directory / "output/loop-report.json"
        if report_path.stat().st_size > 4 * 1024 * 1024:
            raise ValueError("Study report exceeds its evidence budget.")
        report = json.loads(report_path.read_text(), parse_constant=lambda x: (_ for _ in ()).throw(ValueError(f"Invalid JSON number {x}")))
        if report.get("selected") is None:
            if not report.get("problems"):
                raise ValueError("Missing candidate without an explicit reason.")
            receipt.update(status="no_eligible", progress="No eligible candidate: " + "; ".join(report["problems"]))
        else:
            receipt.update(status="completed", progress="Numerical study finished; candidate evidence ready for verification")
        receipt["reportSha256"] = hashlib.sha256(report_path.read_bytes()).hexdigest()
    except Exception as error:
        detail = f"{error}\n{error.stderr[-1500:]}" if isinstance(error, subprocess.CalledProcessError) and error.stderr else str(error)
        receipt.update(status="failed", progress=detail[-3000:])
        (directory / "supervisor-error.log").write_text(traceback.format_exc())
    finally:
        stop.set()
        receipt["elapsedSeconds"] = round(prior_elapsed + time.monotonic() - started, 1)
        save()


if __name__ == "__main__":
    run(*sys.argv[1:3])
