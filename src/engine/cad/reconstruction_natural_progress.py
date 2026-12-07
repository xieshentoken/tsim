"""Report completed physical ray checks without logging each sample."""

from time import monotonic

from worker_progress import progress


def directional_progress(method, body_indices, *, clock=monotonic):
    next_report = 0.

    def report(completed, total):
        nonlocal next_report
        now = clock()
        if completed in (0, total) or now >= next_report:
            progress("reconstruction-natural-interface", method=method, bodyIndices=body_indices,
                     completedRays=completed, totalRays=total)
            next_report = now + 60.

    return report
