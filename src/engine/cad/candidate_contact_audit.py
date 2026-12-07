"""Audit actual native candidate face centres against independently reloaded source solids.

This records signed directional source gaps. It never assigns a thermal contact law,
merges a positive gap into contact, or approves a source overlap.
"""
import collections
import datetime
import functools
import hashlib
import json
import math
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
for key in ("THERMAL_OCP_PYTHON_DIR", "THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ[key])
from cartesian_sample import solid_inventory
from OCP.gp import gp_Pnt, gp_Dir, gp_Lin
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.IntCurveSurface import IntCurveSurface_TransitionOnCurve as Transition


def audit(job):
    work = Path(job["work"])
    method = job.get("method", "occt-axis-ray-native-face-centres-v1")
    if method not in ("occt-axis-ray-native-face-centres-v1", "occt-normal-ray-native-polyhedra-v2"):
        raise ValueError("Unsupported native contact measurement method.")
    shapes, bounds, _ = solid_inventory(work)
    source_sha = hashlib.sha256(Path(job["file"]).read_bytes()).hexdigest()
    if source_sha != job["sourceHash"]:
        raise ValueError("The source STEP changed while auditing native contact rays.")
    assignments = {row["region"]: row for row in job["assignments"]}
    tolerance = float(job["numericalToleranceMm"])
    crosses = []
    for shape in shapes:
        cross = IntCurvesFace_ShapeIntersector()
        cross.Load(shape, tolerance)
        crosses.append(cross)
    ray_bounds = [(float(bounds[:, axis].min()) - 1, float(bounds[:, axis+3].max()) + 1) for axis in range(3)]

    @functools.lru_cache(maxsize=100_000)
    def intervals(body, point, direction, extent):
        cross = crosses[body]
        cross.Perform(gp_Lin(gp_Pnt(*point), gp_Dir(*direction)), *extent)
        if not cross.IsDone():
            return None
        events = []
        for index in range(1, cross.NbPnt()+1):
            transition = cross.Transition(index)
            sign = 1 if transition == Transition.IntCurveSurface_In else -1 if transition == Transition.IntCurveSurface_Out else 0
            if sign:
                events.append((float(cross.WParameter(index)), sign))
        groups = []
        for position, sign in sorted(events):
            if groups and abs(position-groups[-1][0]) <= tolerance:
                groups[-1][1] += sign
            else:
                groups.append([position, sign])
        inside = False
        start = None
        spans = []
        for position, sign in groups:
            if not sign:
                continue
            if (sign > 0) == inside:
                return None
            if sign > 0:
                start = position
            else:
                spans.append((start, position, body))
            inside = not inside
        return None if inside else tuple(spans)

    span = 1 + math.sqrt(sum((hi-lo)**2 for lo, hi in ray_bounds))

    def region_spans(region, origin, direction, extent):
        result = []
        for body in assignments[region]["indices"]:
            spans = intervals(body, origin, direction, extent)
            if spans is None:
                return None
            result.extend(spans)
        return result

    def classify(row):
        axis = row["axis"]
        centre = row["centreMm"]
        if axis is not None:
            origin = tuple(0.0 if i == axis else x for i, x in enumerate(centre))
            direction = tuple(1.0 if i == axis else 0.0 for i in range(3))
            extent = ray_bounds[axis]
            owner_is_lower = row["direction"] > 0
            coordinate = lambda xyz: xyz[axis]
        elif row.get("normal") and method.endswith("-v2"):
            origin = tuple(centre)
            direction = tuple(row["normal"])
            if abs(math.sqrt(sum(x*x for x in direction))-1) > 1e-9:
                raise ValueError("Invalid native face unit normal.")
            extent = (-span, span)
            owner_is_lower = True
            coordinate = lambda xyz: sum((v-o)*n for v,o,n in zip(xyz,origin,direction))
        else:
            return dict(category="unsupported_native_polygon", reason="A supported planar native face normal is unavailable.")
        lower, upper = (row["region"], row["neighbour"]) if owner_is_lower else (row["neighbour"], row["region"])
        left = region_spans(lower, origin, direction, extent)
        right = region_spans(upper, origin, direction, extent)
        if left is None or right is None:
            return dict(category="source_ray_ambiguous", reason="OCCT ray crossings do not form unambiguous solid intervals.")
        if not left or not right:
            return dict(category="source_projection_missing", reason="A candidate material assignment has no source solid on this face-centre ray.")
        own_centre, other_centre = row.get("cellCentreMm"), row.get("neighbourCellCentreMm")
        if own_centre is None or other_centre is None:
            return dict(category="unsupported_native_cell", reason="Reciprocal native polyhedral owner-cell centroids could not be verified.")
        lower_centre, upper_centre = (own_centre, other_centre) if owner_is_lower else (other_centre, own_centre)
        left = [span for span in left if span[0] <= coordinate(lower_centre)+tolerance and span[1] >= coordinate(lower_centre)-tolerance]
        right = [span for span in right if span[0] <= coordinate(upper_centre)+tolerance and span[1] >= coordinate(upper_centre)-tolerance]
        if not left or not right:
            return dict(category="source_projection_missing", reason="A measured native adjacent-cell centre is outside its assigned source interval on this face-centre ray.")
        if len(left) != 1 or len(right) != 1:
            return dict(category="conflicting_source_assignment", reason="Multiple source intervals contain a measured native adjacent-cell centre.")
        left, right = left[0], right[0]
        gap = float(right[0]-left[1])
        sign = "positive" if gap > 0 else "negative" if gap < 0 else "zero"
        category = sign + ("_axial_gap" if axis is not None else "_normal_gap")
        reason = None
        if left[0] > coordinate(centre)+tolerance or right[1] < coordinate(centre)-tolerance:
            category = "conflicting_source_assignment"
            reason = "The source interval lies on the opposite side of the native assigned material face."
        return dict(category=category, reason=reason, gapSign=sign, sourceGapMm=gap,
                    withinNumericalTolerance=abs(gap) <= tolerance,
                    lowerRegion=lower, upperRegion=upper,
                    sourceBodyIndices=[left[2], right[2]],
                    sourceCadNames=[job["inventory"][left[2]]["cadName"], job["inventory"][right[2]]["cadName"]],
                    sourceIntervalEndpointsMm=[left[1], right[0]],
                    endpointOffsetsMm=[left[1]-coordinate(centre), right[0]-coordinate(centre)])

    pairs = {}
    for pair in job["pairs"]:
        key = (pair["region"], pair["neighbour"])
        target = pairs.setdefault(key, dict(regions=list(key), bodyIds=[assignments[name]["bodyId"] for name in key],
                                           totalFaces=0, auditedFaces=0, auditedAreaMm2=0.0,
                                           categories=collections.Counter(), gapSigns=collections.Counter(),
                                           belowToleranceNonzeroFaces=0, witnesses=[]))
        target["totalFaces"] += pair["count"]
    categories, gap_signs = collections.Counter(), collections.Counter()
    audited = 0
    area = 0.0
    with Path(job["samplesFile"]).open() as samples:
        for line in samples:
            if not line.strip():
                continue
            row = json.loads(line)
            result = classify(row)
            pair = pairs[(row["region"], row["neighbour"])]
            category = result["category"]
            sign = result.get("gapSign", "unavailable")
            categories[category] += 1
            gap_signs[sign] += 1
            pair["categories"][category] += 1
            pair["gapSigns"][sign] += 1
            pair["auditedFaces"] += 1
            pair["auditedAreaMm2"] += row["areaMm2"]
            area += row["areaMm2"]
            audited += 1
            if sign != "unavailable":
                gap = result["sourceGapMm"]
                pair["minGapMm"] = min(pair.get("minGapMm", gap), gap)
                pair["maxGapMm"] = max(pair.get("maxGapMm", gap), gap)
                if gap and result["withinNumericalTolerance"]:
                    pair["belowToleranceNonzeroFaces"] += 1
            # Keep a representative witness for each category before filling the bounded tail.
            seen = {w["category"] for w in pair["witnesses"]}
            if category not in seen or len(pair["witnesses"]) < 12:
                if len(pair["witnesses"]) >= 24:
                    pair["witnesses"].pop()
                pair["witnesses"].append({**row, **result})
    if audited != job["sampledFaces"]:
        raise ValueError("The audit did not consume its full native face-centre sample inventory.")
    complete = audited == job["totalFaces"]
    coverage = dict(totalFaces=job["totalFaces"], auditedFaces=audited, complete=complete,
                    samplingStride=job["stride"], auditedAreaMm2=area)
    if complete:
        coverage["totalAreaMm2"] = area
    result = dict(schemaVersion=1, sourceSha256=source_sha, candidateSha256=job["candidateSha256"],
                  sourceBrepSha256=hashlib.sha256((work/"source.brep").read_bytes()).hexdigest(),
                  createdAt=datetime.datetime.now(datetime.timezone.utc).isoformat(), caseDir=job["caseDir"],
                  file=job["output"], numericalToleranceMm=tolerance, coverage=coverage,
                  categories=dict(categories), gapSigns=dict(gap_signs), pairs=list(pairs.values()),
                  sourceAssignments=job["assignments"], sourceInspection=job.get("sourceInspection"),
                  method=method,
                  limits=["Planar polygons use their area centroids and adjacent planar-faced polyhedra use volume centroids. Reciprocal polygons must have identical vertex cycles up to reversal and rotation. Sloping faces are probed along the outward mesh normal. The source-interval check uses projected neighbouring cell centres; an unresolved projection is retained."
                          if method.endswith("-v2") else "Axial rectangular faces use their centres and adjacent orthogonal cells use box centres. The vertex bounds identify reciprocal faces.",
                          "Face-centre source rays do not integrate the complete face or establish a thermal contact law.",
                          "All nonzero directed ray gaps retain their raw sign. Small nonzero values within the stated OCCT numerical tolerance remain unresolved; they are never merged into zero/contact.",
                          "Positive source gaps and negative source overlaps require independent engineering review. This audit grants no geometry, contact, or thermal acceptance."])
    Path(job["output"]).write_text(json.dumps(result, indent=2, allow_nan=False))
    print(json.dumps(dict(auditedFaces=audited, totalFaces=job["totalFaces"], categories=dict(categories))), flush=True)


if __name__ == "__main__":
    audit(json.loads(Path(sys.argv[1]).read_text()))
