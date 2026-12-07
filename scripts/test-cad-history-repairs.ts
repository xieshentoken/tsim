import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RepairHistoryCache, repairHistory } from "../src/app/main/simulation-workflow/cad-history-repairs.ts";
import { DecisionLog } from "../src/workflow/decisions.ts";

const project = mkdtempSync(join(realpathSync(tmpdir()), "thermal-repair-history-"));
const taskId = "task-with-repairs";
const sourceSha256 = "a".repeat(64);
const outputSha256 = "b".repeat(64);
const cad = join(project, ".thermal", "simulation-workflow", taskId, "cad");
const cache = new RepairHistoryCache();
const history = () => repairHistory(project, taskId, cache);
try {
	mkdirSync(cad, { recursive: true });
	const save = (file: string, data: object) => writeFileSync(join(cad, file), JSON.stringify(data));
	const plan = { id: randomUUID(), sourceFile: "cad/parts.step", sourceSha256, specHash: "d".repeat(64),
		probeEvidenceId: randomUUID(), workflowRevision: 2, description: "Remove the measured volume.",
		boundsMm: { min: [0, 0, 0], max: [1, 1, 1] }, retain: { index: 0 }, trim: { index: 1 } };
	const blocked = { version: 1, taskId, plan, stage: "blocked", problem: "Native check failed.",
		failure: { phase: "reconstruction-native", reconstruction: { bodyChecks: [
			{ bodyIndex: 76, nativeExact: true, readback: { exact: false } },
		] } } };
	save("current.json", blocked);
	const first = history();
	assert.equal(first.length, 1);
	assert.equal(first[0].stepEffect, "unchanged");
	assert.equal(first[0].modelFile, plan.sourceFile);
	assert.match(first[0].evidence?.facts?.find(row => row.label === "Body 76")?.value ?? "", /Native passed.*STEP readback failed/);

	save(`dismissed-${plan.id}.json`, blocked);
	assert.equal(history().length, 1, "current and archived copies represent one review");
	const outputId = randomUUID();
	const outputFile = `.thermal/geometry/geometry-repairs/${outputId}/revision.step`;
	const candidate = { schemaVersion: 1, source: { sha256: sourceSha256, sizeBytes: 32, lengthUnit: "mm", coordinateUnit: "mm" },
		outputSha256, operation: { retainBodyIndex: 0, trimBodyIndex: 1, boundsMm: plan.boundsMm },
		removedVolumeMm3: 10, residualOverlapMm3: 0, contactAreaMm2: 2,
		bodyMapping: ["retained", "trimmed"].map((name, i) => ({ sourceIndex: i, sourceName: name, candidateIndex: i,
			candidateName: name, beforeVolumeMm3: 40, afterVolumeMm3: i ? 30 : 40 })),
		requiresRemapping: ["materials", "boundaries", "interfaces", "heatSources"], outputFile,
		metadataFile: outputFile.replace(/step$/, "json") };
	const candidateRecord = { version: 1, taskId, stage: "candidate", plan: { ...plan, id: randomUUID() }, candidate };
	save(`approved-${outputId}.json`, candidateRecord);
	save("current.json", { ...candidateRecord, adoptionIntentHash: "c".repeat(64) });
	assert.equal(history().find(row => row.modelFile === outputFile)?.stepEffect, "candidate", "adoption intent alone is pending");
	const adopted = { ...candidateRecord, stage: "adopted", adoptedSpecHash: "e".repeat(64) };
	save("current.json", adopted);
	save(`adopted-${outputId}.json`, adopted);
	save("current.json", { ...blocked, plan: { ...plan, id: randomUUID() } });
	const rows = history();
	assert.equal(rows.filter(row => row.modelFile === outputFile).length, 1);
	assert.equal(rows.find(row => row.modelFile === outputFile)?.stepEffect, "adopted");
	assert.ok(rows.some(row => row.kind === "source" && row.modelSha256 === sourceSha256));
	assert.equal(rows.filter(row => row.stepEffect === "unchanged").length, 2);
	assert.deepEqual(repairHistory(project, "different-task", cache), []);

	const other = join(project, ".thermal/simulation-workflow/other");
	mkdirSync(other);
	symlinkSync(cad, join(other, "cad"));
	assert.deepEqual(repairHistory(project, "other", cache), []);
	symlinkSync(join(cad, "current.json"), join(cad, `dismissed-${randomUUID()}.json`));
	assert.deepEqual(history(), rows);

	const name = "cad/simplified/parts-defeature-1.step";
	mkdirSync(join(project, "cad/simplified"), { recursive: true });
	writeFileSync(join(project, name), "mocked STEP");
	writeFileSync(join(project, name + ".lineage.json"), JSON.stringify({ schemaVersion: 1, kind: "defeature", source: { file: plan.sourceFile, sha256: sourceSha256 },
		output: { file: name, sha256: outputSha256 }, summary: "Removed one reviewed feature." }));
	assert.ok(!history().some(row => row.modelFile === name), "standalone files have no task proof");
	const decisions = new DecisionLog(project, taskId);
	decisions.append({ by: "user", kind: "user-confirmation", stage: "geometry", evidence: [name, outputSha256],
		summary: "Adopted the reviewed STEP candidate.", specHash: plan.specHash });
	const simplification = history().find(row => row.modelFile === name);
	assert.equal(simplification?.stepEffect, "adopted");
	assert.equal(simplification?.detail, "Removed one reviewed feature.");
	assert.equal(simplification?.modelSha256, outputSha256);
	assert.deepEqual(repairHistory(project, "different-task", cache), []);
	console.log("ok task-scoped CAD repair history, dismissal, creation and adoption receipts, STEP readback and simplified adoption");
} finally {
	rmSync(project, { recursive: true, force: true });
}
