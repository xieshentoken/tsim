"""Small progress protocol shared by the CAD command implementations."""
import json
import time

_started = time.monotonic()
_last = {"phase": "initializing", "elapsedMs": 0, "details": {}}


def progress(phase, **details):
    global _last
    _last = {"phase": phase, "elapsedMs": round((time.monotonic() - _started) * 1000), "details": details}
    print("THERMAL_GEOMETRY_PROGRESS " + json.dumps(_last, ensure_ascii=True), flush=True)


def last_progress():
    return dict(_last)
