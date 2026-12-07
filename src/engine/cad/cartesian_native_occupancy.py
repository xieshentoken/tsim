"""Assign actual OpenFOAM cell centres to verified STEP solids in millimetres."""
import argparse
import json
import multiprocessing
import os
import signal
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cartesian_sample import (np, solid_inventory, spans, point_fallback, Standard_Failure,
                              IntCurvesFace_ShapeIntersector)
from cartesian_verified_source import digest, verified_source


def classify_body(body, source, centres):
    shapes, bounds, volumes = source
    # Share near-identical axial rays and record the largest displacement.
    quantum = 1.e-8
    index, name = body["index"], body["region"]
    shape, b = shapes[index], bounds[index]
    selected = np.ones(len(centres), bool)
    for axis in range(3):
        selected &= (centres[:, axis] >= b[axis]) & (centres[:, axis] <= b[axis+3])
    indices = np.flatnonzero(selected)
    del selected
    raw = centres[indices]
    keys = np.rint(raw[:, :2] / quantum).astype(np.int64)
    order = np.lexsort((keys[:, 1], keys[:, 0]))
    ordered = keys[order]
    cuts = np.r_[0, np.flatnonzero(np.any(ordered[1:] != ordered[:-1], axis=1))+1, len(indices)]
    indices = indices[order]
    xyz = raw[order]
    inter = IntCurvesFace_ShapeIntersector()
    inter.Load(shape, 1.e-7)
    fallback = 0
    owned = np.zeros(len(indices), dtype=bool)
    displacement = 0.
    if len(xyz):
        low = np.minimum.reduceat(xyz[:, :2], cuts[:-1], axis=0)
        high = np.maximum.reduceat(xyz[:, :2], cuts[:-1], axis=0)
        anchors = xyz[cuts[:-1], :2]
        displacement = float(max((anchors-low).max(), (high-anchors).max()))
    for start, end in zip(cuts[:-1], cuts[1:]):
        if start == end:
            continue
        p = xyz[start:end]
        x, y = p[0, :2]
        try:
            intervals = spans(inter, x, y, b[2]-2, b[5]+2)
        except Standard_Failure:
            intervals = None
        if intervals is None:
            fallback += 1
            local = point_fallback(shape, x, y, p[:, 2], b)
        elif not intervals:
            continue
        else:
            picked = np.zeros(len(p), bool)
            for lo, hi in intervals:
                picked |= (p[:, 2] > lo) & (p[:, 2] < hi)
            local = np.flatnonzero(picked)
        if not len(local):
            continue
        owned[start + local] = True
    chosen = indices[owned].astype(np.int32 if len(centres) <= 2**31 else np.int64)
    row = dict(index=index, region=name, cadMm3=volumes[index], insideCentres=len(chosen),
               rays=max(0, len(cuts)-1), pointClassifiedRays=fallback,
               maxSharedRayCoordinateDeviationMm=displacement)
    print(f"Measured {name}: {len(chosen)} native centroids, {row['rays']} CAD rays", flush=True)
    return row, chosen


def read_centres(path):
    return np.memmap(path, dtype="<f8", mode="r").reshape(-1, 9)[:, :3]


def classify_group(request):
    # Each process owns its OCCT intersectors and BREP; only native centres are
    # memory mapped read-only. No OpenCASCADE objects cross process boundaries.
    work, geometry, bodies = request
    source = solid_inventory(work)
    centres = read_centres(geometry)
    return [classify_body(body, source, centres) for body in bodies]


def measure_bodies(work, geometry, bodies, workers):
    if workers == 1:
        source = solid_inventory(work)
        centres = read_centres(geometry)
        return [classify_body(body, source, centres) for body in bodies]
    groups = [bodies[i::workers] for i in range(workers)]
    with multiprocessing.get_context("spawn").Pool(workers) as pool:
        results = pool.map(classify_group, [(work, geometry, group) for group in groups])
    by_index = {row["index"]: (row, selected) for group in results for row, selected in group}
    return [by_index[body["index"]] for body in bodies]


def classify(job, geometry_path, output, workers=1):
    work, origin = verified_source(job)
    geometry_sha = digest(geometry_path)
    rows = geometry_path.stat().st_size
    if rows == 0 or rows % 72 or rows//72 > job["maxCells"]:
        raise ValueError("The native centroid array is incomplete or exceeds the cell budget.")
    centres = read_centres(geometry_path)
    if not np.isfinite(centres).all():
        raise ValueError("Native centroids must all be finite.")
    names = [job["fluidRegion"], *dict.fromkeys(row["region"] for row in job["bodies"])]
    if not 2 <= len(names) <= 256 or len(names) != len(set(names)):
        raise ValueError("Invalid native zone inventory.")
    zone = np.zeros(len(centres), np.uint8)
    reports = []
    count = min(workers, len(job["bodies"]))
    print(f"Classifying {len(job['bodies'])} bodies using {count} CAD worker(s)", flush=True)
    for row, chosen in measure_bodies(work, geometry_path, job["bodies"], count):
        label = names.index(row["region"])
        previous = zone[chosen]
        duplicate = previous[(previous != 0) & (previous != label)]
        ids, counts = np.unique(duplicate, return_counts=True)
        row["overlapsWith"] = {names[i]: int(n) for i, n in zip(ids, counts)}
        zone[chosen[previous == 0]] = label
        reports.append(row)
    if any(v == 0 for v in np.bincount(zone, minlength=len(names))):
        raise ValueError("The proposed resolution lost an entire declared CAD region.")
    if digest(geometry_path) != geometry_sha:
        raise ValueError("Native mesh centroids changed during CAD classification.")
    if verified_source(job)[1] != origin:
        raise ValueError("The verified CAD source changed during centroid classification.")
    zone.tofile(output)
    return dict(schemaVersion=1, method="native-centroid-cad-rays", sourceHash=job["sourceHash"],
                sourceSha256=job["sourceHash"], geometrySha256=geometry_sha, labelsSha256=digest(output),
                cells=len(zone), regionNames=names, bodyOrderSha256=origin["inventorySha256"], regions=reports, contactAccepted=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--job", type=Path, required=True)
    parser.add_argument("--geometry", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--workers", type=int, choices=range(1, 5), help="Number of independent CAD processes")
    args = parser.parse_args()
    # Desktop cancellation uses SIGTERM. Unwinding the Pool context stops and
    # joins children before the app considers this operation cancelled.
    def stop(signum, frame):
        raise InterruptedError("CAD centroid classification cancelled.")
    signal.signal(signal.SIGTERM, stop)
    if args.output.exists() or args.report.exists():
        raise FileExistsError("Choose a fresh native material assignment.")
    workers = args.workers or (min(3, os.cpu_count() or 1) if args.geometry.stat().st_size >= 72_000_000 else 1)
    result = classify(json.loads(args.job.read_text()), args.geometry, args.output, workers)
    args.report.write_text(json.dumps(result, indent=2))
