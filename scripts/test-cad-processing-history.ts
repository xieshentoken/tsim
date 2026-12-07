import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CadProcessingHistory } from "../src/app/main/simulation-workflow/cad-processing-history.ts";
import { workflowPreviewChoices } from "../src/app/main/simulation-workflow/model-preview.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const project = realpathSync(mkdtempSync(join(tmpdir(), "thermal-processing-history-")));
const manager = SessionManager.inMemory(project);
const task = manager.getSessionId();
const model = { attachmentId: randomUUID(), name: "plate.step", projectFile: "cad/plate.step", sha256: "a".repeat(64), bytes: 42 };
const evidenceId = randomUUID();
const evidenceFile = `.thermal/geometry/feature-evidence/${evidenceId}.json`;
const path = join(project, evidenceFile);
const history = new CadProcessingHistory();
try {
	const patch = { schemaVersion: 1, file: model.projectFile, evidenceId, evidenceFile,
		source: { sha256: model.sha256, sizeBytes: 42, lengthUnit: "mm", coordinateUnit: "mm" },
		plate: { bodyIndex: 0, cadName: "plate", instancePath: ["plate"], bottomFaceIndex: 4, bottomZMm: 0 },
		boundsMm: { min: [0, 0], max: [1, 1] }, areaMm2: 1, nominalAreaMm2: 1, eligible: true, envelopeEvidenceId: randomUUID() };
	const bytes = JSON.stringify(patch);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, bytes);
	const where = { kind: "cadPatch", evidenceId, evidenceSha256: createHash("sha256").update(bytes).digest("hex") };
	manager.appendMessage({ role: "toolResult", toolCallId: randomUUID(), toolName: "preview_surface_patch", content: [],
		details: { ...patch, where }, isError: false, timestamp: Date.now() });
	const settings = { geometry: { kind: "cad", file: model.projectFile }, boundaries: [{ id: "heater", where, condition: { kind: "surfacePower", powerW: 80 } }] };
	const read = () => history.refresh(project, task, model, settings as SimulationSpec, manager);
	assert.equal(read().length, 3);
	assert.equal(read().find(row => row.kind === "setup")?.stepEffect, "unchanged");
	assert.equal(history.evidenceFile(project, evidenceId), path);
	assert.throws(() => history.evidenceFile(project, "../../unrelated.json"));
	settings.geometry.file = "cad/other.step";
	assert.ok(!read().some(row => row.kind === "setup"));
	settings.geometry.file = model.projectFile;
	where.evidenceSha256 = "c".repeat(64);
	assert.ok(!read().some(row => row.kind === "setup"));

	const candidate = "cad/revision.step";
	mkdirSync(join(project, "cad")); writeFileSync(join(project, candidate), "saved step");
	const choices = workflowPreviewChoices(project, model, [model], model.projectFile, undefined, undefined, [
		{ id: "revision", kind: "revision", title: "Saved version", detail: "", stepEffect: "candidate", modelFile: candidate, modelSha256: "b".repeat(64) },
		{ id: "missing", kind: "revision", title: "Deleted version", detail: "", stepEffect: "candidate", modelFile: "cad/gone.step", modelSha256: "d".repeat(64) },
	]);
	assert.deepEqual(choices.map(choice => choice.model.role), ["setup", "history"]);
	assert.equal(choices[1]?.model.sha256, "b".repeat(64));
	rmSync(path);
	symlinkSync(join(project, candidate), path);
	assert.throws(() => history.evidenceFile(project, evidenceId));
	assert.ok(!read().some(row => row.kind === "surface"));
} finally { rmSync(project, { recursive: true, force: true }); }

console.log("PASS CAD processing history binds heating assignments, evidence and version previews to their receipts.");
