"""Conservative broad phase followed by isolated native OCC measurements in mm."""

import math

from overlap_workspace import OverlapWorkspace


def inspect_overlaps(gmsh, tags, bodies, job_dir, progress):
    overlaps = []
    tested = 0
    candidates = []
    failed_pair = None
    try:
        # Use OCC's padded bounds, not the tighter dimensions for display.
        # A body elsewhere in the assembly must not change this decision.
        boxes = [tuple(gmsh.model.occ.getBoundingBox(3, tag)) for tag in tags]
        for body, box in zip(bodies, boxes):
            if len(box) != 6 or not all(map(math.isfinite, box)) or any(box[k] > box[k + 3] for k in range(3)):
                raise ValueError(f"Invalid OCC bounds for body {body['index']} ({body['cadName']!r}).")
        for a, left in enumerate(boxes):
            for b in range(a + 1, len(boxes)):
                right = boxes[b]
                if not any(left[k + 3] < right[k] or right[k + 3] < left[k] for k in range(3)):
                    candidates.append((a, b))

        progress("overlap-start", candidatePairs=len(candidates), bodyCount=len(tags))
        if candidates:
            with OverlapWorkspace(gmsh, job_dir=job_dir,
                                  trace=lambda event: progress(event["stage"], **{k: v for k, v in event.items() if k != "stage"})) as workspace:
                for a, b in candidates:
                    left, right = bodies[a]["cadName"], bodies[b]["cadName"]
                    failed_pair = {"aIndex": a, "bIndex": b, "aTag": tags[a], "bTag": tags[b],
                                   "aName": left, "bName": right}
                    progress("overlap-check", **failed_pair, testedPairs=tested, candidatePairs=len(candidates))
                    volume = workspace.volume(tags[a], tags[b], pair=failed_pair)
                    if not math.isfinite(volume) or volume < 0:
                        raise ValueError(f"OCC Common returned invalid signed volume {volume!r} mm³.")
                    if volume > 0:
                        overlaps.append({"a": left, "b": right, "aIndex": a, "bIndex": b, "volumeMm3": volume})
                    tested += 1
                    failed_pair = None
    except Exception as error:
        reason = f"{type(error).__name__}: {error}"
        progress("inspection-incomplete", testedPairs=tested, candidatePairs=len(candidates), reason=reason)
        check = {"complete": False, "testedPairs": tested, "candidatePairs": len(candidates), "reason": reason}
        if failed_pair is not None:
            check["failedPair"] = failed_pair
        return overlaps, check

    progress("inspection-complete", bodies=len(tags), testedPairs=tested, overlaps=len(overlaps))
    return overlaps, {"complete": True, "testedPairs": tested, "candidatePairs": len(candidates)}
