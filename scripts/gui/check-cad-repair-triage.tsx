/** Restore a real blocked review in isolation and check the registered read-only tools. */
import assert from "node:assert/strict";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Value } from "typebox/value";

import { AttachmentStore } from "../../src/agent/attachments/store.ts";
import { ProjectState } from "../../src/agent/project-state.ts";
import { createThermalAgent } from "../../src/agent/session.ts";
import { ConversationSimulation } from "../../src/app/main/simulation-workflow/host.ts";
import type { CadRepairRecord } from "../../src/app/main/simulation-workflow/cad-repair-store.ts";
import { CadRepairFailure } from "../../src/app/renderer/workflow/CadRepairFailure.tsx";
import type { CadRepairView } from "../../src/app/shared/cad-workflow.ts";
import { readMeshPartitionEvidence } from "../../src/engine/cad/mesh-partition-evidence.ts";
import type { SimulationEngine } from "../../src/engine/types.ts";
import { ensureHome, homeLayout } from "../../src/platform/home.ts";

const [fixtureProject, settingsFile, taskId, ...nativePartitionReports] = process.argv.slice(2);
assert.ok(fixtureProject && settingsFile && taskId, "Supply a frozen project copy, its saved task settings, and task ID.");
const reviewPath = `.thermal/simulation-workflow/${taskId}/cad/current.json`;
const recordBytes = readFileSync(join(fixtureProject, reviewPath));
const record = JSON.parse(recordBytes.toString()) as CadRepairRecord;
assert.equal(record.plan.strategy, "edge-surface-reconstruction");
assert.equal(record.stage, "blocked");
const plan = record.plan;
assert.ok(plan.protectionAttachment && record.failure?.evidenceFile);

const work = mkdtempSync(join(tmpdir(), "thermal-triage-review-"));
const project = join(work, "project");
const sources = [
	reviewPath, plan.sourceFile, record.failure.evidenceFile,
	`.thermal/geometry/evidence/${plan.probeEvidenceId}.json`,
	`.thermal/geometry/evidence/${plan.cadValidityEvidenceId}.json`,
	`.thermal/workflow-drafts/${taskId}.json`,
	`.thermal/attachments/${taskId}/index.json`,
	`.thermal/attachments/${taskId}/${plan.protectionAttachment.id}.source.json`,
];
for (const file of sources) {
	const target = join(project, file);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(join(fixtureProject, file), target, constants.COPYFILE_FICLONE);
}
const workerMustNotRun = () => { throw new Error("A read-only diagnosis tried to run a worker."); };
const engine = {
	diagnoseCadValidity: workerMustNotRun, createReconstructionCandidate: workerMustNotRun, prepareConformalMesh: workerMustNotRun,
} as unknown as SimulationEngine;
const state = new ProjectState(project, "v2512");
state.restoreDraft(JSON.parse(readFileSync(settingsFile, "utf8")));
assert.equal(state.hash(), plan.specHash);
const attachments = new AttachmentStore(project, taskId);
const workflow = new ConversationSimulation(state, taskId, attachments, engine, false, undefined, workerMustNotRun);
const home = homeLayout(join(work, "home"));
ensureHome(home);
const agent = await createThermalAgent({ state, engine, projectDir: project, agentDir: home.agent,
	skillsDir: resolve("skills"), runtimeVersion: "v2512", cadWorkflow: workflow.cad, workflowDraft: workflow.store,
	ui: { reviewSpec: workerMustNotRun, showView: workerMustNotRun, chooseMesh: workerMustNotRun } });

try {
	const runner = agent.session.extensionRunner;
	assert.ok(runner);
	async function tool(name: string, input: Record<string, unknown>) {
		const registered = agent.session.getToolDefinition(name);
		assert.ok(registered && Value.Check(registered.parameters, input));
		const id = `triage-${name}`;
		const gate = await runner!.emitToolCall({ type: "tool_call", toolCallId: id, toolName: name, input });
		assert.equal(gate?.block, undefined);
		return registered!.execute(id, input, undefined, undefined, runner!.createToolContext(id, undefined));
	}
	const status = () => tool("prepare_conformal_mesh", { action: "repair_status" });
	const readBlocked = async () => (await workflow.cad.readRepairStatus())?.failure?.diagnostics;
	const result = await status();
	const text = result.content.find(part => part.type === "text")?.text;
	assert.ok(text);
	const reply = JSON.parse(text) as CadRepairView & { status: string };
	assert.equal(reply.status, "blocked");
	const report = reply.diagnostics!;
	assert.equal(report.workflowRevision, plan.workflowRevision);
	assert.equal(report.sourceSha256, plan.sourceSha256);
	assert.equal(report.original.evidence?.id, plan.cadValidityEvidenceId);
	assert.equal(report.exchange.evidence?.id, record.failure.evidenceId);
	assert.equal(report.exchange.evidence?.binding, "saved-operation");
	assert.deepEqual(report.original.occurrences?.map(b => [b.bodyIndex, b.failedFacesObserved]), [[49, 28], [76, 7]]);
	assert.equal(report.original.uncheckedOccurrences, 250);
	assert.deepEqual(report.original.occurrences?.map(b => [b.reportedFindings, b.omittedFindings]), [[66, 58], [19, 11]]);
	assert.equal(report.exchange.noEditBaseline, undefined);
	assert.equal(report.partition.status, "unknown");
	assert.equal(report.publication, false);
	const readback = report.exchange.occurrences?.find(body => body.bodyIndex === 76);
	const guides = readback?.findings.filter(row => row.approvedTrim);
	assert.deepEqual(guides?.map(row => row.edgeIndex).sort((a, b) => a! - b!), [1, 9, 31]);
	const e31 = guides?.find(row => row.edgeIndex === 31);
	assert.ok(e31?.observedDeviationMm && e31.observedDeviationMm > .00379 && e31.observedDeviationMm < .00381 &&
		e31.originalToleranceMm && e31.receiverToleranceMm && e31.anchorPointsMm?.length === 2);
	assert.ok(readback?.omittedFindings);
	const restored = (await workflow.view()).cad!;
	assert.deepEqual(JSON.parse(JSON.stringify(restored.failure?.diagnostics)), report);
	const card = renderToStaticMarkup(<CadRepairFailure plan={restored.plan} failure={restored.failure!} />);
	for (const label of ["Original CAD", "Default STEP exchange for this attempt", "Partition",
		"No verified partition receipt", "No no-edit STEP comparison", "original tolerance", "readback tolerance",
		"Edge 1 · faces", "Edge 9 · faces", "Edge 31 · faces", "250 instances outside", "No STEP candidate was published."]) assert.ok(card.includes(label), label);

	const skill = await tool("read_skill", { name: "cad-preparation" });
	const guidance = skill.content.find(part => part.type === "text")?.text;
	assert.ok(guidance?.includes("validity.compareDefaultStep: true"));
	assert.ok(guidance?.includes("when a matched no-edit or per-edge comparison establishes it"));
	assert.ok(guidance?.includes("an authorized retry addresses a documented temporary failure"));

	const checkpointPath = join(project, reviewPath);
	assert.deepEqual(readFileSync(checkpointPath), recordBytes);
	const interrupted = JSON.stringify({ ...record, stage: "repairing" });
	writeFileSync(checkpointPath, interrupted);
	assert.equal((await workflow.cad.readRepairStatus())?.stage, "repairing");
	assert.equal(readFileSync(checkpointPath, "utf8"), interrupted);
	writeFileSync(checkpointPath, recordBytes);

	const failurePath = join(project, record.failure.evidenceFile);
	const savedBytes = readFileSync(failurePath);
	const older = JSON.parse(savedBytes.toString());
	delete older.details.cadReconstruction;
	writeFileSync(failurePath, JSON.stringify(older));
	let diagnostics = await readBlocked();
	assert.equal(diagnostics?.original.status, "observed");
	assert.equal(diagnostics?.exchange.status, "unknown");
	assert.equal(diagnostics?.exchange.evidence?.id, record.failure.evidenceId);

	const foreign = JSON.parse(savedBytes.toString());
	foreign.sourceSha256 = "1".repeat(64);
	writeFileSync(failurePath, JSON.stringify(foreign));
	diagnostics = await readBlocked();
	assert.equal(diagnostics?.exchange.status, "unknown");
	assert.equal(diagnostics?.exchange.evidence, undefined);
	foreign.sourceSha256 = plan.sourceSha256;
	foreign.operation.bodyIndices = [49];
	writeFileSync(failurePath, JSON.stringify(foreign));
	assert.equal((await readBlocked())?.exchange.status, "unknown");
	writeFileSync(failurePath, savedBytes);

	const attachment = join(project, `.thermal/attachments/${taskId}/${plan.protectionAttachment.id}.source.json`);
	const protection = readFileSync(attachment);
	writeFileSync(attachment, "{}");
	diagnostics = await readBlocked();
	assert.equal(diagnostics?.original.status, "unknown");
	assert.equal(diagnostics?.exchange.status, "unknown");
	writeFileSync(attachment, protection);

	// The test owns a copy of the STEP. Replace only that copy to prove the active
	// review hashes the bytes before returning any measured findings.
	writeFileSync(join(project, plan.sourceFile), "ISO-10303-21;\nEND-ISO-10303-21;\n");
	diagnostics = await readBlocked();
	assert.equal(diagnostics?.original.status, "unknown");
	assert.equal(diagnostics?.exchange.status, "unknown");
	assert.equal((await workflow.cad.displayRepairStatus(true))?.failure?.diagnostics, undefined);

	const sample = { schemaVersion: 1, stage: "fragment-lineage", method: "occt-volume-fragment-lineage",
		volumeMeasurement: "occ-default-integration",
		inputSha256: plan.sourceSha256, inputSizeBytes: 233374930, issueCount: 1, omittedIssueCount: 0,
		sourceCount: 2, fragmentCount: 2, categoryCounts: { "source-volume-changed": 1 },
		issues: [{ kind: "source-volume-changed", sourceIndex: 76, sourceVolumeMm3: 1.568,
			partitionVolumeMm3: 1.569, relativeDifference: .001, relativeTolerance: .00001 }],
		unmeasured: [] };
	assert.equal(readMeshPartitionEvidence(sample, { sha256: plan.sourceSha256, sizeBytes: 233374930 })?.issues[0]?.sourceIndex, 76);
	assert.equal(readMeshPartitionEvidence(sample, { sha256: "2".repeat(64), sizeBytes: 233374930 }), undefined);
	for (const file of nativePartitionReports) {
		const raw = JSON.parse(readFileSync(file, "utf8")).failure.meshPartition;
		const source = { sha256: raw.inputSha256, sizeBytes: raw.inputSizeBytes };
		const actual = readMeshPartitionEvidence(raw, source);
		assert.ok(actual);
		assert.equal(actual.volumeMeasurement, "occ-default-integration");
		assert.equal(actual.issueCount, actual.issues.length + actual.omittedIssueCount);
		if (actual.stage === "source-volume") {
			assert.equal(actual.fragmentCount, null);
			assert.equal(actual.categoryCounts["source-invalid-volume"], 2);
			assert.match(actual.unmeasured[0]?.reason ?? "", /invalid-source-volume/);
		} else {
			const ambiguity = actual.issues.find(row => row.kind === "ambiguous-ownership");
			assert.ok(ambiguity?.owners?.length && ambiguity.ownerRegions?.length && ambiguity.ownerCount && ambiguity.fragmentVolumeMm3 !== undefined);
		}
		assert.equal(readMeshPartitionEvidence({ ...raw, categoryCounts: {} }, source), undefined);
	}
	const skipped = { ...sample, unmeasured: [{
		check: "source-volume-changed", reason: "source-lineage-incomplete", count: 2,
		samples: [{ sourceIndex: 76, region: "steel", fragmentTag: 19 }], omittedSampleCount: 1,
	}] };
	assert.deepEqual(readMeshPartitionEvidence(skipped, { sha256: plan.sourceSha256, sizeBytes: 233374930 })?.unmeasured[0]?.samples
		.map(({ sourceIndex, region, fragmentTag }) => [sourceIndex, region, fragmentTag]), [[76, "steel", 19]]);
	console.log(JSON.stringify({ sourceSha256: report.sourceSha256, workflowRevision: report.workflowRevision,
		originalEvidenceId: report.original.evidence?.id, exchangeEvidenceId: report.exchange.evidence?.id,
		original: report.original.occurrences?.map(({ bodyIndex, failedFacesObserved, reportedFindings, maxMeasuredDeviationMm }) =>
			({ bodyIndex, failedFacesObserved, reportedFindings, maxMeasuredDeviationMm })),
		approvedReadbackGuides: guides, unmeasured: { noEditBaseline: true, partition: true }, candidatePublished: report.publication }));
	console.log("Real reference-part review restored via the registered Pi status tool and both CAD evidence sections. Three approved edges appear in tool text and the blocked card. Missing and mismatched evidence fail closed.");
} finally {
	await agent.dispose();
}
