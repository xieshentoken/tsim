"""Check every final native patch cell and near-face point against source CAD."""
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile


def audit(directory, receipt):
    from local_junction_process import run
    from local_junction_identity import native_signature
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.BOPAlgo import BOPAlgo_BOP, BOPAlgo_COMMON
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.TopAbs import TopAbs_SOLID, TopAbs_IN, TopAbs_ON, TopAbs_OUT
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS_Shape
    from OCP.gp import gp_Pnt

    def sha(path):
        with Path(path).open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()

    if any(character.isspace() for character in str(directory)):
        # OpenFOAM fileName rejects whitespace even when shell quoting is correct.
        # Reconstruct the same immutable MSH in a separate native work case.
        from local_junction_native import check
        temporary_root = "/private/tmp" if Path("/private/tmp").is_dir() else None
        with tempfile.TemporaryDirectory(prefix="owned-native-material-", dir=temporary_root) as temporary:
            work = Path(temporary)
            for name in ("mesh-si.msh", "source-mm.brep", "continuous-proof.json"):
                shutil.copyfile(directory/name, work/name)
            strict = check(work, receipt["scope"]["regionNames"])
            if strict.get("status") != "passed" or strict.get("checkedMshSha256") != receipt["candidate"]["mesh"]["sha256"]:
                raise ValueError("The whitespace-safe native work case did not revalidate the exact same ownership MSH.")
            result = audit(work, receipt)
            for name in ("native-material-audit.json", "native-material-samples.ndjson", "native-material-samples.json"):
                shutil.copyfile(work/name, directory/name)
            logs = directory/"native-material-stage-logs"
            logs.mkdir(exist_ok=True)
            for path in (work/"native-reader/build.log", work/"native-material-run.log", work/"native-material-export.log"):
                if path.exists():
                    shutil.copyfile(path, logs/path.name)
        report = json.loads((directory/"native-material-audit.json").read_text())
        report.update(stagedForWhitespace=True, nativeWorkingDirectoryRetained=False)
        path = directory/"native-material-audit.json"
        path.write_text(json.dumps(report, indent=2))
        return {"path": str(path), "sha256": sha(path), **report}

    if sha(directory/"source-mm.brep") != receipt["source"]["brepSha256"] or sha(directory/"mesh-si.msh") != receipt["candidate"]["mesh"]["sha256"]:
        raise ValueError("The source snapshot or actual native patch mesh changed before material audit.")
    tool = directory/"native-reader"
    tool.mkdir(exist_ok=True)
    (tool/"Make").mkdir(exist_ok=True)
    cpp = Path(__file__).with_name("native_material_points.cpp")
    shutil.copyfile(cpp, tool/"nativeMaterialPoints.C")
    (tool/"Make/files").write_text("nativeMaterialPoints.C\n\nEXE = nativeMaterialPoints\n")
    (tool/"Make/options").write_text("EXE_INC = -I$(LIB_SRC)/meshTools/lnInclude\nEXE_LIBS = -lmeshTools\n")
    rows = directory/"native-material-samples.ndjson"
    metadata = directory/"native-material-samples.json"
    names = receipt["scope"]["regionNames"]
    script = directory/"native-material-read.sh"
    script.write_text('set -e\ncd "$1"\nwmake >build.log 2>&1\ncd "$2"\nexport DYLD_LIBRARY_PATH="${FOAM_LIBBIN:?}:${FOAM_LIBBIN}/dummy:${WM_PROJECT_DIR:?}/env/lib:${FOAM_EXT_LIBBIN:-}:${DYLD_LIBRARY_PATH:-}"\n"$1/nativeMaterialPoints" -regions "$3" -output "$4" -metadata "$5" -batch-size 4096 >native-material-export.log 2>&1\n')
    args = [str(tool), str(directory), "("+" ".join(names)+")", str(rows), str(metadata)]
    launcher = os.environ.get("THERMAL_OPENFOAM_LAUNCHER")
    bashrc = os.environ.get("THERMAL_OPENFOAM_BASHRC") or os.environ.get("THERMAL_OPENFOAM_ENV")
    if launcher:
        command = [launcher, "-c", shlex.join(["/bin/bash", str(script), *args])]
    elif bashrc:
        command = ["/bin/bash", "-c", 'owned_env=$1; shift; owned_command=("$@"); set --; source "$owned_env" >/dev/null 2>&1; exec /bin/bash "${owned_command[@]}"',
                   "owned-native-material", bashrc, str(script), *args]
    else:
        raise ValueError("Native point classification requires the same configured OpenFOAM runtime as strict checks.")
    with (directory/"native-material-run.log").open("w") as log:
        result = run(command, stdout=log, stderr=subprocess.STDOUT, timeout=300, check=False, cwd=directory)
    if result.returncode != 0:
        raise ValueError("The actual native cell/face point exporter failed; inspect native-material-run.log and native-reader/build.log.")
    coverage = json.loads(metadata.read_text())["coverage"]
    root = TopoDS_Shape()
    if not BRepTools.Read_s(root, str(directory/"source-mm.brep"), BRep_Builder()):
        raise ValueError("Could not read the original CAD snapshot for native patch material audit.")
    explorer, pool = TopExp_Explorer(root, TopAbs_SOLID), []
    while explorer.More():
        pool.append(explorer.Current())
        explorer.Next()
    signatures = [native_signature(shape) for shape in pool]
    bounds = receipt["scope"]["boundsMm"]
    names = receipt["scope"]["regionNames"]
    owner_position = receipt["scope"]["bodyIndices"].index(receipt["scope"]["overlapOwnerBodyIndex"])
    owner = names[owner_position]
    proof = json.loads((directory/"continuous-proof.json").read_text())
    if proof["method"] == "native-four-half-prism-source-enclosure-v1":
        raise ValueError("Native enclosure v1 lacks original edge/vertex tolerance exclusion; rerun current-source enclosure v2 before native audit or reuse.")
    owner_record = receipt["candidate"]["sourceSnapshotBodies"][owner_position]
    matches = [i for i, signature in enumerate(signatures) if signature == owner_record["vertexSignature"]]
    if len(matches) != 1:
        raise ValueError("The native patch audit cannot uniquely identify its original source owner.")
    owner_shape = pool[matches[0]]
    reference_queries = None
    hull_side = None
    hull_count = 0
    if proof["method"] == "analytic-planar-source-boxes-v1":
        threshold = proof["sourceBoxesMm"][owner_position][3]
        def expected_at(point):
            if abs(point[0]-threshold) <= 1e-8:
                return None, "original-source-boundary"
            return (owner if point[0] < threshold else names[1-owner_position]), None
    elif proof["method"] == "native-four-half-prism-source-enclosure-v2":
        from owned_patch_proof import validate_proof
        from owned_box_enclosure import membership
        validate_proof(proof, receipt["source"]["sha256"], receipt["source"]["brepSha256"], receipt["scope"]["bodyIndices"], bounds)
        other_record = receipt["candidate"]["sourceSnapshotBodies"][1-owner_position]
        other_matches = [i for i, signature in enumerate(signatures) if signature == other_record["vertexSignature"]]
        if len(other_matches) != 1:
            raise ValueError("The native enclosure audit cannot identify the original opposing material.")
        owner_classifier = BRepClass3d_SolidClassifier(owner_shape)
        reference_queries = {"completeHalfPrismLaw":0,"originalNativeOwnerClassifier":0}
        source_owner_index = receipt["scope"]["overlapOwnerBodyIndex"]
        def expected_at(point):
            if any(not bounds[k]<point[k]<bounds[k+3] for k in range(3)):
                return None, "native-point-outside-certified-box-interior"
            inside = membership(proof, point, source_owner_index)
            if inside is not None:
                reference_queries["completeHalfPrismLaw"] += 1
                return (owner if inside else names[1-owner_position]), None
            # Only the independently enclosed narrow owner-boundary band
            # needs the expensive complete original-solid classifier. The
            # independently proved two-owner union fills the entire box.
            reference_queries["originalNativeOwnerClassifier"] += 1
            owner_classifier.Perform(gp_Pnt(*point), 1e-10)
            a = owner_classifier.State()
            if a == TopAbs_ON:
                return None, "original-source-boundary"
            if a == TopAbs_IN:
                return owner, None
            if a == TopAbs_OUT and all(bounds[k]<point[k]<bounds[k+3] for k in range(3)):
                return names[1-owner_position], None
            return None, "original-source-union-unresolved"
    else:
        from OCP.TopAbs import TopAbs_FACE
        from OCP.TopoDS import TopoDS
        from OCP.BRep import BRep_Tool
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
        from OCP.gp import gp_Dir, gp_Lin
        patch, = [p for p in proof["patches"] if p["bodyIndices"] == receipt["scope"]["bodyIndices"]]
        faces, explorer = [], TopExp_Explorer(owner_shape, TopAbs_FACE)
        while explorer.More():
            faces.append(explorer.Current())
            explorer.Next()
        face = TopoDS.Face(faces[patch["faceIndices"][owner_position]])
        uv = patch["chartUvRectangles"][owner_position]
        from owned_patch_proof import validate_proof
        from owned_graph_side import GraphSide
        from contact_source_surface import source_surface
        validate_proof(proof, receipt["source"]["sha256"], receipt["source"]["brepSha256"], receipt["scope"]["bodyIndices"], bounds)
        hull_side = GraphSide(source_surface(face), uv, bounds)
        graph = BRepBuilderAPI_MakeFace(BRep_Tool.Surface_s(face), *uv, 1e-9).Face()
        crossing = IntCurvesFace_ShapeIntersector()
        crossing.Load(graph, 1e-9)
        classifier = BRepClass3d_SolidClassifier(owner_shape)
        centre = [(bounds[k]+bounds[k+3])/2 for k in range(3)]
        seeds = []
        for x in (bounds[0]+(bounds[3]-bounds[0])*1e-4, bounds[3]-(bounds[3]-bounds[0])*1e-4):
            classifier.Perform(gp_Pnt(x, centre[1], centre[2]), 1e-8)
            seeds.append(classifier.State())
        if seeds not in ([TopAbs_IN, TopAbs_OUT], [TopAbs_OUT, TopAbs_IN]):
            raise ValueError("The original source does not confirm a unique owner side of its continuously certified graph.")
        owner_below = seeds[0] == TopAbs_IN
        def expected_at(point):
            nonlocal hull_count
            if any(point[k] < bounds[k] or point[k] > bounds[k+3] for k in (1, 2)):
                return None, "outside-certified-source-footprint"
            side = hull_side.side(point)
            if side is not None:
                hull_count += 1
                return (owner if (side < 0) == owner_below else names[1-owner_position]), None
            crossing.Perform(gp_Lin(gp_Pnt(0, point[1], point[2]), gp_Dir(1, 0, 0)), bounds[0], bounds[3])
            if not crossing.IsDone():
                return None, "original-source-graph-query-unresolved"
            values = sorted({round(crossing.WParameter(i), 12) for i in range(1, crossing.NbPnt()+1)})
            if len(values) != 1:
                return None, "original-source-graph-not-unique"
            if abs(point[0]-values[0]) <= 1e-8:
                return None, "original-source-boundary"
            return (owner if (point[0] < values[0]) == owner_below else names[1-owner_position]), None
    origin = receipt["candidate"]["originMm"]
    owner = names[receipt["scope"]["bodyIndices"].index(receipt["scope"]["overlapOwnerBodyIndex"])]
    matched = mismatched = uncertain = centres = near_faces = 0
    examples = []
    rows_sha = sha(rows)
    with rows.open() as stream:
        for line in stream:
            sample = json.loads(line)
            centres += sample["kind"] == "native-cell-centroid"
            near_faces += sample["kind"] == "native-near-boundary"
            point = sample.get("pointMm")
            expected, reason = (None, "native-point-unresolved") if point is None else expected_at([point[k]+origin[k] for k in range(3)])
            if expected is None:
                uncertain += 1
                category = "uncertain"
            elif sample["region"] != expected:
                mismatched += 1
                category = "mismatched"
            else:
                matched += 1
                continue
            if len(examples) < 30:
                examples.append({**sample, "category": category, "reason": reason, "expectedRegion": expected})
    complete = (coverage["totalCells"] == receipt["meshChecks"]["cellConstruction"]["hexahedra"] and centres == coverage["checkedCellCentres"] == coverage["totalCells"] and
                near_faces == coverage["checkedNearBoundaryPoints"] == coverage["totalBoundaryFaces"] and
                coverage.get("omittedCellCentres", 0) == coverage.get("omittedNearBoundaryPoints", 0) == 0 and sha(rows) == rows_sha)
    native_enclosure = proof["method"] == "native-four-half-prism-source-enclosure-v2"
    report = {"schemaVersion": 1, "method": "native-four-half-prism-original-source-complete-native-centres-and-near-faces" if native_enclosure else "certified-original-source-graph-complete-native-centres-and-near-faces",
              "sourceProofMethod": proof["method"],
              **({"referenceQueries":reference_queries} if reference_queries is not None else {}),
              "sourceSha256": receipt["source"]["sha256"], "sourceBrepSha256": receipt["source"]["brepSha256"],
              "mshSha256": receipt["candidate"]["mesh"]["sha256"], "nativeReaderSourceSha256": sha(cpp),
              "rowsSha256": rows_sha, "metadataSha256": sha(metadata), "coverage": coverage, "complete": complete,
              "matched": matched, "mismatched": mismatched, "uncertain": uncertain, "examples": examples,
              "passed": complete and mismatched == uncertain == 0,
              "limits": ["Every native point uses the independently verified original-source half-prism IN/OUT law. Points inside the remaining owner-boundary band use the complete original native solid classifier; ON/unknown remains unresolved. The independently proved two-material union supplies the opposing material when the owner is OUT. Whole-source CAD, remaining overlap and engineering acceptance are still required after grafting." if native_enclosure else "Native points are checked against the original source support on its continuously certified trim rectangle; opposing material sides and whole-box source exclusion establish the finite ownership law. Global-solid exact CAD validation is still required after grafting. No outside-scope coverage is claimed."]}
    if hull_side is not None:
        report["originalGraphResidualBoundsMm"] = hull_side.interval_mm()
        report["pointsSeparatedByExactGraphBounds"] = hull_count

    path = directory/"native-material-audit.json"
    path.write_text(json.dumps(report, indent=2))
    return {"path": str(path), "sha256": sha(path), **report}
