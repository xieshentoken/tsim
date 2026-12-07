"""Bounded source probes on individual native face facets; never contact adoption.

The input references an already source-bound BREP audit, plus separately exported
OpenFOAM cell centres. No native candidate files are written. Discrete quadrature
does not prove the sign over the complete facet or model the intervening fluid.
"""
import collections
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
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.TopAbs import TopAbs_IN, TopAbs_ON


def sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024*1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def probe(job):
    original = json.loads(Path(job["auditJob"]).read_text())
    receipt = json.loads(Path(job["auditReceipt"]).read_text())
    work = Path(original["work"])
    if (sha(original["file"]) != receipt["sourceSha256"] or
            sha(work/"source.brep") != receipt["sourceBrepSha256"] or
            job["candidateSha256"] != receipt["candidateSha256"]):
        raise ValueError("Source, BREP or native audit identity changed.")
    if original["assignments"] != receipt.get("sourceAssignments"):
        raise ValueError("Source body and region identities differ from the bound original audit.")
    faces = json.loads(Path(job["facesFile"]).read_text())
    if not 0 < len(faces) <= 512 or sum(len(f["quadrature"]["facets"])*3 for f in faces) > 50_000:
        raise ValueError("Facet source-probe budget exceeded.")
    shapes, bounds, _ = solid_inventory(work)
    assignments = {r["region"]: r["indices"] for r in original["assignments"]}
    tolerance = float(original["numericalToleranceMm"])
    extent = 1 + math.sqrt(sum(float(bounds[:, a+3].max()-bounds[:, a].min())**2 for a in range(3)))
    crossers = []
    for shape in shapes:
        cross = IntCurvesFace_ShapeIntersector()
        cross.Load(shape, tolerance)
        crossers.append(cross)

    def intervals(body, point, normal):
        cross = crossers[body]
        cross.Perform(gp_Lin(gp_Pnt(*point), gp_Dir(*normal)), -extent, extent)
        if not cross.IsDone():
            return None
        events = []
        for i in range(1, cross.NbPnt()+1):
            transition = cross.Transition(i)
            sign = 1 if transition == Transition.IntCurveSurface_In else -1 if transition == Transition.IntCurveSurface_Out else 0
            if sign:
                events.append((float(cross.WParameter(i)), sign))
        groups = []
        for position, sign in sorted(events):
            if groups and abs(position-groups[-1][0]) <= tolerance:
                groups[-1][1] += sign
            else:
                groups.append([position, sign])
        start, inside, spans = None, False, []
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
        return None if inside else spans

    def ownership(region, point):
        inside, on = [], []
        for body in assignments[region]:
            state = BRepClass3d_SolidClassifier(shapes[body], gp_Pnt(*point), tolerance).State()
            if state == TopAbs_IN:
                inside.append(body)
            if state == TopAbs_ON:
                on.append(body)
        return dict(inside=inside, on=on, definite=len(inside) == 1 and not on)

    def classify(face, facet, sample):
        point, normal = sample["pointMm"], facet["normal"]
        if abs(math.hypot(*normal)-1) > 1e-9:
            raise ValueError("Invalid native facet normal.")
        coordinate = lambda xyz: sum((v-o)*n for v, o, n in zip(xyz, point, normal))
        positions = [coordinate(face[key]) for key in ("cellCentreMm", "neighbourCellCentreMm")]
        if not positions[0] < 0 < positions[1]:
            return dict(category="unresolved_native_centres_do_not_straddle_facet")
        chosen = []
        for region, cell in zip((face["region"], face["neighbour"]), positions):
            candidates = []
            for body in assignments[region]:
                spans = intervals(body, point, normal)
                if spans is None:
                    return dict(category="source_ray_ambiguous")
                candidates.extend(span for span in spans if span[0]-tolerance <= cell <= span[1]+tolerance)
            if not candidates:
                return dict(category="source_projection_missing")
            if len(candidates) != 1:
                return dict(category="conflicting_source_assignment")
            chosen.append(candidates[0])
        left, right = chosen
        if left[0] > tolerance or right[1] < -tolerance:
            return dict(category="conflicting_source_assignment")
        gap = right[0]-left[1]
        raw_sign = "positive" if gap > 0 else "negative" if gap < 0 else "zero"
        # Never map tolerance-sized signed values to physical contact.
        category = "unresolved_numerical_sign" if gap and abs(gap) <= tolerance else raw_sign+"_normal_gap"
        return dict(category=category, gapSign=raw_sign, sourceGapMm=gap,
                    sourceBodyIndices=[left[2], right[2]], endpointOffsetsMm=[left[1], right[0]],
                    nativeCentroidOwnershipVerified=all(v["definite"] for v in face["ownership"]))

    results = []
    for face in faces:
        face["ownership"] = [ownership(face["region"], face["cellCentreMm"]),
                             ownership(face["neighbour"], face["neighbourCellCentreMm"])]
        categories = collections.Counter()
        area = collections.Counter()
        probes = []
        for facet in face["quadrature"]["facets"]:
            for sample in facet["samples"]:
                result = classify(face, facet, sample)
                categories[result["category"]] += 1
                area[result["category"]] += sample["weightMm2"]
                probes.append(dict(facet=facet["index"], **sample, **result))
        signed = {p["gapSign"] for p in probes if "gapSign" in p}
        definite = {p["category"] for p in probes if p["category"] in ("positive_normal_gap", "negative_normal_gap", "zero_normal_gap")}
        results.append(dict(region=face["region"], neighbour=face["neighbour"], face=face["face"],
                            neighbourFace=face["neighbourFace"], previousCategory=face["previousCategory"],
                            vertices=len(face["pointsMm"]), warpageMm=face["quadrature"]["warpageMm"],
                            nativeAreaMm2=face["quadrature"]["nativeAreaMm2"],
                            facetedAreaMm2=face["quadrature"]["areaMm2"], ownership=face["ownership"],
                            categories=dict(categories), sampledAreaWeightsMm2=dict(area),
                            sampledRawSignsMixed=len(signed) > 1, sampledResolvedSignsMixed=len(definite) > 1,
                            sampledProjectionMissing=categories["source_projection_missing"] > 0,
                            sampledOutsideNumericalTolerance=any(abs(p.get("sourceGapMm", 0)) > tolerance for p in probes),
                            actualSourceOwnershipAgrees=all(v["definite"] for v in face["ownership"]), probes=probes))
    report = dict(schemaVersion=1, method="bounded-native-facet-source-probes-v1",
                  sourceSha256=receipt["sourceSha256"], sourceBrepSha256=receipt["sourceBrepSha256"],
                  candidateSha256=receipt["candidateSha256"], auditReceipt=job["auditReceipt"],
                  auditReceiptSha256=sha(job["auditReceipt"]), sourceAssignments=original["assignments"],
                  nativeGeometrySha256=sha(job["facesFile"]), numericalToleranceMm=tolerance,
                  faces=results, physicalAdoption=False,
                  limits=["Bounded selected unresolved faces only; degree-two quadrature on the native vertex-mean triangle fan is sampled CAD evidence, not complete CAD area integration.",
                          "OpenFOAM's actual cell centres select unique source intervals by normal projection. Missing, ambiguous and conflicting projections remain unresolved.",
                          "Positive gaps, negative overlaps, exact zero and numerical signs retain separate categories. No face, material or contact law is adopted.",
                          "Directed normal-ray distance is neither CAD minimum separation nor curved-film thickness; sampled weights cannot establish a transmission resistance.",
                          "Native-centroid ownership records membership within each declared source assignment, not uniqueness across all other source solids."])
    Path(job["output"]).write_text(json.dumps(report, indent=2, allow_nan=False))
    print(json.dumps(dict(faces=len(results), probes=sum(len(f["probes"]) for f in results))))
    return report


if __name__ == "__main__":
    probe(json.loads(Path(sys.argv[1]).read_text()))
