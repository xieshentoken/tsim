"""Exercise frozen paired trim authorization through the normal native STEP worker."""

import argparse
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
from shutil import copyfile
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCone
from OCP.BRepTools import BRepTools
from OCP.Geom import Geom_RectangularTrimmedSurface
from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cone, GeomAbs_Plane
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.GeomConvert import GeomConvert
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SOLID
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.collections import HArray1_gp_Pnt
from OCP.gp import gp_Pnt, gp_Vec

from assembly_step import inventory, read_step, subshapes, write_step
from cad_reconstruction import topology_copy
from cad_validity import indexed
from reconstruction_conic_scope import source_curve_digest
from reconstruction_curves import edge_range, interpolate, interval_samples


def shared_edge(first, second):
    edge, = [TopoDS.Edge(e.Oriented(TopAbs_FORWARD)) for e in subshapes(first, TopAbs_EDGE)
             if any(e.IsSame(other) for other in subshapes(second, TopAbs_EDGE))]
    return edge


def off_support_conic(source):
    result, ((_, faces), _, _) = topology_copy(source)
    cone, = [face for face in faces if BRepAdaptor_Surface(face, False).GetType() == GeomAbs_Cone]
    cap, = [face for face in faces if BRepAdaptor_Surface(face, False).GetType() == GeomAbs_Plane
            and abs(BRepAdaptor_Surface(face, False).Plane().Location().Z() - 2.) < 1e-12]
    boundary = shared_edge(cone, cap)
    builder = BRep_Builder()
    support = BRep_Tool.Surface_s(cap)
    rails = []
    for raw in subshapes(cap, TopAbs_EDGE):
        edge = TopoDS.Edge(raw.Oriented(TopAbs_FORWARD))
        limits = BRep_Tool.Range_s(edge, cap)
        rails.append((edge, BRep_Tool.CurveOnSurface_s(edge, cap, *limits), limits))
    a, b, c, d = BRepTools.UVBounds_s(cap)
    spline = GeomConvert.SurfaceToBSplineSurface_s(
        Geom_RectangularTrimmedSurface(support, a - 1, b + 1, c - 1, d + 1))
    builder.UpdateFace(cap, spline, TopLoc_Location(), BRep_Tool.Tolerance_s(cap))
    for edge, pcurve, limits in rails:
        builder.UpdateEdge(edge, pcurve, cap, 0.)
        builder.Range(edge, cap, *limits)

    original, first, last = edge_range(boundary)
    cone_trim = BRep_Tool.CurveOnSurface_s(boundary, cone, first, last)
    builder.UpdateEdge(boundary, cone_trim, cone, 0.)
    builder.Range(boundary, cone, first, last)
    center = first + .1411 * (last - first)
    width = 5e-5 * (last - first)
    parameters = sorted(set(interval_samples(first, last, 257) + [center - width, center, center + width]))
    points = [original.Value(t) for t in parameters]
    points[parameters.index(center)].Translate(gp_Vec(0., 0., 2e-7))
    guide = interpolate(parameters, points, HArray1_gp_Pnt, GeomAPI_Interpolate)
    builder.UpdateEdge(boundary, guide, TopLoc_Location(), 0.)
    builder.Range(boundary, first, last, True)
    return result


def create_fixture(filename):
    cone = BRepPrimAPI_MakeCone(1.25, .85, 2., 1.05).Shape()
    box = BRepPrimAPI_MakeBox(gp_Pnt(-3., -3., .5), 6., 6., 2.5).Shape()
    pocket, = subshapes(BRepAlgoAPI_Cut(box, cone).Shape(), TopAbs_SOLID)
    other = BRepPrimAPI_MakeBox(gp_Pnt(7., 4., 2.), .5, .5, .5).Shape()
    doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    XCAFDoc_DocumentTool.SetLengthUnit_s(doc, .001)
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    for shape, name in ((off_support_conic(cone), "Inner conic fixture"),
                        (off_support_conic(pocket), "Conic cavity fixture"), (other, "Protected fixture body")):
        TDataStd_Name.Set_s(tool.AddShape(shape, False), TCollection_ExtendedString(name))
    write_step(doc, str(filename))


def read_binding(filename, digest):
    _, instances, _ = inventory(read_step(str(filename)))
    guides, perimeters = [], []
    for instance in instances[:2]:
        faces, edges = [indexed(instance.shape, kind) for kind in (TopAbs_FACE, TopAbs_EDGE)]
        kinds = {BRepAdaptor_Surface(TopoDS.Face(faces.FindKey(i)), False).GetType(): i
                 for i in range(1, faces.Extent() + 1)}
        pair = [kinds[GeomAbs_Cone], kinds[GeomAbs_BSplineSurface]]
        first, second = [TopoDS.Face(faces.FindKey(i)) for i in pair]
        edge = shared_edge(first, second)
        guides.append({"faceIndices": pair, "edgeIndex": edges.FindIndex(edge), "guideSha256": source_curve_digest(edge)})
        perimeters.append([sorted(edges.FindIndex(e) for e in subshapes(face, TopAbs_EDGE)) for face in (first, second)])
    return {"sourceSha256": digest, "bodyIndices": [0, 1], "instancePaths": [list(row.path) for row in instances[:2]],
            "facePairs": [{"faceIndices": [g["faceIndices"][i] for g in guides],
                           "edgeIndices": [bound[i] for bound in perimeters]} for i in range(2)],
            "boundaryPairs": [guides]}


def run_worker(worker, directory, command, inputs, tag):
    out = directory / f"{tag}.json"
    job = directory / f"{tag}-job.json"
    job.write_text(json.dumps({**inputs, "out": str(out), "requestId": str(uuid4())}))
    subprocess.run([sys.executable, "-B", str(worker), command, str(job)], check=True)
    return json.loads(out.read_text())


def mesh_candidate(worker, directory, candidate):
    directory.mkdir()
    retained = directory / "scoped-conic-candidate.step"
    copyfile(candidate, retained)
    regions = ["inner", "cavity", "protected"]
    result = run_worker(worker, directory, "mesh", {
        "file": str(retained), "msh": str(directory / "scoped-conic-fixture.msh"),
        "bodies": [{"index": i, "region": name} for i, name in enumerate(regions)],
        "patches": [], "sizes": dict.fromkeys(regions, .00035), "curvatureElements": 16, "minSize": .0002,
        "strictMesh": {"maxCells": 100_000},
    }, "scoped-conic-mesh")
    assert result["ok"], result
    mesh = result["result"]
    assert set(mesh["cells"]) == set(regions) and all(value > 0 for value in mesh["cells"].values())
    assert mesh["interfaces"] == [["cavity", "inner"]] and mesh["interfaceFaces"][0]["faces"] > 0


def check_scope(worker, directory, mesh_dir=None):
    source = directory / "three-source-occurrences.step"
    create_fixture(source)
    digest = sha256(source.read_bytes()).hexdigest()
    inputs = {"file": str(source), "sourceSha256": digest, "bodyIndices": [0, 1], "maxTimeMs": 300_000}
    approval = {"pairedConicTrims": read_binding(source, digest)}
    validity = run_worker(worker, directory, "diagnoseCadValidity", inputs, "diagnosis")
    probe = run_worker(worker, directory, "probe", inputs, "probe")
    assert validity["ok"] and probe["ok"], (validity, probe)
    validity, probe = ({**row["result"], "evidenceId": str(uuid4())} for row in (validity, probe))
    request = {**inputs, "protection": approval, "cadValidityEvidenceId": validity["evidenceId"],
               "geometryProbeEvidenceId": probe["evidenceId"], "cadValidityEvidence": validity, "geometryProbeEvidence": probe,
               "evidenceHashes": {key: sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()
                                  for key, row in (("validity", validity), ("probe", probe))}}
    candidate = directory / "scoped-conic-candidate.step"
    result = run_worker(worker, directory, "repairReconstruction", {**request, "candidateStep": str(candidate)}, "approved")
    assert result["ok"] and candidate.is_file(), result
    verification = result["result"]["verification"]
    assert verification["nativeExact"] and verification["stepReadbackExact"] and not verification["toleranceIncrease"]
    assert verification["protectedOccurrenceCount"] == 1 and len(verification["pairedConicTrims"]["contacts"]) == 2
    assert [row["modifiedEdgeCount"] for row in verification["selected"]] == [1, 1]
    assert sha256(source.read_bytes()).hexdigest() == digest

    rejected = {}
    variants = {
        "forged-guide": (lambda s: s["boundaryPairs"][0][1].update(guideSha256="1" * 64), "3D curve differs"),
        "missing-guide": (lambda s: s.update(boundaryPairs=[]), "explicit original curve bindings"),
        "unapproved-face": (lambda s: s["boundaryPairs"][0][0].update(faceIndices=[999, 998]), "approved frozen contact perimeter"),
        "foreign-occurrence": (lambda s: s["bodyIndices"].__setitem__(1, 2), "precisely the two selected occurrences"),
        "wrong-occurrence-path": (lambda s: s["instancePaths"].__setitem__(0, ["wrong instance"]), "occurrence path differs"),
        "wrong-source": (lambda s: s.update(sourceSha256="1" * 64), "current frozen STEP"),
    }
    for name, (change, message) in variants.items():
        modified = deepcopy(request)
        change(modified["protection"]["pairedConicTrims"])
        absent = directory / f"{name}-must-not-exist.step"
        outcome = run_worker(worker, directory, "repairReconstruction", {**modified, "candidateStep": str(absent)}, name)
        assert not outcome["ok"] and not absent.exists() and message in outcome["error"], outcome
        rejected[name] = outcome["error"]
    if mesh_dir is not None:
        mesh_candidate(worker, mesh_dir, candidate)
    return {"protection": {"schemaVersion": 1, "sourceSha256": digest, "bodyIndices": [0, 1], "protection": approval},
            "approvedResult": result["result"], "rejected": rejected}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--mesh-dir", type=Path, help="Save the accepted STEP and its Gmsh mesh in a new directory.")
    options = parser.parse_args()
    with TemporaryDirectory(prefix="thermal-paired-conic-test-") as scratch:
        mesh_dir = options.mesh_dir.absolute() if options.mesh_dir else None
        report = check_scope(options.worker.absolute(), Path(scratch), mesh_dir)
    options.report.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
