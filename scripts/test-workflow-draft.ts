import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import { verifyExcerpt } from "../src/agent/workflow-draft/evidence.ts";
import type { DraftUpdate } from "../src/agent/workflow-draft/schema.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import type { SimulationEngine } from "../src/engine/types.ts";

const scratch = mkdtempSync(join(tmpdir(), "thermal-workflow-draft-"));
const project = join(scratch, "project");
const fixtures = join(scratch, "fixtures");
mkdirSync(fixtures);
const source = (name: string, content: string | Buffer) => {
	const path = join(fixtures, name);
	writeFileSync(path, content);
	return path;
};
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const step = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
let agent: Awaited<ReturnType<typeof createThermalAgent>> | undefined;

try {
	const attachments = new AttachmentStore(project, "example");
	const store = new WorkflowDraftStore(project, attachments);
	const specFile = join(project, "spec.json");
	writeFileSync(specFile, '{"formal":"unchanged"}\n');
	const notes = "Chamber temperature: 40.0 °C\nChamber temperature: 42 °C\n";
	const workbook = new ExcelJS.Workbook();
	const sheet = workbook.addWorksheet("Ratings");
	sheet.addRow(["Input electrical power (W)", 566.12, { formula: "200+40" }]);
	sheet.addRow(["Calibrated", { formula: "1+39", result: 40 }]);
	const workbookBytes = Buffer.from(await workbook.xlsx.writeBuffer());
	const archive = new JSZip();
	archive.file("docs/ratings.xlsx", workbookBytes);
	archive.file("CAD/options/fixture.step", step);
	archive.file("CAD/ignore.step.txt", "Ignored");
	const fixturesInput = [source("assembly.step", step), source("measurements.txt", notes),
		source("reference.zip", await archive.generateAsync({ type: "nodebuffer" }))];
	const imported = await attachments.import(fixturesInput);
	assert.deepEqual(imported.errors, []);
	const [cad, measurements, packageRef] = imported.attachments;
	assert.ok(cad && measurements && packageRef);
	const citeLine = (line: number, quote: string) => ({ attachmentId: measurements.id, locator: { kind: "line" as const, line }, quote });
	const citeCell = (cell: string, quote: string) => ({
		attachmentId: packageRef.id, memberPath: "docs/ratings.xlsx", locator: { kind: "cell" as const, sheet: "Ratings", cell }, quote,
	});
	const temperature = { value: 40, unit: "°C", kind: "measured" as const, citation: citeLine(1, notes.trim().split("\n")[0]!) };
	const input: DraftUpdate = { revision: 0, title: "Chamber test", fields: [{
		key: "chamber-temperature", label: "Chamber temperature", category: "environment", candidates: [temperature],
	}] };
	await assert.rejects(store.update(input), /not been sent/);
	await assert.rejects(store.selectModel({ revision: 0, attachmentId: cad.id }), /not been sent/);
	assert.equal(store.get().revision, 0);
	assert.deepEqual(store.listModels(), []);
	attachments.markSent([cad.id, measurements.id]);
	const sessionManager = SessionManager.inMemory(project);
	sessionManager.appendCustomMessageEntry("fixture", "At 60 °C.", false);
	const userId = sessionManager.appendMessage({ role: "user", content: "[App note: Model reported 25 °C.]\n\nUse a limit of 53 °C.", timestamp: Date.now() });
	const agentDir = join(scratch, "agent"), skillsDir = join(scratch, "skills");
	mkdirSync(agentDir);
	mkdirSync(skillsDir);
	let reviewAvailable = false;
	agent = await createThermalAgent({
		projectDir: project, agentDir, skillsDir, runtimeVersion: "v2512", sessionManager,
		engine: new Proxy({}, { get(_target, name) { throw new Error(`Unexpected engine access: ${String(name)}`); } }) as SimulationEngine,
		ui: { async reviewSpec() { throw new Error("Unexpected legacy review dialog."); },
			async openWorkflowSetupReview() { return { available: reviewAvailable, problems: reviewAvailable ? [] : ["Chamber temperature needs an input."] }; },
			async chooseMesh() { throw new Error("Unexpected mesh."); }, async showView() {} },
		attachments, workflowDraft: store,
	});
	const update = agent.session.getToolDefinition("draft_workflow_conditions")!;
	assert.ok(update);
	assert.ok(agent.session.getToolDefinition("read_workflow_draft"));
	const context = agent.session.extensionRunner.createToolContext("test", undefined);
	const draftBeforeReview = agent.state.hash();
	const previewed = await store.previewModel(store.listModels()[0]!);
	assert.equal(previewed.attachmentId, cad.id);
	assert.equal(store.get().revision, 0);
	const reviewInput = { summary: "Review the selected STEP and operating conditions." };
	const review = () => agent!.session.getToolDefinition("review_spec")!.execute("review", reviewInput, undefined, undefined, context);
	assert.equal((await agent.session.extensionRunner.emitToolCall({ type: "tool_call", toolCallId: "review", toolName: "review_spec", input: reviewInput }))?.block, undefined);
	assert.deepEqual((await review()).details, { status: "blocked", confirmed: false, setupProblems: ["Chamber temperature needs an input."] });
	reviewAvailable = true;
	assert.deepEqual((await review()).details, { status: "awaiting_user", confirmed: false, setupProblems: [] });
	assert.equal(agent.state.hash(), draftBeforeReview);
	assert.match(agent.state.gate("generate_case", {}) ?? "", /has not confirmed/);
	const limit = (value: number, userQuote: string) => ({
		key: "upper-limit", label: "User limit", candidates: [{ value, userQuote, unit: "°C", kind: "user" as const }],
	});
	await assert.rejects(update.execute("test", { ...input, fields: [limit(25, "Model reported 25 °C.")] }, undefined, undefined, context), /literal quotation/);
	await assert.rejects(update.execute("test", { ...input, fields: [limit(60, "At 60 °C.")] }, undefined, undefined, context), /literal quotation/);
	const toolResult = await update.execute("test", { ...input, fields: [...input.fields, limit(53, "Use a limit of 53 °C.")] }, undefined, undefined, context);
	const first = store.get();
	assert.deepEqual(toolResult.details, first);
	assert.equal(first.revision, 1);
	assert.equal(first.model?.attachmentId, cad.id, "One verified sent CAD is proposed on first draft save.");
	assert.equal(first.model?.sha256, hash(step));
	assert.equal(first.fields[0]?.candidates[0]?.source?.sha256, hash(notes));
	assert.equal(first.fields[1]?.candidates[0]?.userMessage?.id, userId);
	await assert.rejects(store.update(input), /draft changed/);
	await assert.rejects(store.update({ ...input, revision: 1, fields: [{
		...input.fields[0]!, candidates: [{ ...temperature, citation: citeLine(2, temperature.citation.quote) }],
	}] }), /absent/);

	attachments.markSent([packageRef.id]);
	assert.equal(store.listModels().length, 2, "Only actual STEP files appear, including exact package members.");
	await assert.rejects(store.selectModel({ revision: 1, attachmentId: packageRef.id, memberPath: "docs/ratings.xlsx" }), /verified STEP/);
	const ranked = { value: 566.12, unit: "W", kind: "rated" as const, citation: citeCell("B1", '"value":566.12') };
	const ratingsOnly = (candidate: typeof ranked): DraftUpdate => ({
		revision: 1, fields: [{ key: "motor-electrical-rating", label: "Electrical rating", candidates: [candidate] }],
	});
	await assert.rejects(store.update(ratingsOnly({ ...ranked, citation: citeCell("A1", ranked.citation.quote) })), /absent/);
	await assert.rejects(store.update(ratingsOnly({ ...ranked, value: 40, citation: citeCell("C1", "200+40") })), /no saved value/);
	const second = await store.update({
		revision: 1, fields: [
			{ ...input.fields[0]!, candidates: [temperature, { ...temperature, value: 42, citation: citeLine(2, "42 °C") }] },
			...ratingsOnly(ranked).fields,
			{ key: "heat-loss", label: "Operating heat loss", category: "heat-source", candidates: [] },
			{ key: "fan-speed", label: "Provisional air speed", category: "boundary", candidates: [{ value: 1, unit: "m/s", kind: "assumed", note: "Exploratory setting, pending user review." }] },
			{ key: "spreadsheet-reference", label: "Saved formula value", category: "measurement", candidates: [{ ...temperature, citation: citeCell("B2", '"cachedResult":40') }] },
		],
	});
	assert.equal(second.fields[0]?.status, "conflict");
	assert.equal(second.fields.find(field => field.key === "heat-loss")?.status, "missing", "Rated electrical input remains separate from operating heat loss.");
	const rating = second.fields.find(field => field.key === "motor-electrical-rating")?.candidates[0];
	assert.equal(rating?.kind, "rated");
	assert.equal(rating.source?.locator, "Ratings!B1");
	assert.equal(rating.source?.sha256, hash(workbookBytes));
	assert.equal(rating.source?.memberPath, "docs/ratings.xlsx");
	const reopened = new WorkflowDraftStore(project, new AttachmentStore(project, "example"));
	assert.deepEqual(reopened.get(), second);
	assert.deepEqual(await reopened.verifyEvidence(), second);
	const otherTask = new WorkflowDraftStore(project, new AttachmentStore(project, "other-task"));
	assert.equal(otherTask.get().revision, 0);
	await assert.rejects(otherTask.update(input), /not been sent/);

	const selection = { revision: 2, attachmentId: packageRef.id, memberPath: "CAD/options/fixture.step" };
	assert.deepEqual(await store.selectModel(selection), second, "An identical STEP under a different attachment keeps the current revision.");
	const alternateName = join(project, "alternate.step");
	const alternateStep = step + "\n";
	writeFileSync(alternateName, alternateStep);
	const alternate = { revision: 2, file: "alternate.step", sha256: hash(alternateStep) };
	const race = await Promise.allSettled([store.selectLocalModel(alternate), reopened.selectLocalModel(alternate)]);
	assert.deepEqual(race.map(result => result.status).sort(), ["fulfilled", "rejected"]);
	const chosen = await store.verifyModel();
	assert.equal(chosen.projectFile, alternate.file);
	assert.equal(chosen.sha256, alternate.sha256);
	assert.equal(readFileSync(specFile, "utf8"), '{"formal":"unchanged"}\n');
	writeFileSync(join(project, chosen.projectFile), "changed");
	await assert.rejects(reopened.verifyModel(), /changed|hash|size/);
	writeFileSync(join(project, ".thermal", "attachments", attachments.taskId, `${measurements.id}.source.txt`), "changed");
	await assert.rejects(store.verifyEvidence(), /changed/);

	const pdf = "[Page 1]\nChamber temperature: 40.0 °C\n[Page 2]\nChamber temperature: 42 °C\n";
	assert.equal(verifyExcerpt(pdf, "pdf", { kind: "page", page: 1 }, "temperature: 40.0 °C", 40), "Page 1");
	assert.throws(() => verifyExcerpt(pdf, "pdf", { kind: "page", page: 1 }, "temperature: 42 °C", 42), /absent/);
	assert.throws(() => verifyExcerpt(pdf, "pdf", { kind: "excerpt" }, "temperature: 42 °C", 42), /exact page/);
	console.log("ok task draft tools, verified quotes and file hashes, missing/conflicting evidence, reopen, explicit model selection and formal spec preservation");
} finally {
	await agent?.dispose();
	rmSync(scratch, { recursive: true, force: true });
}
