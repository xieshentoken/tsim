/** Run the packaged Python and the registered Pi tools in a disposable project. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { createThermalAgent } from "../src/agent/session.ts";
import { findSpreaderRuntime, type VerifyComparison } from "../src/engine/spreader/run.ts";
import { SpreaderStore, type SpreaderRun } from "../src/engine/spreader/store.ts";
import { homeLayout } from "../src/platform/home.ts";
import type { AppUi, SimulationEngine } from "../src/engine/types.ts";

const root = resolve(import.meta.dirname, "..");
const project = mkdtempSync(join(tmpdir(), "thermalsim-spreader-pi-"));
const installed = homeLayout(process.env.THERMAL_HOME ?? join(root, ".thermal-home"));
const assets = join(root, "dist/app/spreader-runtime");
const runtime = findSpreaderRuntime(installed, join(assets, "spreader/py/spreader.py"));
assert.equal(runtime.problem, undefined);
assert.ok(runtime.calculix, "CalculiX is required for this acceptance test");
const approvals: string[] = [];
let approved = false;
const unexpected = () => { throw new Error("Unexpected CAD or simulation action in a spreader study."); };
const ui: AppUi = {
	reviewSpec: unexpected, chooseMesh: unexpected, showView: unexpected,
	async reviewGeometry(title, summary) {
		approvals.push(title + "\n" + summary);
		return approved ? { confirmed: true } : { confirmed: false, feedback: "Cancelled for acceptance test." };
	},
};
const engine = new Proxy({}, { get: () => unexpected }) as SimulationEngine;
const store = new SpreaderStore(project);
const agent = await createThermalAgent({
	projectDir: project, agentDir: join(project, "agent"), skillsDir: join(root, "skills"), runtimeVersion: "v2512",
	sessionManager: SessionManager.inMemory(project), engine, ui, spreader: { runtime, examplesDir: join(assets, "examples") },
});
async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
	const session = agent.session, runner = session.extensionRunner!;
	const tool = session.getToolDefinition(name);
	assert.ok(tool && session.getActiveToolNames().includes(name), name);
	assert.ok(Value.Check(tool.parameters, input), name);
	const id = randomUUID();
	const gate = await runner.emitToolCall({ type: "tool_call", toolName: name, toolCallId: id, input });
	assert.ok(!gate?.block, gate?.reason ?? name);
	return (await tool.execute(id, input, undefined, undefined, runner.createToolContext(id, undefined))).details as T;
}
try {
	const examples = await call<{ id: string; powerW: number }[]>("list_spreader_examples", {});
	assert.equal(examples.length, 4);
	assert.equal(examples.find(e => e.id === "gan-welded-insert")?.powerW, 265);
	const params = { example: "gan-welded-insert" };
	assert.equal((await call<{ cancelled: true }>("design_spreader_example", params)).cancelled, true);
	assert.match(approvals[0], /"fraction":0\.4/);
	assert.equal(store.list().length, 0);
	approved = true;
	const { run } = await call<{ run: SpreaderRun }>("design_spreader_example", params);
	assert.equal(run.status, "passed");
	assert.equal(run.cells, 63_000);
	assert.ok(Math.abs(run.maxC! - 96.87) < 0.25);
	assert.ok(Math.abs(run.uniformC! - 116.52) < 0.25);
	assert.match(store.figure(run.id, "temperature"), /^data:image\/png;base64,iVBOR/);
	assert.ok(store.artifact(run.id, "inserts.dxf"));
	const v = await call<VerifyComparison & { checkId: string }>("verify_graded_spreader", { runId: run.id, refine: 2 });
	assert.equal(v.cells, 504_000);
	assert.equal(v.verdict, "agrees");
	assert.equal(v.meshConverged, true);
	assert.equal(store.get(run.id).verification?.checkId, v.checkId);
	assert.equal(approvals.length, 3);
	console.log(JSON.stringify({ project, run: store.get(run.id), verification: v }));
} finally {
	await agent.dispose();
}
