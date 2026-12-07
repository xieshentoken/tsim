/** Exercise real drafts, byte-bound inputs, task checkpoints and existing run gates without Pi or a solver. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { CollaborationHost } from "../src/app/main/collaboration/host.ts";
import type { CollaborationSelection } from "../src/app/shared/collaboration.ts";
import { CollaborationError, bindingOf, type ErrorCode } from "../src/collaboration/contracts.ts";
import { hashBasis, openCollaboration } from "../src/collaboration/service.ts";
import type { Proposal } from "../src/collaboration/validation/contracts.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const homeRoot = collaborationTestHome();
const project = "host-contract";
const projectDir = join(homeRoot, "projects", project);
mkdirSync(join(projectDir, "cad"), { recursive: true });
const tasks = new TaskStore(projectDir);
const target = { project, taskId: tasks.active.id };
const state = new ProjectState(projectDir, "v2512");
const fixture = JSON.parse(readFileSync("examples/cold-plate.spec.json", "utf8")) as SimulationSpec;
assert.equal(fixture.geometry.kind, "cad");
const cadFile = join(projectDir, fixture.geometry.file);
writeFileSync(cadFile, "Synthetic CAD identity one", { mode: 0o600 });
const copper = fixture.materials.copper;
assert.equal(copper.kind, "solid");
copper.mechanical = { youngsModulusGPa: 117, poissonRatio: 0.34, ctePpmPerK: 17 };
copper.emissivity = 0.05;
const donor = structuredClone(copper);
donor.name = "Alternate copper";
donor.conductivity = { kind: "isotropic", wPerMK: 300 };
donor.emissivity = 0.25;
fixture.materials.alternate = donor;
const assumedMechanics = { path: "/materials/copper/mechanical", source: "user" as const, rationale: "Supplied mechanical values." };
fixture.assumptions.push(assumedMechanics);
const caseDir = join(projectDir, "cases", "prior");
mkdirSync(caseDir, { recursive: true });
const resultFile = join(caseDir, "old-result.txt");
writeFileSync(resultFile, "prior run");
state.restoreDraft(fixture, caseDir);
tasks.checkpoint({ draft: state.draft, caseDir, runId: "saved@1" });
const transcript = tasks.manager().getSessionFile()!;
const originalTranscript = readFileSync(transcript);
let busy = false;
const host = new CollaborationHost(homeRoot, () => ({ project, tasks, state }), () => busy);
const service = openCollaboration(host.resolve(target).context);

const documents = new AttachmentStore(projectDir, target.taskId);
const selectedFile = join(projectDir, "selected.txt");
const privateFile = join(projectDir, "private.txt");
writeFileSync(selectedFile, "Shared excerpt. Private selected remainder.");
writeFileSync(privateFile, "Unselected attachment body.");
const imported = await documents.import([selectedFile, privateFile]);
assert.deepEqual(imported.errors, []);
const selected = imported.attachments.find(item => item.name === "selected.txt")!;
const unselected = imported.attachments.find(item => item.name === "private.txt")!;
assert.equal(selected.status, "pending");
const options = host.options(target);
assert.deepEqual(options.materials.map(item => item.id).sort(), ["alternate", "copper"]);
assert.ok(options.references.some(item => item.id === selected.id));
assert.ok(!JSON.stringify(options).includes("Shared excerpt."));
assert.ok(!JSON.stringify(options).includes("Unselected attachment body."));

const input: CollaborationSelection = {
	target, kind: "material", instructions: "Propose task-local thermal properties.",
	settings: [], materialIds: ["copper"], references: [{ id: selected.id, startCharacter: 0, maxCharacters: 15 }],
};
const built = host.build(input);
assert.deepEqual(built.draft.shared.references.map(ref => [ref.title, ref.excerpts[0].text]), [["selected.txt", "Shared excerpt."]]);
assert.equal(documents.list().attachments.find(item => item.id === selected.id)?.status, "pending");
assert.ok(!JSON.stringify(built.draft).includes("Private selected"));
assert.ok(!JSON.stringify(built.draft).includes("private.txt"));
assert.ok(!JSON.stringify(built.draft).includes(fixture.geometry.file));
assert.ok(!JSON.stringify(built.draft).includes("mechanical"));
assert.ok(!JSON.stringify(built.draft).includes("emissivity"));
const storedSelected = join(projectDir, ".thermal", "attachments", target.taskId, `${selected.id}.source.txt`);
const linkedSelected = join(projectDir, "linked-selected.txt");
linkSync(storedSelected, linkedSelected);
assert.throws(() => host.build(input), /linked/, "selected attachment reads reject hardlinked snapshots");
unlinkSync(linkedSelected);
const initialHash = hashBasis(built.basis);
documents.remove(unselected.id);
assert.equal(hashBasis(host.basis(target, built.draft.shared)), initialHash, "unselected attachments do not affect the binding");
writeFileSync(cadFile, "Synthetic CAD identity two");
assert.notEqual(hashBasis(host.basis(target, built.draft.shared)), initialHash, "changes to CAD bytes affect the binding");
writeFileSync(cadFile, "Synthetic CAD identity one");
const outside = join(homeRoot, "outside.step");
writeFileSync(outside, "Outside the project");
const link = join(projectDir, "cad", "linked.step");
symlinkSync(outside, link);
const originalCad = (state.draft.geometry as {file:string}).file;
(state.draft.geometry as {file:string}).file = "cad/linked.step";
assert.throws(() => host.basis(target, built.draft.shared), /linked/);
unlinkSync(link);
(state.draft.geometry as {file:string}).file = originalCad;

const fields = { markdown: "Synthetic proposal.", evidence: [], assumptions: [], unresolvedIssues: [] };
let ordinal = 0;
function submit(selection: CollaborationSelection, proposal: Proposal) {
	const data = host.build(selection);
	const binding = bindingOf(service.createDraft(data.draft, data.basis));
	service.publish(binding, data.basis);
	const receipt = service.submit({ ...binding, idempotencyKey: `host-fixture-${++ordinal}`, proposal }, data.basis);
	const validation = service.validateResult(binding, receipt.resultId, data.basis);
	assert.equal(validation.validation.status, "ready", JSON.stringify(validation.validation.issues));
	const candidate = service.getResult(binding, receipt.resultId);
	return { candidate, validation, shared: data.draft.shared };
}

const change = submit(input, {
	...fields, kind: "material", evidence: [{ evidenceId: "doc", title: "Synthetic excerpt", source: "user_data",
		locator: { kind: "reference", referenceId: selected.id, location: "Characters 1–15" } }],
	materials: [{ slotId: "copper", gradeOrSample: "Synthetic copper", conductivityWPerMK: 380,
		densityKgPerM3: 8940, specificHeatJPerKgK: 400, conditions: { temperatureC: [10, 100] }, evidenceIds: ["doc"] }],
});
const expectCode = (code: ErrorCode, run: () => unknown) =>
	assert.throws(run, error => error instanceof CollaborationError && error.code === code);
const adopt = (id = randomUUID()) => host.prepare(target, change.shared, change.validation, change.candidate, id);
const replacement = submit({
	...input, kind: "setup", settings: [{ kind: "materialSlot", id: "copper" }], materialIds: ["alternate"], references: [],
}, { ...fields, kind: "setup", changes: [{ kind: "materialSlot", slotId: "copper", materialId: "alternate" }] });
assert.throws(() => host.checkChanges(target, replacement.shared, replacement.validation, replacement.candidate), /emissivity/);
busy = true;
expectCode("HOST_BUSY", () => adopt());
busy = false;
const stale = adopt();
writeFileSync(cadFile, "Changed after adoption was prepared");
expectCode("REVISION_CONFLICT", () => stale.commit());
writeFileSync(cadFile, "Synthetic CAD identity one");
const taskIndexPath = join(projectDir, ".thermal", "tasks.json");
const originalIndex = readFileSync(taskIndexPath, "utf8");
const uncommitted = adopt();
writeFileSync(taskIndexPath, originalIndex + "\n");
expectCode("STORAGE_FAILED", () => uncommitted.commit());
assert.deepEqual(state.draft, fixture, "a write rejected before rename preserves the live draft");
assert.equal(readFileSync(taskIndexPath, "utf8"), originalIndex + "\n", "adoption does not overwrite a concurrently changed index");
writeFileSync(taskIndexPath, originalIndex);

state.markMeshChosen();
state.markConfirmed();
state.markCaseGenerated(caseDir);
state.markMeshed();
state.recordEstimate({ cells: 1, memoryGB: 1, runtimeMinutes: [1, 2], cores: 1, timingSource: "fixture",
	fitsBudget: true, conflicts: [], notes: [] });
for (const [tool, args] of [
	["review_spec", {}], ["generate_case", {}], ["mesh_case", {}], ["run_solver", { action: "start" }],
] as const) assert.equal(state.gate(tool, args), undefined);

const adoptionId = randomUUID();
const prepared = adopt(adoptionId);
prepared.commit();
const material = state.spec()?.materials.copper;
assert.ok(material?.kind === "solid", "the adopted material remains a valid simulation material");
assert.deepEqual(material.conductivity, { kind: "isotropic", wPerMK: 380 });
assert.equal(material.specificHeatJPerKgK, 400);
assert.deepEqual(material.mechanical, copper.mechanical);
assert.equal(material.emissivity, copper.emissivity);
assert.deepEqual(material.source, { kind: "collaboration", resultId: change.candidate.resultId, retainedSource: copper.source });
assert.ok(state.spec()?.assumptions.some(item => item.source === "inferred" && item.rationale.includes(change.candidate.resultId)));
assert.ok(state.spec()?.assumptions.some(item => item.path === assumedMechanics.path && item.rationale === assumedMechanics.rationale));
assert.deepEqual(state.spec()?.materials.bnSilicone, fixture.materials.bnSilicone);
assert.equal(state.caseDir, caseDir);
assert.equal(tasks.active.runId, "saved@1");
assert.equal(readFileSync(resultFile, "utf8"), "prior run");
assert.deepEqual(readFileSync(transcript), originalTranscript);
assert.match(state.gate("review_spec", {})!, /chosen the mesh/);
assert.match(state.gate("generate_case", {})!, /confirmed/);
assert.match(state.gate("mesh_case", {})!, /generate_case/);
assert.match(state.gate("run_solver", { action: "start" })!, /mesh/);
state.markMeshed();
assert.match(state.gate("run_solver", { action: "start" })!, /estimate_resources/);
assert.equal(hashBasis(host.basis(target, change.shared)), hashBasis(prepared.after));
expectCode("REVISION_CONFLICT", () => adopt());

const reopenedTasks = new TaskStore(projectDir);
const reopened = new CollaborationHost(homeRoot, () => ({ project, tasks: reopenedTasks, state }), () => false);
const proof = { beforeFingerprint: hashBasis(prepared.before), afterFingerprint: hashBasis(prepared.after) };
assert.deepEqual(reopened.adoptionProof(target, adoptionId), proof);
reopenedTasks.checkpoint({ draft: { ...reopenedTasks.active.draft, title: "Later edit" } });
assert.equal(reopened.adoptionProof(target, adoptionId), undefined, "an edited checkpoint is insufficient to recover the original adoption receipt");
assert.equal(reopenedTasks.active.caseDir, "cases/prior");

documents.remove(selected.id);
expectCode("REVISION_CONFLICT", () => host.basis(target, change.shared));
console.log("ok explicit excerpt selection, CAD binding, gate invalidation, material provenance, mechanical/emissivity safety, durable checkpoint proof and prior case preservation");
