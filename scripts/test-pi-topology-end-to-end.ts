/** Exercise the desktop's registered Pi tools and actual local CNC runtime in an isolated project. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { createThermalAgent } from "../src/agent/session.ts";
import type { TopologyCaseOption } from "../src/engine/topology/case-input.ts";
import type { TopologyStudy } from "../src/engine/topology/study-runner.ts";
import type { AppUi, SimulationEngine } from "../src/engine/types.ts";
import { DecisionLog } from "../src/workflow/decisions.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = join(root, ".scratch");
mkdirSync(scratch, { recursive: true });
const project = mkdtempSync(join(scratch, "pi-cnc-"));
const agentDir = join(project, "agent");
const home = realpathSync(process.env.THERMAL_HOME ?? join(root, ".thermal-home"));
// Optional acceptance against the existing saved 61-pin Case in a user-supplied test-coldplate project.
const savedCaseProject = process.argv[2];
const savedCase = "synthetic-pin-fin-cold-plate-283e2f2f";
const selection = savedCaseProject ? "case:" + savedCase : "demo:pin-fin-35";
const limitPa = savedCaseProject ? 300 : 12;
if (savedCaseProject) {
	for (const file of [`cases/${savedCase}/.thermal/case.json`, "cad/pinfin-coldplate.step"]) {
		mkdirSync(dirname(join(project, file)), { recursive: true });
		copyFileSync(join(savedCaseProject, file), join(project, file));
	}
}
const taskId = randomUUID();
const decisions = new DecisionLog(project, taskId);
const manager = SessionManager.inMemory(project);
const unexpected = () => { throw new Error("Unexpected simulation or UI action."); };
const reviews: string[] = [];
let approve = false;
let preview = "";
const ui: AppUi = {
	reviewSpec: unexpected, chooseMesh: unexpected, showView: unexpected,
	async reviewGeometry(_title, summary) {
		reviews.push(summary);
		return approve ? { confirmed: true } : { confirmed: false, feedback: `请将压降上限改成 ${limitPa} Pa` };
	},
	async showGeometry(path) { preview = path; },
};
const engine = new Proxy({}, { get: () => unexpected }) as SimulationEngine;
const open = (id: string) => createThermalAgent({
	projectDir: project, agentDir, skillsDir: join(root, "skills"), runtimeVersion: "v2512",
	sessionManager: manager, engine, ui, topologyRuntime: { homeRoot: home, sourceRoot: root },
	workflow: { taskId: id, decisions: new DecisionLog(project, id), stageExtras: async () => ({}) },
});
let agent = await open(taskId);
async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
	const session = agent.session, runner = session.extensionRunner!;
	const tool = session.getToolDefinition(name);
	assert.ok(tool && session.getActiveToolNames().includes(name), name);
	assert.ok(Value.Check(tool.parameters, input), name);
	const id = randomUUID();
	const gate = await runner.emitToolCall({ type: "tool_call", toolCallId: id, toolName: name, input });
	assert.ok(!gate?.block, gate?.reason ?? name);
	return (await tool.execute(id, input, undefined, undefined, runner.createToolContext(id, undefined))).details as T;
}
try {
	const { cases } = await call<{ cases: TopologyCaseOption[] }>("list_topology_cases", {});
	const plate = cases.find(c => c.selection === selection);
	assert.ok(plate?.supported, JSON.stringify(cases));
	assert.equal(plate.synthetic, !savedCaseProject);
	const params = { selection: plate.selection, toolMm: 2, ribMm: 1, pressureDropLimitPa: 10 };
	assert.equal(Value.Check(agent.session.getToolDefinition("run_topology_study")!.parameters, { ...params, toolMm: 0 }), false);
	const rejected = await call<{ cancelled: boolean }>("run_topology_study", params);
	assert.equal(rejected.cancelled, true);
	assert.equal(existsSync(join(project, ".thermal", "topology-studies")), false);
	approve = true;
	const { study } = await call<{ study: TopologyStudy }>("run_topology_study", { ...params, pressureDropLimitPa: limitPa });
	assert.equal(reviews.length, 2);
	assert.ok(reviews[1].includes(limitPa + " Pa"));
	assert.equal(decisions.list().filter(d => d.kind === "user-confirmation").length, 1);
	const { runId } = study;
	console.log("Study started", project, runId);
	await agent.dispose();
	agent = await open(randomUUID());
	assert.deepEqual((await call<{ studies: unknown[] }>("topology_study_status", {})).studies, []);
	await assert.rejects(call("topology_study_status", { runId }));
	await agent.dispose();
	agent = await open(taskId);
	let result = study;
	const deadline = Date.now() + 31 * 60_000;
	let lastProgress = "";
	while (["queued", "running"].includes(result.status) && Date.now() < deadline) {
		await delay(1500);
		const { studies } = await call<{ studies: TopologyStudy[] }>("topology_study_status", { runId });
		[result] = studies;
		if (result.progress !== lastProgress) console.log(result.progress);
		lastProgress = result.progress;
	}
	assert.equal(result.status, "completed", JSON.stringify(result));
	assert.ok(result.candidate && result.baseline && result.selected);
	assert.ok(result.selected.pressureDropPa <= limitPa);
	assert.equal(result.verification3d, "unverified");
	const stepPath = join(project, result.candidate.relativePath);
	const step = readFileSync(stepPath);
	assert.match(step.subarray(0, 100).toString(), /ISO-10303-21;/);
	assert.equal(createHash("sha256").update(step).digest("hex"), result.candidate.sha256);
	const reportPath = join(project, result.outputRelativePath, "loop-report.json");
	const report = JSON.parse(readFileSync(reportPath, "utf8"));
	assert.equal(report.sameCandidate, true);
	assert.equal(report.stages.readback.id, result.candidate.geometryId);
	assert.equal(report.stages.domain.pins, savedCaseProject ? 61 : 35);
	await call("show_topology_candidate", { runId });
	assert.equal(preview, result.candidate.relativePath);
	console.log(JSON.stringify({ project, runId, baseline: result.baseline, selected: result.selected,
		stepPath, reportPath, sha256: result.candidate.sha256, bytes: step.byteLength }, null, 2));
} finally {
	await agent.dispose();
}
