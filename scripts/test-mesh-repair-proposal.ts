import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ProjectState } from "../src/agent/project-state.ts";
import { CasePreparationMesh } from "../src/app/main/simulation-workflow/case-preparation-mesh.ts";
import { qualitySizingProposal } from "../src/app/main/simulation-workflow/mesh-repair-evidence.ts";
import type { PreparationRecord } from "../src/app/main/simulation-workflow/case-preparation-store.ts";
import type { SimulationExecutionReceipt } from "../src/app/shared/simulation-execution.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { parseStrictMeshQuality } from "../src/engine/foam/mesh-quality.ts";

const spec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
spec.geometry = { kind: "cad", file: "model.step", format: "step", units: "mm", unitsConfirmedByUser: true,
	bodies: [{ id: "plate", cadName: "PLATE", role: "solid", material: "aluminium" }] };
spec.mesh.mesher = "gmsh";
const sha = "a".repeat(64), attemptId = randomUUID();
const failed: SimulationExecutionReceipt = {
	attemptId, fingerprint: "b".repeat(64), stage: "failed", message: "Native strict check failed", updatedAt: new Date().toISOString(),
	mesh: { cells: 100, regions: [{ name: "plate", kind: "solid", cells: 100 }], checkMeshPassed: false, problems: ["Low determinant"],
		quality: { mode: "strict", passed: false, exitCode: 0, problems: ["Low determinant"],
			regions: [{ name: "plate", status: "failed", cells: 100, failedChecks: 1, findings: ["Low determinant"], metrics: { minDeterminant: 0.0004 } }] } },
	meshFailure: { phase: "mesh-check", message: "Low determinant", sourceSha256: sha, caseDirectory: `cases/failed-${attemptId}`,
		checks: { logFile: "log.checkMesh", regions: [{ name: "plate", sourceCadPattern: "PLATE", sets: [{ name: "smallDeterminantCells", kind: "cell", count: 2,
			file: "constant/plate/polyMesh/sets/smallDeterminantCells", geometry: { file: "postProcessing/smallDeterminantCells.vtp", pointCount: 8,
				boundsMm: { min: [0, 0, 0], max: [1, 2, 3] } } }] }] } },
};
const proposal = qualitySizingProposal(spec, failed)!;
assert.equal(proposal.sizing.zones[0].cellSizeMm, 0.75);
assert.deepEqual(proposal.preview.targets[0].boundsMm, { min: [0, 0, 0], max: [1, 2, 3] });
const change = (mutate: (copy: SimulationExecutionReceipt) => void) => { const copy = structuredClone(failed); mutate(copy); return qualitySizingProposal(spec, copy); };
assert.equal(change(copy => { delete copy.meshFailure!.checks!.regions[0].sets[0].geometry; }), undefined, "No guessed coordinates.");
assert.equal(change(copy => { copy.meshFailure!.checks!.regions[0].sourceCadPattern = "OTHER"; }), undefined, "CAD ownership must match.");
assert.equal(change(copy => { copy.meshFailure!.checks!.regions[0].sets[0].name = "unknown"; }), undefined, "Unknown findings require review.");
assert.equal(change(copy => { copy.mesh!.quality!.regions[0].status = "incomplete"; }), undefined, "Incomplete native checks do not support a retry.");
const withInterface = { ...spec, interfaces: [{ between: ["plate", "air"] as [string, string], resistance: { kind: "perfectContact" as const } }] };
assert.equal(qualitySizingProposal(withInterface, failed), undefined, "Missing interface evidence blocks a sizing experiment.");

// Reconstructed air/coolant has a named native mesh region and a generating spec operation.
for (const generatedDomain of ["enclosure", "exteriorAir", "coverPlate", "internalChannels"] as const) {
	const name = "testFluid", input = structuredClone(spec), evidence = structuredClone(failed);
	const paddingMm = { xMin: 3, xMax: 3, yMin: 3, yMax: 3, zMin: 3, zMax: 3 };
	if (generatedDomain === "exteriorAir") input.exteriorAir = { material: name, paddingMm };
	else if (generatedDomain === "enclosure") input.fluidDomain = { kind: generatedDomain, material: name, paddingMm };
	else if (generatedDomain === "coverPlate") input.fluidDomain = { kind: generatedDomain, material: name, outline: { kind: "auto", marginMm: 3 }, ports: [] };
	else input.fluidDomain = { kind: generatedDomain, material: name, hostBody: "plate", description: "internal duct", ports: [] };
	evidence.mesh!.regions[0] = { name, kind: "fluid", cells: 100 };
	evidence.mesh!.quality!.regions[0].name = name;
	const region = evidence.meshFailure!.checks!.regions[0];
	region.name = name; delete region.sourceCadPattern; region.generatedDomain = generatedDomain;
	assert.equal(qualitySizingProposal(input, evidence)?.preview.targets[0].region, name);
	delete region.generatedDomain;
	assert.equal(qualitySizingProposal(input, evidence), undefined, "Missing fluid provenance must not identify a different region.");
}

const state = new ProjectState("/private/tmp", "v2512");
state.restoreDraft(spec);
const originalHash = state.hash();
const controller = new CasePreparationMesh(state, () => {});
const record: PreparationRecord = { version: 1, taskId: "fixture", id: randomUUID(), stage: "preparing_case", sourceFile: "model.step",
	sourceSha256: sha, setupFingerprint: failed.fingerprint, approvedAttemptId: attemptId, message: "Preparing" };
const pending = { ...record, ...controller.failure(record, failed) };
assert.equal(pending.stage, "mesh_repair_review");
assert.equal(state.hash(), originalHash, "Preview leaves the original draft unchanged.");
const basis = { setupFingerprint: failed.fingerprint, specHash: originalHash, sourceSha256: sha, workflowRevision: 1, geometry: spec.geometry };
assert.throws(() => controller.intent(pending, basis, 0.1), /multiplier/);
assert.throws(() => controller.intent(pending, { ...basis, specHash: "c".repeat(64) }), /changed/);
const approved = { ...pending, meshRepairIntent: controller.intent(pending, basis, 1.5) };
const comparison = controller.comparison(approved, failed, randomUUID())!;
assert.equal(controller.matchesSizing(approved, failed), true);
controller.apply(approved, basis);
assert.equal(controller.matchesSizing({ ...approved, meshComparison: comparison }, failed), true, "Reopening after a draft save retains the original evidence binding.");
assert.equal(state.spec()!.mesh.refinementZones![0].cellSizeMm, 1.125);
assert.equal(comparison.rollback.specHash, originalHash);
assert.deepEqual(comparison.rollback.mesh, spec.mesh);
assert.equal(controller.completion({ ...approved, meshComparison: comparison }, { ...failed, attemptId: comparison.retryAttemptId }).meshComparison?.outcome, "failed");
assert.equal(controller.failure({ ...pending, approvedAttemptId: randomUUID() }, failed).stage, "blocked", "No automatic repeated retry.");
const measured = parseStrictMeshQuality({ code: 0, output: `Enabling all (cell, face, edge, point) topology checks.
Enabling all geometry checks.
Using all regions: (plate)
Mesh stats plate
cells: 100
Checking topology...
Topological cell zip-up check OK.
Checking geometry...
Min volume = 2.9e-13. Max volume = 1e-10.
Mesh non-orthogonality Max: 69.2 average: 23
Max skewness = 0.76 OK.
Cell determinant (wellposedness) : minimum: 0.00044 average: 0.1
***Cells with small determinant (< 0.001) found, number of cells: 2
Failed 1 mesh checks.
End` }, ["plate"]);
assert.equal(measured.passed, false);
assert.deepEqual(measured.regions[0].metrics, { maxNonOrthogonalityDeg: 69.2, maxSkewness: 0.76, minDeterminant: 0.00044, minVolumeM3: 2.9e-13 });
console.log("ok  Mesh sizing requires bounded known native bad sets, CAD ownership, complete checks and interface evidence; preview/scale/stale/rollback gates hold");
