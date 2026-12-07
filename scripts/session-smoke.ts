/**
 * Builds a real Pi session with stub engine/UI (no model calls) and checks
 * that the app tools are active and built-in file/shell tools remain disabled.
 * Run: node scripts/session-smoke.ts <scratchDir>
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { createThermalAgent } from "../src/agent/session.ts";
import type { AppUi, SimulationEngine } from "../src/engine/types.ts";

const scratch = process.argv[2];
if (!scratch) throw new Error("usage: node scripts/session-smoke.ts <scratchDir>");

const notUsed = () => { throw new Error("not used in this smoke test"); };
const engine = new Proxy({}, { get: () => notUsed }) as SimulationEngine;
const ui: AppUi = { reviewSpec: notUsed, showView: notUsed, chooseMesh: notUsed };

const agent = await createThermalAgent({
	projectDir: join(scratch, "project"),
	agentDir: join(scratch, "appdata", "agent"),
	skillsDir: join(scratch, "skills"),
	runtimeVersion: "v2512",
	engine,
	ui,
});
const { session, modelFallbackMessage } = agent;
try {
	const active = session.getActiveToolNames().sort();
	console.log("active tools:", active.join(", "));
	if (modelFallbackMessage) console.log("model note:", modelFallbackMessage);
	for (const builtin of ["bash", "edit", "write", "read"]) assert.ok(!active.includes(builtin), `${builtin} should be off`);
	assert.ok(active.includes("read_skill"), "application-local skills have a bounded reader");
	for (const t of ["quick_estimate", "save_material", "compare_materials", "optimize"]) assert.ok(active.includes(t), t);
	assert.ok(session.systemPrompt.startsWith("You are the simulation assistant"));
	console.log("ok  session has app tools, a bounded skill reader and the app's system prompt");
} finally {
	await agent.dispose();
}
