import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { simplifyTools } from "../src/agent/simplify-tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import { adoptSimplifiedGeometry } from "../src/app/main/simulation-workflow/simplified-adoption.ts";
import { readLineage, sha256Of, writeLineage } from "../src/engine/cad/simplify.ts";
import type { AppUi, SimulationEngine } from "../src/engine/types.ts";
import { DecisionLog } from "../src/workflow/decisions.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "thermal-adoption-"));
try {
	const candidate = "cad/simplified/rod-stlImport-1.step";
	const source = "cad/rod.stl";
	const stepBytes = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
	mkdirSync(join(root, "cad", "simplified"), { recursive: true });
	writeFileSync(join(root, source), "fixture STL");
	writeFileSync(join(root, candidate), stepBytes);
	const outputSha256 = sha256Of(join(root, candidate));
	writeLineage(root, {
		schemaVersion: 1, kind: "stlImport", createdAt: new Date().toISOString(),
		source: { file: source, sha256: sha256Of(join(root, source)), units: "mm" },
		output: { file: candidate, sha256: outputSha256 }, operation: {}, summary: "Fixture STL conversion",
		result: { format: "ascii", triangles: 12, facesBuilt: 6, units: "mm", scaleToMm: 1,
			boxMm: { min: [0, 0, 0], max: [1, 1, 1] }, volumeMm3: 1, stlVolumeMm3: 1,
			volumeChangePercent: 0, outputSha256, seconds: 1, body: "ROD" },
	});
	const attachments = new AttachmentStore(root, "adoption-test");
	const workflow = new WorkflowDraftStore(root, attachments);
	const state = new ProjectState(root, "v2512");
	const decisions = new DecisionLog(root, workflow.taskId);
	const adopt = (reviewGeometry: NonNullable<AppUi["reviewGeometry"]>) =>
		adoptSimplifiedGeometry({ candidate }, state, workflow, attachments, { reviewGeometry } as AppUi, decisions);
	const before = state.hash();
	assert.equal((await adopt(async () => ({ confirmed: false, feedback: "Keep the original model" }))).adopted, false);
	assert.equal(state.hash(), before);
	assert.equal(workflow.get().revision, 0);
	await assert.rejects(adopt(async () => {
		writeFileSync(join(root, candidate), stepBytes + "\n");
		return { confirmed: true };
	}), /changed after it was written/);
	assert.equal(attachments.list().attachments.length, 0);
	writeFileSync(join(root, candidate), stepBytes);
	const approved = await adopt(async title => {
		assert.equal(title, "Adopt STEP candidate");
		return { confirmed: true };
	});
	assert.equal(approved.adopted, true);
	const selected = await workflow.verifyModel();
	assert.equal(selected.sha256, outputSha256);
	assert.equal((state.draft.geometry as { file: string }).file, selected.projectFile);
	assert.equal(readLineage(root, selected.projectFile)?.source.file, source);
	assert.equal(decisions.list().length, 1);
	const history = simplifyTools({ engine: {} as SimulationEngine, state, ui: {} as AppUi }).find(tool => tool.name === "geometry_lineage")!;
	const readHistory = async () => {
		const item = (await history.execute("history", { file: candidate } as never, undefined, undefined, undefined as never)).content[0];
		assert.equal(item.type, "text");
		return item.text;
	};
	assert.match(await readHistory(), /Fixture STL conversion/);
	writeFileSync(join(root, source), "changed STL");
	let broken = await readHistory();
	assert.match(broken, /Fixture STL conversion/);
	assert.match(broken, /History ends at cad\/rod\.stl.*SHA-256 differs/);
	const lineagePath = join(root, candidate + ".lineage.json");
	const savedLineage = readFileSync(lineagePath);
	writeFileSync(lineagePath, "{");
	broken = await readHistory();
	assert.match(broken, /could not be read as JSON/);
	rmSync(lineagePath);
	assert.match(await readHistory(), /expected STEP lineage record is missing/);
	writeFileSync(join(root, "unrelated.json"), savedLineage);
	symlinkSync(join(root, "unrelated.json"), lineagePath);
	assert.match(await readHistory(), /Symbolic links are not accepted/);
	rmSync(lineagePath);
	writeFileSync(lineagePath, savedLineage);
	writeFileSync(join(root, candidate), "changed STEP");
	assert.match(await readHistory(), /candidate STEP SHA-256 differs/);

	console.log("ok native candidate approval, rejection, tamper check and task STEP registration");
} finally {
	rmSync(root, { recursive: true, force: true });
}
