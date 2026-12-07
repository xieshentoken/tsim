/** Embedded Pi policies with an offline engine fixture. Real solver acceptance is separate. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createThermalAgent } from "../src/agent/session.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { createContinuationDraftGuard, type SimulationContinuation } from "../src/agent/simulation-continuation.ts";
import type { CadRevision } from "../src/collaboration/cad.ts";
import type { AppUi, MeshOptionsReport, ResourceEstimate, SimulationEngine } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

const home = homeLayout(collaborationTestHome());
ensureHome(home);

const repo = join(import.meta.dirname, "..");
const projectDir = join(home.projects, "continuation");
const caseDir = join(projectDir, "cases", "continuation-fixture");
const runId = "continuation-fixture@123";
mkdirSync(projectDir, { recursive: true });
const fixture = JSON.parse(readFileSync(join(repo, "tutorials", "01-tim-stack", "spec.json"), "utf8")) as SimulationSpec;
fixture.heatSources.push({ id: "heater", body: "chip", powerW: 8 });
const state = new ProjectState(projectDir, "v2512");
const operations: string[] = [];
const report: MeshOptionsReport = {
	memoryBudgetGB: 8, notes: [],
	machine: { cpu: "Offline", performanceCores: 1, logicalCores: 1, memoryGB: 16, platform: process.platform },
	timing: { source: "offline fixture", speedup: [1], fluid: 1e-6, solid: 1e-6 },
	options: [{ id: "mesh", scheme: "rectilinear", level: "coarse", label: "Coarse", detail: "Fixture",
		cells: 1000, cellSizeMm: 2, fluidCells: 0, available: true, fits: true, memoryGB: 0.1, runtimeMinutes: [0, 1], cores: 1 }],
};
const estimate: ResourceEstimate = {
	cells: 1000, memoryGB: 0.1, runtimeMinutes: [0, 1], cores: 1, timingSource: "offline fixture", fitsBudget: true,
	conflicts: [], notes: [],
};
let fits = true, meshPasses = true, approve = true, recordRun = true;
const reviewSummaries: string[] = [];
let onReview: (() => void) | undefined;
const engine: SimulationEngine = {
	async meshOptions() { operations.push("mesh options"); return report; },
	async estimateResources() { operations.push("estimate"); return { ...estimate, fitsBudget: fits }; },
	async generateCase(spec, opts) {
		assert.equal(spec.heatSources.find(item => item.id === "heater")?.powerW, 8);
		assert.equal(opts?.caseKey, request?.caseKey);
		operations.push("generate");
		return { caseDir, files: ["case.json"] };
	},
	async mesh() {
		operations.push("checkMesh");
		return { cells: 1000, regions: [], checkMeshPassed: meshPasses, problems: meshPasses ? [] : ["poor cells"] };
	},
	async startRun() { operations.push("engine start"); return runId; },
	async runStatus(id) { return { runId: id, state: "converged", iteration: 120, residuals: {}, logTail: [] }; },
	async verify() { return [{ name: "Mesh quality", status: "pass", detail: "Fixture" }]; },
	inspectGeometry: forbidden, previewGeometry: forbidden, previewMesh: forbidden, quickEstimate: forbidden,
	quickContext: forbidden, stopRun: forbidden, metrics: forbidden, annotateCaseFile: forbidden,
};
function forbidden(): never { throw new Error("Unexpected engine operation."); }
const ui: AppUi = {
	async chooseMesh() { operations.push("mesh decision"); return { optionId: "mesh" }; },
	async reviewSpec(spec, summary) {
		assert.equal(spec.heatSources.find(item => item.id === "heater")?.powerW, 8);
		reviewSummaries.push(summary);
		onReview?.();
		operations.push("setup decision");
		return approve ? { confirmed: true } : { confirmed: false, feedback: "Return to setup." };
	},
	async showView() { forbidden(); },
};
let request: SimulationContinuation | undefined;
const start = { action: "start" };
function reset() {
	state.restoreDraft(fixture);
	operations.length = 0;
	fits = meshPasses = approve = recordRun = true;
	request = {
		caseKey: "11111111-1111-4111-8111-111111111111",
		assertDraft: createContinuationDraftGuard(state.draft, [{ kind: "heatSourcePower", heatSourceId: "heater", unit: "W", before: 5, after: 8 }]),
		claimRun(dir, spec) {
			assert.equal(dir, caseDir);
			assert.equal(spec.heatSources[0].powerW, 8);
			operations.push("durable claim");
		},
		onRunStarted(id) {
			assert.equal(id, runId);
			operations.push("durable run link");
			if (!recordRun) throw new Error("Injected receipt failure.");
		},
	};
}

const agent = await createThermalAgent({
	projectDir, agentDir: home.agent, skillsDir: join(repo, "skills"), engine, ui, state, runtimeVersion: "v2512",
	sessionManager: SessionManager.inMemory(projectDir), simulationContinuation: () => request,
});
try {
	let sequence = 0;
	const runner = agent.session.extensionRunner;
	async function call(name: string, input: Record<string, unknown> = {}) {
		const id = `offline-${++sequence}`;
		const permission = await runner.emitToolCall({ type: "tool_call", toolCallId: id, toolName: name, input });
		if (permission?.block) throw new Error(permission.reason);
		return agent.session.getToolDefinition(name)!.execute(id, input, undefined, undefined, runner.createToolContext(id, undefined));
	}
	const summary = { summary: "Verify the setup with the adopted 8 W body source." };
	async function throughMesh(estimateFirst: boolean) {
		await call("choose_mesh", summary);
		await call("review_spec", summary);
		if (estimateFirst) await call("estimate_resources");
		await call("generate_case");
		await call("mesh_case");
	}

	reset();
	await assert.rejects(call("review_spec", summary), /Choose a mesh/);
	await assert.rejects(call("generate_case"), /confirmed/);
	await assert.rejects(call("start_study"), /single-run/);
	await assert.rejects(call("compare_materials", { run: true }), /single-run/);
	await assert.rejects(call("save_material", { acceptWarnings: true }), /single-run/);
	await assert.rejects(call("run_solver", { action: "status", runId: "earlier@1" }), /run ID/);
	await assert.rejects(call("update_spec", { changes: [{ path: "/heatSources", source: "user", value: [{ ...fixture.heatSources[0], powerW: 5 }], rationale: "Forged change" }] }), /adopted heat source/);
	assert.deepEqual(state.draft.heatSources, fixture.heatSources);
	await call("update_spec", { changes: [{ path: "/title", source: "user", value: "Locally completed setup", rationale: "Fixture" }] });
	assert.equal(state.draft.title, "Locally completed setup");

	approve = false;
	await call("choose_mesh", summary);
	await call("review_spec", summary);
	assert.equal(reviewSummaries.at(-1), summary.summary);
	await assert.rejects(call("choose_mesh", summary), /declined/);
	await assert.rejects(call("generate_case"), /declined/);
	assert.deepEqual(operations, ["mesh options", "mesh decision", "setup decision"]);
	console.log("ok  real Pi extension scopes tools, preserves adopted values and respects native rejection");

	reset();
	await throughMesh(false);
	await assert.rejects(call("run_solver", start), /estimate_resources/);
	fits = false;
	await call("estimate_resources");
	await assert.rejects(call("run_solver", start), /exceeds/);
	fits = true;
	await call("estimate_resources");
	meshPasses = false;
	await call("mesh_case");
	await assert.rejects(call("run_solver", start), /checkMesh/);
	assert.ok(!operations.includes("engine start"));
	console.log("ok  genuine tool state requires resource fit and a passing checkMesh report");

	reset();
	await throughMesh(true);
	await call("run_solver", start);
	assert.deepEqual(operations.slice(-3), ["durable claim", "engine start", "durable run link"]);
	await assert.rejects(call("run_solver", start), /second solver start/);
	await assert.rejects(call("generate_case"), /already dispatched/);
	assert.deepEqual((await call("run_solver", { action: "status", runId })).details, await engine.runStatus(runId));
	await call("verify_results", { runId });
	assert.equal(operations.filter(op => op === "engine start").length, 1);
	console.log("ok  claim and run link surround one solver launch and only the linked result is accessible");

	reset();
	await throughMesh(true);
	recordRun = false;
	await assert.rejects(call("run_solver", start), /receipt failure/);
	await assert.rejects(call("run_solver", start), /second solver start/);
	await assert.rejects(call("verify_results", { runId }), /run ID/);
	assert.equal(operations.filter(op => op === "engine start").length, 1);
	request = undefined;
	assert.equal(await runner.emitToolCall({ type: "tool_call", toolName: "lookup_material", toolCallId: "ordinary", input: { query: "silicon" } }), undefined);
	console.log("ok  ambiguous launch receipt blocks retry and the ordinary Pi policy returns after the turn");

	const revision: CadRevision = {
		kind: "cadRevision", file: "cad/plate.step", units: "mm", source: "downloadedStep", sha256: "a".repeat(64), sizeBytes: 4096, testedPairs: 0,
		bodies: [{ cadName: "Plate", minMm: [-1, 0, 0], maxMm: [9, 10, 20], volumeMm3: 2000, thinnestMm: 10, boxShaped: true }],
	};
	const cad: SimulationSpec = {
		...fixture,
		geometry: { kind: "cad", format: "step", file: revision.file, units: revision.units, unitsConfirmedByUser: false,
			bodies: [{ id: "solid1", cadName: "Plate", role: "solid", material: "copper" }] },
		boundaries: [
			{ id: "topTemperature", where: { kind: "bodyFace", body: "solid1", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } },
			{ id: "sideTemperature", where: { kind: "bodyFace", body: "solid1", side: "xMin" }, condition: { kind: "fixedTemperature", temperatureC: 35 } },
		],
		heatSources: [{ id: "heater", body: "solid1", powerW: 8 }],
		interfaces: [], assumptions: [], outputs: { metrics: ["maxTemperature"], probes: [] },
	};
	state.restoreDraft(cad);
	approve = true;
	reviewSummaries.length = 0;
	const guard = createContinuationDraftGuard(state.draft, [revision]);
	let bytesChanged = false;
	request = {
		caseKey: "22222222-2222-4222-8222-222222222222", fixedCadSetup: true,
		assertDraft(draft) { guard(draft); if (bytesChanged) throw new Error("The STEP changed during review."); },
		claimRun: forbidden, onRunStarted: forbidden,
	};
	await call("choose_mesh", summary);
	const wrongSummary = { summary: "The top face is Z = 25 mm and the plate generates 10 W." };
	await assert.rejects(call("review_spec", wrongSummary), /saved STEP inspection/);
	assert.deepEqual(reviewSummaries, []);
	request.cadRevision = revision;
	onReview = () => { bytesChanged = true; };
	await assert.rejects(call("review_spec", wrongSummary), /STEP changed during review/);
	assert.match(state.gate("generate_case", {})!, /not confirmed/);
	onReview = undefined;
	bytesChanged = false;
	await call("review_spec", wrongSummary);
	const shown = reviewSummaries.at(-1) ?? "";
	assert.match(shown, /Plate \(solid1\) · 10 × 10 × 20 mm/);
	assert.match(shown, /zMax \(Z = 20 mm\) held at 25 °C/);
	assert.match(shown, /xMin \(X = -1 mm\) held at 35 °C/);
	assert.match(shown, /8 W generated in the solid/);
	assert.match(shown, /conductivity 388 W\/\(m·K\) · density 8940 kg\/m³ · specific heat 385 J\/\(kg·K\)/);
	assert.match(shown, /rectilinear · coarse · 2 mm cell size/);
	assert.doesNotMatch(shown, /Z = 25 mm|10 W/);
	assert.equal(state.gate("generate_case", {}), undefined);
	console.log("ok  CAD setup review uses inspected face coordinates and mapped conditions and refuses changed STEP evidence");
} finally {
	await agent.dispose();
}
