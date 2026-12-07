import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentHost } from "../src/app/main/agent-host.ts";
import type { EngineerSetup } from "../src/app/main/engineer-setup/service.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { GeometryProgress } from "../src/engine/cad/worker.ts";
import type { SimulationEngine } from "../src/engine/types.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-step-activity-")));
const home = homeLayout(root);
ensureHome(home);
const events: AgentEvent[] = [];
const newHost = () => new AgentHost(home, resolveResources(false, "", resolve(".")), {
	agentEvent(event) { events.push(event); },
	reviewRequest() { assert.fail("STEP inspection requested an approval."); },
	meshRequest() { assert.fail("STEP inspection requested a mesh."); },
	view() {},
});
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { assert.fail("STEP inspection contacted an AI provider."); };
let host = newHost();
try {
	await host.open("default");
	const taskId = host.tasks().activeId;
	const scope = { project: "default", taskId };
	assert.deepEqual(host.workspaceActivity(), { ...scope, activity: undefined });
	const cadDir = join(home.projects, "default", "cad");
	mkdirSync(cadDir, { recursive: true });
	writeFileSync(join(cadDir, "fixture.step"), "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
	const service = (host as unknown as { workflow: { engineerSetup: EngineerSetup } }).workflow.engineerSetup;
	const boundary = service as unknown as { engine: Pick<SimulationEngine, "inspectGeometry"> };
	const native = boundary.engine;
	const started = deferred<(progress: GeometryProgress) => void>();
	const finish = deferred<never>();
	boundary.engine = { async inspectGeometry(_step, options) { started.resolve(options?.onProgress!); return finish.promise; } };
	const view = await host.simulationWorkflow(scope);
	const action = { kind: "engineer-bind-project", revision: view.draft.revision, file: "cad/fixture.step" } as const;
	const pending = host.simulationWorkflowAction(scope, action);
	assert.equal(host.workspaceActivity().activity?.kind, "stepInspection");
	const progress = await Promise.race([started.promise, pending.then(() => assert.fail("The CAD worker never started."))]);
	progress({ phase: "overlap-check", elapsedMs: 100, details: { testedPairs: 7, candidatePairs: 15 } });
	assert.deepEqual(host.workspaceActivity(), { ...scope, activity: { kind: "stepInspection", detail: "Checking overlaps · 7 of 15 candidate pairs" } });
	assert.equal(events.at(-1)?.kind, "workspaceActivity");
	await assert.rejects(host.simulationWorkflowAction(scope, action), /STEP inspection is in progress/);
	await assert.rejects(host.prompt("Keep this unsent draft."), /STEP inspection is in progress/);
	await assert.rejects(host.taskAction({ kind: "create" }), /STEP inspection is in progress/);
	const reason = "OpenCASCADE found invalid topology in body 2, face 6.";
	finish.reject(new Error(reason));
	const failed = await pending;
	assert.equal(failed.cadInspectionError, reason);
	assert.equal(failed.engineerSetup?.inspectionError, reason);
	assert.deepEqual(host.workspaceActivity(), { ...scope, activity: undefined });
	const notice = { kind: "workflowFailure" as const, ...scope };
	const failure = events.find(event => event.kind === "workflowFailure");
	assert.ok(failure?.kind === "workflowFailure");
	assert.deepEqual(failure, { ...notice, item: failure.item });
	assert.equal(failure.item.text, "STEP inspection failed. " + reason);
	assert.deepEqual(host.history(), [failure.item]);

	if (process.env.THERMAL_TEST_STEP) {
		copyFileSync(process.env.THERMAL_TEST_STEP, join(cadDir, "native-fixture.step"));
		boundary.engine = native;
		const firstNewEvent = events.length;
		const result = await host.simulationWorkflowAction(scope, { ...action, file: "cad/native-fixture.step", revision: failed.draft.revision });
		assert.equal(result.cadInspectionError, undefined);
		assert.ok(result.engineerSetup?.inspection?.bodies.length, "Native inspection returned no bodies.");
		assert.ok(events.slice(firstNewEvent).some(event => event.kind === "workspaceActivity" && event.snapshot.activity?.detail?.includes("Measuring CAD body")));
		assert.deepEqual(host.workspaceActivity(), { ...scope, activity: undefined });
		assert.deepEqual(host.history(), [failure.item]);
		console.log("ok native STEP success reaches scoped progress, returns an inspected body inventory and restores idle");
	}
	await host.dispose();
	host = newHost();
	await host.open("default");
	assert.deepEqual(host.history(), [failure.item], "CAD notice must survive a full host reopen without a first chat turn.");
	await host.taskAction({ kind: "create", title: "Unrelated task" });
	assert.deepEqual(host.history(), []);
	await host.taskAction({ kind: "switch", id: taskId });
	assert.deepEqual(host.history(), [failure.item]);
	console.log("ok STEP activity and native detail are scoped; duplicate CAD and prompts are blocked; original failure survives reopening without a provider");
} finally {
	await host.dispose();
	globalThis.fetch = originalFetch;
	rmSync(root, { recursive: true, force: true });
}
