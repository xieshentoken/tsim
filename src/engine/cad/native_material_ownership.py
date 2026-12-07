"""Independent original-CAD classification of points read from the final native mesh."""
import hashlib
import json
import os
import time
from pathlib import Path


def _sha(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def audit(gmsh, job, api):
    from local_junction_classification import classifier
    if not os.environ.get("THERMAL_OCP_PYTHON_DIR"):
        raise ValueError("Native material ownership requires the managed exact CAD runtime to distinguish IN, ON and OUT.")
    if _sha(job["file"]) != job["sourceSha256"]:
        raise ValueError("The original CAD changed before native material classification.")
    api["CACHE"]["input_identity"] = {}
    volumes, _ = api["load"](job["file"], target_unit="MM")
    assignments = job["assignments"]
    if len({row["index"] for row in assignments}) != len(assignments) or any(type(row["index"]) is not int or not 0 <= row["index"] < len(volumes) for row in assignments):
        raise ValueError("The native material audit has incomplete or duplicated source body bindings.")
    classify = classifier(gmsh, {(3, volumes[row["index"]]): row["region"] for row in assignments}, Path(job["snapshotFile"]), original=True)
    decisions = []
    if job.get('pairedReplacement'):
        selection = job['pairedReplacement']
        if _sha(selection['receiptFile']) != selection['receiptSha256']:
            raise ValueError('The accepted paired CAD ownership receipt changed.')
        receipt = json.loads(Path(selection['receiptFile']).read_text())
        if (receipt.get('contract') != 'paired-source-replacement' or receipt.get('canAdopt') is not True
                or receipt.get('source', {}).get('sha256') != job['sourceSha256']
                or not receipt.get('checks', {}).get('wholePairCoverage', {}).get('complete')):
            raise ValueError('Paired source ownership has no complete current-source coverage.')
        scope = receipt['scope']
        for patch in receipt['patches']:
            decisions.append({'names': scope['regionNames'], 'bounds': patch['boundsMm'],
                              'owner': scope['regionNames'][scope['bodyIndices'].index(scope['overlapOwnerBodyIndex'])]})
    for graft in job.get("grafts", []):
        if _sha(graft["receiptFile"]) != graft["receiptSha256"]:
            raise ValueError("A graft ownership receipt changed during native material classification.")
        receipt = json.loads(Path(graft["receiptFile"]).read_text())
        if receipt["source"]["sha256"] != job["sourceSha256"] or receipt["status"] != "verified":
            raise ValueError("Invalid source-bound graft ownership for material classification.")
        scope = receipt["scope"]
        decisions.append({"names": scope["regionNames"], "bounds": scope["boundsMm"],
                          "owner": scope["regionNames"][scope["bodyIndices"].index(scope["overlapOwnerBodyIndex"])]})
    samples = json.loads(Path(job["samplesFile"]).read_text())
    rows_path = Path(samples["rowsFile"]) if samples.get("layout") == "ndjson" else None
    if rows_path and (rows_path.parent != Path(job["samplesFile"]).parent or rows_path.name != "native-material-samples.ndjson" or rows_path.resolve() != rows_path.absolute()):
        raise ValueError("Native material rows must be a real sibling NDJSON file.")
    rows_sha = _sha(rows_path) if rows_path else None
    def rows():
        if rows_path:
            with rows_path.open() as stream:
                for line in stream:
                    if line.strip():
                        yield json.loads(line)
        else:
            yield from samples["rows"]
    expected_points = samples["coverage"]["checkedCellCentres"] + samples["coverage"]["checkedNearBoundaryPoints"]
    batches = samples.get("batches") or [{"points": expected_points}]
    batch_ends, end = [], 0
    for batch in batches:
        end += batch["points"]
        batch_ends.append(end)
    if end != expected_points:
        raise ValueError("Native material batch inventory does not cover the declared points.")
    matched = mismatched = uncertain = approved = 0
    examples, reasons = [], {}
    last_progress, processed, batch_index = 0, 0, 0
    summaries, previous = [], (0, 0, 0)
    for number, row in enumerate(rows()):
        if time.monotonic()-last_progress > 5:
            api["progress"]("native-material-classification", checked=number, points=expected_points, mismatched=mismatched, uncertain=uncertain)
            last_progress = time.monotonic()
        state, category, reason, source_region = None, "matched", None, None
        if row["pointMm"] is None:
            category, reason = "uncertain", "native-volume-centroid-unresolved"
        else:
            try:
                state = classify(row["pointMm"])
                if state["boundary"]:
                    category, reason = "uncertain", "original-cad-ON-numerical-boundary"
                else:
                    inside = state["inside"]
                    if len(inside) > 1:
                        decision = next((item for item in decisions if set(inside) == set(item["names"]) and
                                         all(item["bounds"][k] < row["pointMm"][k] < item["bounds"][k+3] for k in range(3))), None)
                        if decision:
                            inside = [decision["owner"]]
                            approved += 1
                        else:
                            category, reason = "uncertain", "unapproved-original-source-overlap"
                    implicit = job.get("implicitRegions", [])
                    if not inside and len(implicit) > 1:
                        category, reason = "uncertain", "multiple-implicit-fluid-domains-not-distinguished-by-source-solids"
                    expected = inside[0] if len(inside) == 1 else (implicit[0] if len(implicit) == 1 else "outside-assigned-source")
                    source_region = expected if category == "matched" else None
                    if category == "matched" and row["region"] != expected:
                        category, reason = "mismatched", "native-point-has-different-original-cad-material"
            except Exception as error:
                category, reason = "uncertain", f"native-cad-query-failed:{type(error).__name__}:{str(error)[:150]}"
        if category == "matched":
            matched += 1
        elif category == "mismatched":
            mismatched += 1
        else:
            uncertain += 1
        if reason:
            reasons[reason] = reasons.get(reason, 0)+1
            if len(examples) < 50:
                examples.append({**row, "category": category, "reason": reason, "sourceClassification": state, "sourceRegion": source_region})
        processed = number+1
        if batch_index < len(batch_ends) and processed == batch_ends[batch_index]:
            summaries.append({**batches[batch_index], "matched": matched-previous[0], "mismatched": mismatched-previous[1], "uncertain": uncertain-previous[2]})
            previous = (matched, mismatched, uncertain)
            batch_index += 1
            if job.get("progressFile"):
                Path(job["progressFile"]).write_text(json.dumps({"sourceSha256": job["sourceSha256"], "complete": False,
                    "processedPoints": processed, "expectedPoints": expected_points, "completedBatches": batch_index,
                    "totalBatches": len(batches), "matched": matched, "mismatched": mismatched, "uncertain": uncertain,
                    "sampleRowsSha256": rows_sha, "batchSummaries": summaries}))
    if processed != expected_points or batch_index != len(batches) or (rows_path and _sha(rows_path) != rows_sha):
        raise ValueError("Native material points were truncated or changed during classification.")
    coverage = samples["coverage"]
    complete = coverage["omittedCellCentres"] == 0 and coverage["omittedNearBoundaryPoints"] == 0
    if _sha(job["file"]) != job["sourceSha256"]:
        raise ValueError("The original CAD changed during native material classification.")
    return {"schemaVersion": 1, "method": "original-cad-native-volume-centres-and-near-faces", "sourceSha256": job["sourceSha256"],
            "sampleFileSha256": _sha(job["samplesFile"]), "classificationToleranceMm": 1e-8,
            "sampleRowsSha256": rows_sha, "batchSummaries": summaries, "mode": samples.get("mode", "classifier-probe"),
            "nativeReader": samples.get("nativeReader", "streamed-native-oriented-face-moments"),
            "passed": samples.get("mode") == "complete" and complete and mismatched == 0 and uncertain == 0, "complete": complete,
            "matched": matched, "mismatched": mismatched, "uncertain": uncertain, "uncertaintyAndMismatchReasons": reasons,
            "approvedOverlapPoints": approved, "sourceBodyIndices": [row["index"] for row in assignments],
            "ignoredSourceBodyIndices": sorted(set(range(len(volumes)))-{row["index"] for row in assignments}),
            "coverage": coverage, "examples": examples,
            "limitations": ["Native points failing the native point-in-cell check, or unsupported face-moment geometry, are uncertain.",
                            "Near-boundary points lie one quarter of the centroid-to-face-centroid distance inside the native cell.",
                            "This classifies the reported points, not exact per-cell CAD intersection fractions or every interior point.",
                            "Engineering classification streams every declared native cell and near-boundary point in bounded batches; diagnostic omissions prevent complete acceptance."]}
