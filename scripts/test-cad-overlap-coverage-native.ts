import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { parseLocalOverlapResult } from "../src/engine/cad/local-overlap.ts";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { homeLayout } from "../src/platform/home.ts";

const root = resolve(import.meta.dirname, "..");
const home = homeLayout(process.env.THERMAL_HOME ?? join(root, ".thermal-home"));
const worker = findGeometryWorker(home, join(root, "src/engine/cad/worker.py"));
assert.ok(worker, "Install the bundled Gmsh and OCP runtimes for this test.");
const project = await realpath(await mkdtemp(join(tmpdir(), "thermal-overlap-coverage-")));
try {
	const file = "source.step", source = join(project, file);
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B "$@"', "fixture",
		join(home.runtime, "gmsh/gmsh-env.sh"), join(root, "scripts/dev/geometry-evidence-fixtures.py"), source, "overlap"]);
	const { sha256 } = await inspectedSource(source);
	const diagnostics = new ProjectGeometryDiagnostics({ projectDir: project, workDir: join(project, ".thermal", "geometry"), worker });
	const boundsMm = { min: [7, 4, -1], max: [11, 11, 11] } as const;
	const selection = { file, sourceSha256: sha256, bodyIndices: [0, 1] as [number, number],
		boundsMm: { min: [...boundsMm.min] as [number, number, number], max: [...boundsMm.max] as [number, number, number] } };
	const whole = await diagnostics.measureLocalOverlap({ ...selection, coverage: "whole-pair",
		overlapWitnesses: [{ label: "both solids", pointMm: [9, 6, 1] }],
		scopeControls: [{ label: "unoccupied", pointMm: [15, 2, 1], expectedInsideBodyIndices: [] }],
	});
	assert.equal(whole.status, "measured");
	assert.equal(whole.coverage?.complete, true);
	assert.equal(whole.coverage?.scope, "full-pair-volume");
	assert.equal(whole.coverage?.componentConnectivityProved, false);
	assert.equal(whole.measurement?.wholePairCovered, true);
	assert.ok(Math.abs((whole.measurement?.volumeMm3 ?? 0) - 100) < 1e-6);
	assert.equal(whole.repairEligible, false);
	const controls = whole.coverage?.witnessChecks ?? [];
	assert.ok(controls.length === 2 && controls.every(control => control.sourceVerified));
	assert.ok(controls.find(control => control.label === "both solids")?.cellChecks.some(check => check.passed));

	const legacy = await diagnostics.measureLocalOverlap(selection);
	assert.equal(legacy.status, "measured");
	assert.equal(legacy.coverage, undefined);
	assert.equal(legacy.repairEligible, true);
	const phases: string[] = [];
	const selectedWindow = await diagnostics.measureLocalOverlap({ ...selection, coverage: "location-window",
		boundsMm: { min: [9,6,1], max: [9.25,6.25,1.25] },
	}, { onProgress: event => phases.push(event.phase) });
	assert.equal(selectedWindow.status, "measured");
	assert.ok(Math.abs((selectedWindow.measurement?.volumeMm3 ?? 0) - .25 ** 3) < 1e-12);
	assert.equal(selectedWindow.measurement?.wholePairCovered, false);
	assert.equal(selectedWindow.repairEligible, false);
	assert.ok(phases.includes("partition-overlap-common"));
	assert.ok(!phases.includes("local-overlap-pair-common"));
	const edgeSelection = { ...selection, coverage: "location-window" as const,
		boundsMm: { min: [9.9, 9.9, .9], max: [10.1, 10.1, 1.1] } as typeof selection.boundsMm };
	const measuredEdge = await diagnostics.measureLocalOverlap(edgeSelection);
	assert.equal(measuredEdge.status, "measured");
	assert.equal(measuredEdge.measurement?.wholePairCovered, false);
	assert.ok(measuredEdge.sourceNeighborhood, measuredEdge.sourceNeighborhoodError ?? "Missing source faces and adjacency");
	const [box, other] = measuredEdge.sourceNeighborhood.sources;
	assert.equal(box.bodyIndex, 0);
	assert.equal(box.faces.length, 2);
	assert.equal(box.sharedEdges.length, 1);
	assert.deepEqual(box.sharedEdges[0].faceIndices, box.faces.map(row => row.index).sort((a, b) => a - b));
	assert.deepEqual(box.sharedEdges[0].pointMm, [10, 10, 1]);
	assert.equal(other.bodyIndex, 1);
	assert.equal(other.faces.length, 0);
	const { evidenceId: _id, evidenceFile: _file, file: _step, ...nativeEdge } = measuredEdge;
	const forgedEdge = structuredClone(nativeEdge);
	forgedEdge.sourceNeighborhood!.sources[0].sharedEdges[0].faceIndices[1] = 12345;
	assert.throws(() => parseLocalOverlapResult(forgedEdge, edgeSelection), /do not match the selected alert window/);
	const scopedSupport = structuredClone(nativeEdge);
	const supportEdge = scopedSupport.sourceNeighborhood!.sources[0].sharedEdges[0];
	supportEdge.joinedSupportScope = "complete-source-support";
	assert.throws(() => parseLocalOverlapResult(scopedSupport, edgeSelection), /do not match the selected alert window/);
	supportEdge.matchingSplineRail = "same";
	supportEdge.joinedSupportDeviationMm = [0, 0];
	assert.equal(parseLocalOverlapResult(scopedSupport, edgeSelection).repairEligible, false,
		"Complete support identity alone cannot grant material coverage or repair eligibility.");
	supportEdge.joinedSupportScope = "first-source-span";
	assert.equal(parseLocalOverlapResult(scopedSupport, edgeSelection).sourceNeighborhood?.sources[0].sharedEdges[0].joinedSupportScope,
		"first-source-span");
	assert.throws(() => parseLocalOverlapResult(nativeEdge, { ...edgeSelection, coverage: undefined }), /belong to one bounded alert window/);
	assert.equal((await inspectedSource(source)).sha256, sha256);
	console.log("PASS native STEP worker, whole-pair coverage, unchanged source and legacy local Boolean.");
} finally {
	await rm(project, { recursive: true, force: true });
}
