/** Exercise the active Pi registration and CAD skill version without a provider or native work. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CAD_PREPARATION_TOOL, cadPreparationInterface } from "../src/agent/cad-tool-interface.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";

const root = mkdtempSync(join(tmpdir(), "thermal-cad-interface-"));
const skillsDir = join(root, "skills");
const skill = join(skillsDir, "cad-preparation", "SKILL.md");
const good = readFileSync(resolve(import.meta.dirname, "../skills/cad-preparation/SKILL.md"), "utf8");
const mustNotRun = () => { throw new Error("Interface checks must not start a native or remote action."); };
let agent: Awaited<ReturnType<typeof createThermalAgent>> | undefined;
try {
	mkdirSync(join(skillsDir, "cad-preparation"), { recursive: true });
	writeFileSync(skill, good);
	const open = () => createThermalAgent({
		projectDir: root, agentDir: join(root, "agent"), skillsDir, runtimeVersion: "v2512",
		sessionManager: SessionManager.inMemory(root),
		engine: new LocalEngine({ projectDir: root, runtime: { description: "Unused", run: mustNotRun, start: mustNotRun } }),
		ui: { reviewSpec: mustNotRun, chooseMesh: mustNotRun, showView: mustNotRun },
	});
	agent = await open();
	const check = async (name: string, input: Record<string, unknown>) => {
		const session = agent!.session;
		const runner = session.extensionRunner!;
		const definition = session.getToolDefinition(name)!;
		assert.ok(session.getActiveToolNames().includes(name));
		const gate = await runner.emitToolCall({ type: "tool_call", toolCallId: name, toolName: name, input });
		assert.equal(gate?.block, undefined, gate?.reason ?? "Expected an enabled tool.");
		return definition.execute(name, input, undefined, undefined, runner.createToolContext(name, undefined));
	};
	const contract = agent.cadInterface;
	assert.deepEqual(agent.cadSkill, { status: "consistent", version: 2 });
	assert.deepEqual(contract, cadPreparationInterface(agent.session.getToolDefinition(CAD_PREPARATION_TOOL)!.parameters));
	assert.ok(contract.actions.includes("diagnose_pcurve_fit"));
	assert.deepEqual(contract.pcurveFit, { targetModes: ["default", "auto", "explicit"], proposalReceipt: true });
	const status = (await check(CAD_PREPARATION_TOOL, { action: "repair_status" })).details as Record<string, unknown>;
	assert.equal(status.status, "no_review");
	assert.deepEqual(status.toolInterface, contract);
	await check("read_skill", { name: "cad-preparation" });

	writeFileSync(skill, good.replace("prepare_conformal_mesh interface: 2", "prepare_conformal_mesh interface: 3"));
	await assert.rejects(check("read_skill", { name: "cad-preparation" }), /matching registered CAD interface 2/);
	await agent.dispose();
	agent = await open();
	assert.equal(agent.cadSkill.status, "mismatch");
	assert.deepEqual((await check(CAD_PREPARATION_TOOL, { action: "repair_status" })).details, status);

	writeFileSync(skill, good + '\n`prepare_conformal_mesh(action="not_registered")`\n');
	await assert.rejects(check("read_skill", { name: "cad-preparation" }), /unregistered CAD action: not_registered/);
	assert.throws(() => cadPreparationInterface(Type.Object({ action: Type.Enum(["repair_status"]) })), /missing the numerical fit action/);
	console.log("PASS active CAD interface v2, repair_status, and skill drift checks at startup and on read.");
} finally {
	await agent?.dispose();
	rmSync(root, { recursive: true, force: true });
}
