"""Verify bounded positive facet-ray interiors against every original CAD solid.

An empty directed source segment is a refinement witness, never a native fluid
cell, minimum separation, connected film, contact law or resistance assignment.
"""
import collections
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
for key in ("THERMAL_OCP_PYTHON_DIR", "THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ[key])
from cartesian_sample import solid_inventory
from contact_facet_probe import sha
from OCP.gp import gp_Pnt, gp_Dir, gp_Lin
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.IntCurveSurface import IntCurveSurface_TransitionOnCurve as Transition


def verify(job):
    report = json.loads(Path(job["probeReport"]).read_text())
    original = json.loads(Path(job["auditJob"]).read_text())
    work = Path(original["work"])
    if (sha(original["file"]) != report["sourceSha256"] or
            sha(work/"source.brep") != report["sourceBrepSha256"] or
            sha(job["facesFile"]) != report["nativeGeometrySha256"] or
            report["candidateSha256"] != job["candidateSha256"]):
        raise ValueError("Source, native quadrature or existing probe identity changed.")
    if original["assignments"] != report.get("sourceAssignments"):
        raise ValueError("Source body and region identities differ from the bound facet probes.")
    faces = {(f["region"], f["neighbour"], f["face"]): f for f in json.loads(Path(job["facesFile"]).read_text())}
    probes = [(f, i, p) for f in report["faces"] for i, p in enumerate(f["probes"]) if p["category"] == "positive_normal_gap"]
    if len(probes) > 5000:
        raise ValueError("Bounded source-void probe budget exceeded.")
    print("Reloading the independently bound original source solids for bounded segment exclusions.",flush=True)
    shapes, bounds, _ = solid_inventory(work)
    tolerance = report["numericalToleranceMm"]
    extent = 1 + sum(float(bounds[:, i+3].max()-bounds[:, i].min())**2 for i in range(3))**.5
    crossers = []
    for shape in shapes:
        cross = IntCurvesFace_ShapeIntersector()
        cross.Load(shape, tolerance)
        crossers.append(cross)

    def intersections(body, origin, normal, low, high):
        cross = crossers[body]
        cross.Perform(gp_Lin(gp_Pnt(*origin), gp_Dir(*normal)), -extent, extent)
        if not cross.IsDone():
            return "ambiguous"
        events = []
        for i in range(1, cross.NbPnt()+1):
            position = float(cross.WParameter(i))
            transition = cross.Transition(i)
            sign = 1 if transition == Transition.IntCurveSurface_In else -1 if transition == Transition.IntCurveSurface_Out else 0
            if not sign and low <= position <= high:
                return "touch"
            if sign:
                events.append((position, sign))
        groups = []
        for position, sign in sorted(events):
            if groups and abs(position-groups[-1][0]) <= tolerance:
                groups[-1][1] += sign
            else:
                groups.append([position, sign])
        inside, start, occupied = False, None, False
        for position, sign in groups:
            if not sign:
                if low <= position <= high:
                    return "touch"
                continue
            if (sign > 0) == inside:
                return "ambiguous"
            if sign > 0:
                start = position
            elif min(position, high) > max(start, low):
                occupied = True
            inside = not inside
        return "ambiguous" if inside else "occupied" if occupied else "clear"

    results = []
    for face, index, probe in probes:
        native = faces[(face["region"], face["neighbour"], face["face"])]
        facet = next(f for f in native["quadrature"]["facets"] if f["index"] == probe["facet"])
        origin, normal = probe["pointMm"], facet["normal"]
        left, right = probe["endpointOffsetsMm"]
        low, high = left+tolerance, right-tolerance
        start = [v+low*n for v, n in zip(origin, normal)]
        end = [v+high*n for v, n in zip(origin, normal)]
        occupied, unresolved = [], []
        if low < high:
            for body in range(len(shapes)):
                # Exact source bounds reject unrelated bodies before OCCT work.
                if any(max(start[a], end[a])+tolerance < bounds[body,a] or min(start[a], end[a])-tolerance > bounds[body,a+3] for a in range(3)):
                    continue
                state = intersections(body, origin, normal, low, high)
                if state == "occupied":
                    occupied.append(body)
                elif state != "clear":
                    unresolved.append(dict(body=body, reason=state))
        status = "unresolved_endpoint_tolerance" if low >= high else "occupied_by_source" if occupied else "unresolved_source_touch_or_ray" if unresolved else "source_free_open_segment"
        results.append(dict(regions=[face["region"],face["neighbour"]],face=face["face"],neighbourFace=face["neighbourFace"],probe=index,facet=probe["facet"],
                            status=status, sourceGapMm=probe["sourceGapMm"], openInteriorStartMm=start, openInteriorEndMm=end,
                            endpointExclusionMm=tolerance, occupiedSourceBodyIndices=occupied, unresolved=unresolved,
                            actualAssignedSourceMembershipAgrees=face["actualSourceOwnershipAgrees"],
                            usableAsLocalRefinementWitness=status == "source_free_open_segment" and face["actualSourceOwnershipAgrees"]))
        if len(results) % 50 == 0:
            print(json.dumps(dict(checkedSourceSegments=len(results),total=len(probes))),flush=True)
    if sha(original["file"]) != report["sourceSha256"] or sha(work/"source.brep") != report["sourceBrepSha256"]:
        raise ValueError("Source changed during source-void verification.")
    result = dict(schemaVersion=1,method="all-source-solid-open-directed-segment-v1",sourceSha256=report["sourceSha256"],sourceBrepSha256=report["sourceBrepSha256"],
                  candidateSha256=report["candidateSha256"],probeReportSha256=sha(job["probeReport"]),nativeGeometrySha256=report["nativeGeometrySha256"],
                  categories=dict(collections.Counter(r["status"] for r in results)),segments=results,physicalAdoption=False,
                  limits=["Only previously measured positive bounded facet probes are checked; no assertion covers the remaining face area.",
                          "Every original source solid is excluded along the open directed ray interior, subject to the explicit endpoint exclusion and OCCT tolerance. Tangencies and ambiguous rays remain unresolved.",
                          "Source-free segments are local refinement witnesses, not native fluid cells, fluid connectivity, minimum CAD separation, curved-film thickness or transmission resistance."])
    Path(job["output"]).write_text(json.dumps(result,indent=2,allow_nan=False))
    print(json.dumps(dict(probes=len(results),categories=result["categories"])),flush=True)
    return result


if __name__ == "__main__":
    verify(json.loads(Path(sys.argv[1]).read_text()))
