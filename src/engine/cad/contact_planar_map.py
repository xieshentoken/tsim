"""Finite planar source/native proofs. No point quadrature is used as area proof.

Only parallel trimmed source planes that contain the entire projected native
polygon qualify. OCCT face subtraction must leave no face, and an extruded
positive-gap prism must have no solid common with any original source solid.
All other shapes remain unresolved. No case/solver files are written.
"""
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
from contact_facet_probe import sha
from OCP.gp import gp_Pnt, gp_Vec
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeFace
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Common
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.TopExp import TopExp_Explorer
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID, TopAbs_REVERSED, TopAbs_FORWARD, TopAbs_IN
from OCP.TopoDS import TopoDS
from OCP.GeomAbs import GeomAbs_Plane


def dot(a, b):
    return sum(x*y for x, y in zip(a, b))


def has(shape, kind):
    return TopExp_Explorer(shape, kind).More()


def operation(cls, a, b):
    op = cls(a, b)
    op.Build()
    if not op.IsDone():
        raise ValueError("CAD Boolean failed")
    result = op.Shape()
    if not result.IsNull() and not BRepCheck_Analyzer(result).IsValid():
        raise ValueError("CAD Boolean returned invalid topology")
    return result


def polygon(points):
    wire = BRepBuilderAPI_MakePolygon()
    for point in points:
        wire.Add(gp_Pnt(*point))
    wire.Close()
    if not wire.IsDone():
        raise ValueError("Native polygon does not form a closed planar wire")
    maker = BRepBuilderAPI_MakeFace(wire.Wire(), True)
    if not maker.IsDone():
        raise ValueError("Native polygon has no planar face")
    return maker.Face()


def prove(job):
    original = json.loads(Path(job["auditJob"]).read_text())
    receipt = json.loads(Path(job["auditReceipt"]).read_text())
    work = Path(original["work"])
    if (sha(original["file"]) != receipt["sourceSha256"] or
            sha(work/"source.brep") != receipt["sourceBrepSha256"] or
            job["candidateSha256"] != receipt["candidateSha256"] or
            original["assignments"] != receipt["sourceAssignments"]):
        raise ValueError("Planar proof source/native identities changed")
    faces = json.loads(Path(job["facesFile"]).read_text())
    if not 0 < len(faces) <= 512:
        raise ValueError("Bounded planar proof face inventory exceeded")
    conductivity = job.get("conductivityWPerMK")
    if conductivity is not None and (not math.isfinite(conductivity) or conductivity <= 0):
        raise ValueError("Positive finite conductivity is required")
    shapes, bounds, _ = solid_inventory(work)
    assignments = {r["region"]: r["indices"] for r in original["assignments"]}
    tolerance = float(original["numericalToleranceMm"])
    planes = []
    for body, shape in enumerate(shapes):
        rows = []
        explorer = TopExp_Explorer(shape, TopAbs_FACE)
        while explorer.More():
            face = TopoDS.Face(explorer.Current())
            surface = BRepAdaptor_Surface(face, True)
            if surface.GetType() == GeomAbs_Plane and face.Orientation() in (TopAbs_FORWARD, TopAbs_REVERSED):
                plane = surface.Plane()
                normal = list(plane.Axis().Direction().Coord())
                if face.Orientation() == TopAbs_REVERSED:
                    normal = [-v for v in normal]
                rows.append((face, list(plane.Location().Coord()), normal))
            explorer.Next()
        planes.append(rows)

    def classify(row):
        points = row["pointsMm"]
        vector = row["areaVectorMm2"]
        area = math.hypot(*vector)
        normal = [v/area for v in vector]
        reference = points[0]
        # Planarity is only a numerical precondition; tolerance never converts a
        # measured nonzero source-plane gap into zero/contact.
        if any(abs(dot([p[i]-reference[i] for i in range(3)], normal)) > tolerance for p in points):
            return dict(status="unresolved_nonplanar_native_face")
        own = row["cellCentreMm"]
        other = row["neighbourCellCentreMm"]
        centres = [dot(p, normal) for p in (own, other)]
        if not centres[0] < centres[1]:
            return dict(status="unresolved_native_centre_order")
        for region, centre in zip((row["region"], row["neighbour"]), (own, other)):
            inside = [i for i, s in enumerate(shapes)
                      if all(bounds[i,a]-tolerance <= centre[a] <= bounds[i,a+3]+tolerance for a in range(3))
                      and BRepClass3d_SolidClassifier(s, gp_Pnt(*centre), tolerance).State() == TopAbs_IN]
            if len(inside) != 1 or inside[0] not in assignments[region]:
                return dict(status="unresolved_source_owner_membership")
        found = []
        for side, region in enumerate((row["region"], row["neighbour"])):
            candidates = []
            for body in assignments[region]:
                for face, location, outward in planes[body]:
                    if max(abs(outward[i]*(1 if side == 0 else -1)-normal[i]) for i in range(3)) > 1e-10:
                        continue
                    level = dot(location, normal)
                    if not centres[0] <= level <= centres[1]:
                        continue
                    projected = [[p[i]+normal[i]*(level-dot(p, normal)) for i in range(3)] for p in points]
                    projected_face = polygon(projected)
                    remainder = operation(BRepAlgoAPI_Cut, projected_face, face)
                    if not has(remainder, TopAbs_FACE):
                        candidates.append((body, level, projected_face))
            if len(candidates) != 1:
                return dict(status="unresolved_trimmed_planar_coverage", side=side, candidates=len(candidates))
            found.append(candidates[0])
        left, right = found
        gap = right[1]-left[1]
        if gap < 0:
            if not job.get("approvedIdealOverlap"):
                return dict(status="unresolved_source_overlap", sourcePlaneGapMm=gap)
            if abs(gap) <= tolerance:
                return dict(status="unresolved_numerical_gap", sourcePlaneGapMm=gap)
            prism = BRepPrimAPI_MakePrism(right[2], gp_Vec(*[-n*gap for n in normal])).Shape()
            for body, shape in enumerate(shapes):
                if body in (left[0], right[0]):
                    if has(operation(BRepAlgoAPI_Cut, prism, shape), TopAbs_SOLID):
                        return dict(status="unresolved_overlap_prism_not_inside_both_owners")
                elif has(operation(BRepAlgoAPI_Common, prism, shape), TopAbs_SOLID):
                    return dict(status="unresolved_overlap_prism_third_solid")
            return dict(status="planar_approved_overlap_contact_proved", sourcePlaneGapMm=gap,
                        sourceBodyIndices=[left[0],right[0]], m2KPerW=0.0,
                        proof="full-trimmed-planar-coverage-and-overlap-prism-contained-in-both-owners-only",
                        policy="explicit-source-and-region-bound-ideal-contact")
        if gap and gap <= tolerance:
            return dict(status="unresolved_numerical_gap", sourcePlaneGapMm=gap)
        if gap > 0:
            prism = BRepPrimAPI_MakePrism(left[2], gp_Vec(*[n*gap for n in normal])).Shape()
            for body, shape in enumerate(shapes):
                common = operation(BRepAlgoAPI_Common, prism, shape)
                if has(common, TopAbs_SOLID):
                    return dict(status="unresolved_gap_prism_occupied", sourceBodyIndex=body, sourcePlaneGapMm=gap)
        status = "planar_zero_contact_proved" if gap == 0 else "planar_positive_gap_proved"
        result = dict(status=status, sourcePlaneGapMm=gap, sourceBodyIndices=[left[0], right[0]],
                      proof="complete-projected-polygon-trimmed-plane-subtraction-and-all-solid-prism-exclusion")
        if gap == 0:
            result["m2KPerW"] = 0.0
        elif conductivity is not None:
            result["m2KPerW"] = gap*1e-3/conductivity
        return result

    results = []
    for row in faces:
        try:
            result = classify(row)
        except Exception as error:
            result = dict(status="unresolved_cad_operation", reason=str(error))
        results.append(dict(region=row["region"], neighbour=row["neighbour"], face=row["face"], neighbourFace=row["neighbourFace"], **result))
    if sha(original["file"]) != receipt["sourceSha256"] or sha(work/"source.brep") != receipt["sourceBrepSha256"]:
        raise ValueError("Planar source changed during area proofs")
    report = dict(schemaVersion=1, method="trimmed-planar-source-full-native-face-v1", sourceSha256=receipt["sourceSha256"],
                  sourceBrepSha256=receipt["sourceBrepSha256"], candidateSha256=receipt["candidateSha256"],
                  nativeGeometrySha256=sha(job["facesFile"]), numericalToleranceMm=tolerance, faces=results,
                  conductivityWPerMK=conductivity, physicalAdoption=False,
                  limits=["Finite OCCT planar topology proof only. Curved source faces, ambiguous source ownership, partial trims and source-occupied prisms remain unresolved.",
                          "Any supplied positive-gap law is steady one-dimensional continuum conduction with the explicitly supplied conductivity. Model applicability requires separate confirmation; no rarefaction, radiation or fluid motion is inferred.",
                          "OCCT Boolean operations use the source/model tolerances. This proof does not certify global mesh fidelity or overall thermal accuracy."])
    Path(job["output"]).write_text(json.dumps(report, indent=2, allow_nan=False))
    return report


if __name__ == "__main__":
    prove(json.loads(Path(sys.argv[1]).read_text()))
