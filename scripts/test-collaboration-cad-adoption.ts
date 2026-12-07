import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { continuationBlock, createContinuationDraftGuard, type SimulationContinuation } from "../src/agent/simulation-continuation.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { assertCadPlan } from "../src/app/main/collaboration/cad-adoption.ts";
import { type LocalContinuationRequest } from "../src/app/main/collaboration/continuation.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { CollaborationHost } from "../src/app/main/collaboration/host.ts";
import { assertContinuationBasis } from "../src/collaboration/cad-baseline.ts";
import { cadRevisionFile, type CadRevision } from "../src/collaboration/cad.ts";
import { type CadMapping } from "../src/collaboration/cad-mapping.ts";
import { bindingOf, type RequestBinding } from "../src/collaboration/contracts.ts";
import { hashBasis, openCollaboration } from "../src/collaboration/service.ts";
import type { MeshPlan } from "../src/engine/templates/blockmesh.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const home = collaborationTestHome();
const project = "cad-adoption-fixture";
const projectDir = join(home, "projects", project);
const oldCase = join(projectDir, "cases", "earlier");
mkdirSync(oldCase, { recursive: true });
const oldResult = join(oldCase, "earlier.dat");
writeFileSync(oldResult, "earlier results");
const fixture = JSON.parse(readFileSync("tutorials/01-tim-stack/spec.json", "utf8")) as SimulationSpec;
const state = new ProjectState(projectDir, "v2512");
state.restoreDraft(fixture, oldCase);
state.markMeshChosen();
state.markConfirmed();
state.markCaseGenerated(oldCase);
state.markMeshed();
const tasks = new TaskStore(projectDir);
tasks.checkpoint({ draft: state.draft, caseDir: oldCase, runId: "earlier@1" });
const target = { project, taskId: tasks.active.id };
const host = new CollaborationHost(home, () => ({ project, state, tasks }), () => false);
const service = openCollaboration(host.resolve(target).context);
const attachment = join(projectDir, "reference.txt");
const referenceText = "Shared thermal setup fixture.";
writeFileSync(attachment, referenceText);
const attachmentStore = new AttachmentStore(projectDir, target.taskId);
const imported = await attachmentStore.import([attachment]);
assert.deepEqual(imported.errors, []);
const reference = imported.attachments[0];
const referencePath = join(projectDir, ".thermal", "attachments", target.taskId, `${reference.id}.source.txt`);
const selection = { target, kind: "cad" as const, instructions: "Adopt a STEP revision for the conduction fixture.", settings: [], materialIds: [],
	references: [{ id: reference.id, startCharacter: 0, maxCharacters: 20 }] };
const { draft, basis } = host.build(selection);
assert.equal(basis.selectedReferences.length, 1);
const binding = bindingOf(service.createDraft(draft, basis));
service.publish(binding, basis);

// Synthetic bytes and geometry evidence isolate adoption and file binding from the native STEP worker.
const bytes = Buffer.from(`ISO-10303-21;
HEADER;
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1=MANIFOLD_SOLID_BREP('Synthetic fixture',#2);
#3=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
ENDSEC;
END-ISO-10303-21;
`);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const proposal = {
	kind: "cad", markdown: "Review and map the imported STEP file.", evidence: [], assumptions: [], unresolvedIssues: [],
	cad: { kind: "downloadedStep", fileName: "plate.step", sizeBytes: bytes.length, sha256 },
} as const;
const receipt = service.submit({ ...binding, idempotencyKey: "cad-adoption", proposal }, basis);
const candidate = service.getResult(binding, receipt.resultId);
const file = cadRevisionFile(candidate);
const path = join(projectDir, file);
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
writeFileSync(path, bytes, { mode: 0o600 });
const revision: CadRevision = {
	kind: "cadRevision", file, sha256, sizeBytes: bytes.length, units: "mm", source: "downloadedStep", testedPairs: 0,
	bodies: [
		{ cadName: "Plate A", minMm: [0, 0, 0], maxMm: [10, 10, 1], volumeMm3: 100, thinnestMm: 1, boxShaped: true },
		{ cadName: "Plate B", minMm: [0, 0, 1], maxMm: [10, 10, 2], volumeMm3: 100, thinnestMm: 1, boxShaped: true },
	],
};
const validated = service.validateCadResult(binding, candidate.resultId, basis, revision);
assert.equal(validated.validation.status, "ready");
assert.doesNotThrow(() => host.checkChanges(target, draft.shared, validated, candidate));
assert.ok(host.mappingOptions(target).some(item => item.id === "copper"));
const mapping: CadMapping = {
	bodies: [{ cadName: "Plate A", materialId: "aluminium6063" }, { cadName: "Plate B", materialId: "copper" }],
	boundaries: [{ cadName: "Plate B", side: "zMax", temperatureC: 25 }],
	heatSources: [{ cadName: "Plate A", powerW: 8 }],
	interfaces: [{ between: ["Plate A", "Plate B"] }],
};
const adoptionId = randomUUID();
const prepare = (value?: CadMapping) => host.prepare(target, draft.shared, validated, candidate, adoptionId, value);
assert.throws(() => prepare(), /before adopting/);
assert.throws(() => prepare({ ...mapping, bodies: [mapping.bodies[0], mapping.bodies[0]] }), /material for every/);
assert.throws(() => prepare({ ...mapping, interfaces: [] }), /every touching pair/);
assert.throws(() => prepare({ ...mapping, interfaces: [mapping.interfaces[0], { between: ["Plate B", "Plate A"] }] }), /unique shared solid face/);
assert.throws(() => prepare({ ...mapping, boundaries: [{ ...mapping.boundaries[0], side: "zMin" }] }), /touches another solid/);
assert.throws(() => prepare({ ...mapping, boundaries: [...mapping.boundaries, mapping.boundaries[0]] }), /only one temperature/);
assert.equal(state.caseDir, oldCase);
assert.ok(state.hasCurrentMeshChoice());

const prepared = prepare(mapping);
writeFileSync(path, Buffer.from(bytes.toString().replace("Synthetic fixture", "Synthetic altered")));
assert.throws(() => prepared.commit(), /STEP|changed|hash|match/i);
assert.equal(state.caseDir, oldCase);
assert.equal(tasks.active.caseDir, "cases/earlier");
writeFileSync(path, bytes);
const adoption = {
	adoptionId, resultId: candidate.resultId, beforeFingerprint: hashBasis(prepared.before), afterFingerprint: hashBasis(prepared.after),
	validationRecordHash: validated.manifest.files["record.json"], reviewedWarnings: true, createdAt: new Date().toISOString(),
};
service.beginAdoption(binding, adoption);
prepared.commit();
assert.equal(service.finishAdoption(binding, adoption, "applied"), "applied");
assert.equal(state.caseDir, undefined);
assert.equal(tasks.active.caseDir, undefined);
assert.equal(tasks.active.runId, "earlier@1");
assert.equal(readFileSync(oldResult, "utf8"), "earlier results");
assert.equal(state.hasCurrentMeshChoice(), false);
assert.match(state.gate("generate_case", {})!, /not confirmed/);
assert.match(state.gate("mesh_case", {})!, /missing or older/);
assert.match(state.gate("run_solver", { action: "start" })!, /mesh/);
assert.deepEqual(host.adoptionProof(target, adoptionId), { beforeFingerprint: hashBasis(prepared.before), afterFingerprint: hashBasis(prepared.after) });
assert.equal(hashBasis(host.basis(target, draft.shared)), hashBasis(prepared.after));
assert.equal(prepared.after.cadFiles[0].contentHash, sha256);
assert.deepEqual(state.spec()?.heatSources, [{ id: "source1", body: "solid1", powerW: 8 }]);
assert.deepEqual(state.spec()?.interfaces, [{ between: ["solid1", "solid2"], resistance: { kind: "perfectContact" } }]);
assert.deepEqual(state.spec()?.boundaries, [{ id: "temperature1", where: { kind: "bodyFace", body: "solid2", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } }]);
assert.equal(state.spec()?.mechanics, undefined);
assert.deepEqual(state.spec()?.outputs.probes, []);
assert.equal(new TaskStore(projectDir).active.caseDir, undefined);

const adopted = state.spec()!;
const guard = createContinuationDraftGuard(state.draft, validated.validation.changes);
assert.throws(() => guard({ ...state.draft, heatSources: [] }), /unchanged/);
assert.throws(() => guard({ ...state.draft, fluidDomain: { kind: "fromCad" } }), /unchanged/);
assert.doesNotThrow(() => guard({ ...state.draft, mesh: { ...adopted.mesh, resolution: "fine" } }));
const request: SimulationContinuation = { caseKey: randomUUID(), fixedCadSetup: true, assertDraft: guard,
	claimRun() { assert.fail("No solver in this adoption test."); }, onRunStarted() { assert.fail("No solver in this adoption test."); } };
assert.match(continuationBlock({ request }, "update_spec", {}, state)!, /choose_mesh/);
assert.equal(continuationBlock({ request }, "inspect_geometry", { file }, state), undefined);
assert.match(continuationBlock({ request }, "inspect_geometry", { file: "other.step" }, state)!, /current setup/);
assert.match(continuationBlock({ request }, "review_spec", {}, state)!, /Choose a mesh/);
const plan: MeshPlan = { mesher: "blockMesh", cells: 2000, patchTypes: {}, interfaces: [["solid1", "solid2"]], regions: [
	{ name: "solid1", kind: "solid", material: "aluminium6063", cells: 1000, patches: ["exterior"] },
	{ name: "solid2", kind: "solid", material: "copper", cells: 1000, patches: ["exterior", "temperature1"] },
] };
assert.doesNotThrow(() => assertCadPlan(adopted, plan));
assert.throws(() => assertCadPlan(adopted, { ...plan, interfaces: [] }), /selected perfect contacts/);
assert.throws(() => assertCadPlan(adopted, { ...plan, regions: plan.regions.map(region => ({ ...region, patches: [] })) }), /fixed-temperature face/);
console.log("PASS CAD mapping, case plan, stale bytes, durable adoption and continuation gates.");

const starts: LocalContinuationRequest[] = [];
const attempts: string[] = [];
const desktop = collaborationCoordinator(host, undefined, {
	assertReady(requestedTarget) { assert.deepEqual(requestedTarget, target); },
	isActive(attemptId) { return attempts.includes(attemptId); },
	start(next) {
		starts.push(next);
		const attemptId = randomUUID();
		attempts.push(attemptId);
		const { binding, adoption, previousAttemptId, instructions } = next;
		const promptHash = createHash("sha256").update(instructions).digest("hex");
		const createdAt = new Date().toISOString();
		service.recordContinuation(binding, { kind: "continuation_intent", intent: {
			attemptId, resultId: adoption.resultId, adoptionId: adoption.adoptionId, promptHash, createdAt,
			...(previousAttemptId ? { previousAttemptId } : {}),
		} });
	},
});
const conflict = { code: "REVISION_CONFLICT" };
const corrected = "Correct the review summary only.";
const resultId = candidate.resultId;
const start = () => desktop.continueSimulation(target, binding, resultId);
const correct = (attempt = attempts[0]) => desktop.continueSimulation(target, binding, resultId, corrected, attempt);

function chooseCoarseBoxGrid() {
	state.applyChanges([
		{ path: "/mesh/mesher", value: "rectilinear", source: "user", rationale: "Selected coarse box grid." },
		{ path: "/execution", value: { cores: 1 }, source: "user", rationale: "Selected coarse box grid." },
	]);
	state.markMeshChosen();
}

function finishAttempt(binding: RequestBinding, resultId: string, outcome: "failed" | "uncertain", claimed = false) {
	const attemptId = attempts.at(-1)!;
	const fields = { attemptId, resultId, recordedAt: new Date().toISOString() };
	service.recordContinuation(binding, { kind: "continuation_prompt", ...fields });
	service.recordContinuation(binding, { kind: "continuation_stage", ...fields, stage: "choose_mesh" });
	service.recordContinuation(binding, { kind: "continuation_stage", ...fields, stage: "review_spec" });
	if (claimed) service.recordContinuation(binding, { kind: "continuation_claim", ...fields, caseName: `fixture-${attemptId}`, specHash: "a".repeat(64) });
	service.recordContinuation(binding, { kind: "continuation_finished", ...fields, outcome, message: "Fixture continuation ended." });
	return attemptId;
}

chooseCoarseBoxGrid();
assert.throws(start, conflict, "the initial continuation requires the exact adoption fingerprint");
assert.equal(starts.length, 0);
state.restoreDraft(adopted);
start();
assert.equal(starts.length, 1);
assert.equal(starts[0].previousAttemptId, undefined);
assert.throws(() => correct(), conflict, "an active attempt cannot be corrected");
chooseCoarseBoxGrid();
const priorAttemptId = finishAttempt(binding, resultId, "failed");
const afterMesh = structuredClone(state.draft);
assert.notEqual(hashBasis(host.basis(target, draft.shared)), adoption.afterFingerprint);
assert.equal(desktop.result(target, binding.requestId, resultId).continuation?.canCorrect, true);
assert.equal(desktop.result(target, binding.requestId, resultId).continuationBlockedReason, undefined);
assert.throws(() => correct(randomUUID()), conflict);
assert.throws(() => desktop.continueSimulation(target, binding, resultId, "   ", priorAttemptId), /corrected instructions/);
start();
assert.equal(starts.length, 1, "a failed attempt is not automatically restarted");

state.applyChanges([{ path: "/mesh/maxCells", value: 156_000, source: "user", rationale: "Selected mesh needs more than the initial budget." }]);
assert.equal((state.draft.assumptions as SimulationSpec["assumptions"]).some(note => note.path === "/mesh/maxCells"), false);
assert.doesNotThrow(() => assertContinuationBasis(host.basis(target, draft.shared), adoption.afterFingerprint, true));
assert.throws(() => assertContinuationBasis(host.basis(target, draft.shared), adoption.afterFingerprint, false), conflict);
state.applyChanges([{ path: "/mesh/maxCells", value: 156_001, source: "user", rationale: "The native chooser cannot write this budget." }]);
assert.throws(() => correct(), conflict, "a raised mesh budget must follow the native chooser's rounding");
state.restoreDraft(afterMesh);

const other = tasks.create("Other fixture task");
tasks.activate(other);
assert.throws(() => correct(), { code: "TARGET_INACTIVE" });
tasks.activate(target.taskId);
for (const [path, value] of [
	["/materials/aluminium6063/conductivity/wPerMK", 250],
	["/physics/initialTemperatureC", 26],
	["/geometry/bodies/0/material", "copper"],
	["/heatSources/0/powerW", 9],
	["/boundaries/0/condition/temperatureC", 30],
	["/interfaces/0/resistance", { kind: "contactResistance", m2KPerW: 0.001 }],
	["/mesh/boundaryLayers", true],
] as const) {
	state.restoreDraft(afterMesh);
	state.applyChanges([{ path, value, source: "user", rationale: "Fixture drift." }]);
	assert.throws(() => correct(), conflict, path);
}
state.restoreDraft(afterMesh);
(state.draft.assumptions as SimulationSpec["assumptions"]).push({ path: "/outputs", source: "inferred", rationale: "Changed provenance." });
assert.throws(() => correct(), conflict, "a non-mesh assumption remains fingerprinted");
assert.match(desktop.result(target, binding.requestId, resultId).continuationBlockedReason!, /changed/);
state.restoreDraft(afterMesh);
(state.draft.assumptions as SimulationSpec["assumptions"]).push({ path: "/mesh/mesher", source: "inferred", rationale: "Chooser never adds this assumption." });
assert.throws(() => correct(), conflict, "the chooser does not erase mesh assumptions outside the budget");
state.restoreDraft(afterMesh);
writeFileSync(path, Buffer.from(bytes.toString().replace("Synthetic fixture", "Synthetic altered")));
assert.throws(() => correct(), conflict, "mesh correction preserves the exact STEP hash");
writeFileSync(path, bytes);
writeFileSync(referencePath, "Changed thermal setup fixture.");
assert.throws(() => correct(), conflict, "mesh correction preserves the exact selected reference bytes");
writeFileSync(referencePath, referenceText);

assert.equal(starts.length, 1);
correct();
assert.equal(starts.length, 2);
assert.equal(starts[1].previousAttemptId, priorAttemptId);
assert.equal(starts[1].adoption.adoptionId, adoptionId);
assert.equal(starts[1].instructions, corrected);
assert.deepEqual(starts[1].binding, binding);
assert.deepEqual(state.draft, afterMesh, "a correction only dispatches and does not rewrite the user's setup");
assert.throws(() => correct(), conflict, "a correction cannot be duplicated");
assert.equal(starts.length, 2);

for (const [outcome, claimed] of [["failed", true], ["uncertain", false]] as const) {
	state.restoreDraft(fixture);
	const current = host.build(selection);
	const request = bindingOf(service.createDraft(current.draft, current.basis));
	service.publish(request, current.basis);
	const retry = service.submit({ ...request, idempotencyKey: randomUUID(), proposal }, current.basis);
	const revisionFile = cadRevisionFile({ ...request, resultId: retry.resultId });
	const revisionPath = join(projectDir, revisionFile);
	mkdirSync(dirname(revisionPath), { recursive: true, mode: 0o700 });
	writeFileSync(revisionPath, bytes, { mode: 0o600 });
	service.validateCadResult(request, retry.resultId, current.basis, { ...revision, file: revisionFile });
	assert.equal(desktop.adopt(target, request, retry.resultId, true, mapping), "applied");
	desktop.continueSimulation(target, request, retry.resultId);
	chooseCoarseBoxGrid();
	const attemptId = finishAttempt(request, retry.resultId, outcome, claimed);
	assert.equal(desktop.result(target, request.requestId, retry.resultId).continuation?.canCorrect, false);
	assert.throws(() => desktop.continueSimulation(target, request, retry.resultId, corrected, attemptId), conflict);
}
assert.equal(starts.length, 4, "claimed and uncertain continuations never dispatch a correction");
console.log("PASS CAD corrections after mesh selection keep the task, physical mapping and evidence bound to the original adoption.");
