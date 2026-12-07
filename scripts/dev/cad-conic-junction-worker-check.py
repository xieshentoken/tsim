"""Run the approved three-body corner fixture through the ordinary CAD worker."""
import argparse
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from uuid import uuid4


def run(worker, directory, command, request, name):
    output = directory / f"{name}.json"
    job = directory / f"{name}-job.json"
    job.write_text(json.dumps({**request, "out": str(output), "requestId": str(uuid4())}))
    subprocess.run([sys.executable, "-B", str(worker), command, str(job)], check=True)
    return json.loads(output.read_text())


def check(worker, source, scope, directory):
    digest = sha256(source.read_bytes()).hexdigest()
    assert scope["sourceSha256"] == digest
    indices = scope["bodyIndices"]
    inputs = {"file": str(source), "sourceSha256": digest, "bodyIndices": indices, "maxTimeMs": 300_000}
    validity = run(worker, directory, "diagnoseCadValidity", inputs, "native-source")
    probe = run(worker, directory, "probe", inputs, "native-probe")
    assert validity["ok"] and probe["ok"], (validity, probe)
    validity, probe = ({**r["result"], "evidenceId": str(uuid4())} for r in (validity, probe))
    request = {
        **inputs, "bodyIndices": [indices[1]], "protection": {"pairedConicJunction": scope},
        "cadValidityEvidenceId": validity["evidenceId"], "geometryProbeEvidenceId": probe["evidenceId"],
        "cadValidityEvidence": validity, "geometryProbeEvidence": probe,
        "evidenceHashes": {key: sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()
                           for key, row in (("validity", validity), ("probe", probe))},
    }
    output = directory / "approved-corner.step"
    positive = run(worker, directory, "repairReconstruction", {**request, "candidateStep": str(output)}, "scoped-approval")
    assert positive["ok"] and output.is_file(), positive
    verified = positive["result"]["verification"]
    assert verified["nativeExact"] and verified["stepReadbackExact"] and not verified["toleranceIncrease"]
    assert verified["protectedOccurrenceCount"] == 2 and len(verified["selected"]) == 1
    assert not verified["selected"][0]["sourceVerticesPreserved"]
    proof = verified["pairedConicJunction"]
    assert proof["preservedOriginalSupports"] and proof["preservedOutsideCorner"] and proof["preservedRetainedGuide"]
    assert proof["modifiedEdgeIndices"] == sorted(row["edgeIndex"] for row in scope["movingCorner"]["incidentEdges"])
    assert proof["unchangedOriginalVertexCount"] == 11
    assert verified["neighbouringGeometry"][0]["contactFaceCount"] == 2
    assert verified["neighbouringGeometry"][0]["afterOverlapMm3"] == 0.
    assert sha256(source.read_bytes()).hexdigest() == digest

    changes = {
        "forged-retained-guide": (lambda req, approval: approval["retainedGuide"].update(guideSha256="1" * 64),
                                  "different 3D guide"),
        "retain-edit": (lambda req, approval: req.update(bodyIndices=indices), "Only the moving corner occurrence"),
        "unapproved-point": (lambda req, approval: approval["movingCorner"]["approvedPointMm"].__setitem__(0, 9.),
                             "approved corner position"),
        "corner-interval-misses-anchor": (lambda req, approval: approval["movingCorner"]["incidentEdges"][0]
                                          .update(cornerInterval=[-.5, -.3]), "interior rejoin station"),
        "missing-incident-edge": (lambda req, approval: approval["movingCorner"]["incidentEdges"].pop(),
                                  "three original incident edge bindings"),
    }
    for name, (change, reason) in changes.items():
        attempted = deepcopy(request)
        change(attempted, attempted["protection"]["pairedConicJunction"])
        candidate = directory / f"{name}-must-not-publish.step"
        negative = run(worker, directory, "repairReconstruction", {**attempted, "candidateStep": str(candidate)}, name)
        assert not negative["ok"] and not candidate.exists() and reason in negative["error"], negative


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("worker", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument("scope", type=Path)
    parser.add_argument("directory", type=Path)
    options = parser.parse_args()
    directory = options.directory.absolute()
    directory.mkdir()
    check(options.worker.absolute(), options.source.absolute(), json.loads(options.scope.read_text()), directory)


if __name__ == "__main__":
    main()
