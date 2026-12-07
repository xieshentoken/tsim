import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { SimulationExecutionStore } from "../src/app/main/simulation-workflow/execution-store.ts";
import type { createThermalAgent } from "../src/agent/session.ts";
import { caseLibraryTools } from "../src/agent/case-library-tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

type Result = { details: unknown; content: Array<{ type: string; text?: string }>; isError?: boolean };
type CasePage = { cases: Array<{ caseId: string; attemptId?: string; runId?: string; status: string }>; total: number; nextOffset?: number };
type FilePage = { caseId: string; files: Array<{ name: string; kind: string }>; total: number; nextOffset?: number };
type FileRead = { caseId: string; path: string; text: string; totalBytes: number; offset: number; nextOffset?: number };

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-case-library-")));
const home = homeLayout(join(scratch, "home"));
const project = join(home.projects, "default");
const attemptId = "11111111-1111-4111-8111-111111111111";
const failedId = `failed-mesh-00000001-${attemptId}`;
const historicalId = "historical-00000002";
const runId = `${historicalId}@1721836800000`;
const report = JSON.stringify({ region: "coldPlate", issues: ["Small cell determinant"], padding: "X".repeat(1600) });
const spec = JSON.parse(readFileSync(resolve(import.meta.dirname, "../tutorials/02-heated-plate/spec.json"), "utf8"));
let host: AgentHost | undefined;

try {
	ensureHome(home);
	for (const [id, title] of [[failedId, "Failed CheckMesh"], [historicalId, "Historical result"], ["prepared-00000003", "Prepared setup"]]) {
		const dir = join(project, "cases", id);
		mkdirSync(join(dir, ".thermal"), { recursive: true });
		mkdirSync(join(dir, "system"));
		writeFileSync(join(dir, ".thermal", "case.json"), JSON.stringify({ spec: { ...spec, title }, plan: { cells: 30, regions: [] }, notes: {} }));
		writeFileSync(join(dir, "system", "controlDict"), `application ${title};\n`);
	}
	const failed = join(project, "cases", failedId);
	writeFileSync(join(failed, ".thermal", "mesh.json"), JSON.stringify({ checkMeshPassed: false, problems: ["Small cell determinant"], cells: 30 }));
	writeFileSync(join(failed, "checkMesh_coldPlate.json"), report);
	writeFileSync(join(failed, "system", "fvSchemes"), "// fvSchemes\n");
	writeFileSync(join(failed, "system", "fvSolution"), "// fvSolution\n");
	writeFileSync(join(failed, "log.binary"), Buffer.from([0, 255, 10]));
	writeFileSync(join(failed, "log.unicode"), "AA测BB");
	const outside = join(scratch, "outside.txt");
	writeFileSync(outside, "These bytes belong outside the Case.\n");
	symlinkSync(outside, join(failed, "log.linked"));
	symlinkSync(join(project, "cases", historicalId, "system"), join(failed, "linked-system"));
	writeFileSync(join(project, "cases", historicalId, ".thermal", "run.json"), JSON.stringify({ runId, state: "converged", iterations: 42 }));
	mkdirSync(join(project, "cases", "unrelated"));
	symlinkSync(join(project, "cases", historicalId), join(project, "cases", "linked-case"));

	host = new AgentHost(home, resolveResources(false, "", resolve(import.meta.dirname, "..")), {
		agentEvent() {}, reviewRequest() { throw new Error("Unexpected setup review."); },
		meshRequest() { throw new Error("Unexpected mesh request."); }, view() { throw new Error("Unexpected solver/view operation."); },
	});
	await host.open("default");
	const { agent } = host as unknown as { agent: Awaited<ReturnType<typeof createThermalAgent>> };
	const taskId = JSON.parse(readFileSync(join(project, ".thermal", "tasks.json"), "utf8")).activeId;
	const store = new SimulationExecutionStore(project, taskId);
	store.write({
		version: 1, taskId, attemptId, caseName: failedId, stage: "failed",
		fingerprint: "a".repeat(64), specHash: "b".repeat(64),
		message: "Strict mesh check failed.", updatedAt: new Date().toISOString(),
		meshFailure: { phase: "mesh-check", message: "Small cell determinant", caseDirectory: `cases/${failedId}` },
	});
	const before = { draft: structuredClone(agent.state.draft), history: host.history(), execution: store.read() };
	const gates = () => ["generate_case", "mesh_case", "run_solver"].map(name => agent.state.gate(name, { action: "start" }));
	const beforeGates = gates();
	assert.equal(agent.state.caseDir, undefined);

	const { session } = agent;
	assert.equal(session.getActiveToolNames().includes("generate_report"), false);
	assert.equal(session.getActiveToolNames().includes("draft_report"), false);
	await assert.rejects(host.prompt("/reportsim ../outside"), /使用 \/reportsim/);
	await assert.rejects(host.prompt("/reportsim"), /Reports need the local simulation runtime/);
	await assert.rejects(host.prompt("/report --bad"), /Use \/report/);
	await assert.rejects(host.prompt("/report"), /Reports need the local simulation runtime/);
	const runner = session.extensionRunner;
	let callIndex = 0;
	async function invoke(name: string, input: Record<string, unknown>): Promise<Result> {
		const tool = session.getToolDefinition(name);
		assert.ok(tool && session.getActiveToolNames().includes(name), `${name} is registered in the desktop Pi session`);
		assert.equal(Value.Check(tool.parameters, input), true, `${name} accepts the test input`);
		const id = `case-library-${++callIndex}`;
		const gate = await runner.emitToolCall({ type: "tool_call", toolCallId: id, toolName: name, input });
		if (gate?.block) throw new Error(gate.reason);
		return tool.execute(id, input, undefined, undefined, runner.createToolContext(name, undefined));
	}
	async function read<T>(name: string, input: Record<string, unknown>): Promise<T> {
		const result = await invoke(name, input);
		assert.notEqual(result.isError, true);
		return result.details as T;
	}
	async function refused(name: string, input: Record<string, unknown>, reason: RegExp) {
		await assert.rejects(invoke(name, input), reason);
	}

	const first = await read<CasePage>("list_cases", { limit: 1 });
	assert.equal(first.total, 3);
	assert.equal(first.cases.length, 1);
	assert.equal(first.nextOffset, 1);
	const remaining = await read<CasePage>("list_cases", { offset: first.nextOffset, limit: 2 });
	const cases = [...first.cases, ...remaining.cases];
	assert.equal(remaining.nextOffset, undefined);
	assert.deepEqual(cases.map(row => row.caseId).sort(), [failedId, historicalId, "prepared-00000003"].sort());
	const failedRow = cases.find(row => row.caseId === failedId)!;
	assert.equal(failedRow.attemptId, attemptId);
	assert.equal(failedRow.runId, undefined);
	assert.equal(failedRow.status, "mesh_failed");
	assert.equal(cases.find(row => row.caseId === "prepared-00000003")?.status, "prepared");
	assert.equal(cases.find(row => row.caseId === historicalId)?.runId, runId);
	assert.equal(cases.find(row => row.caseId === historicalId)?.status, "converged");

	const page = await read<FilePage>("list_case_files", { attemptId, directory: "system", limit: 1 });
	assert.equal(page.caseId, failedId);
	assert.equal(page.total, 3);
	assert.equal(page.nextOffset, 1);
	const rest = await read<FilePage>("list_case_files", { caseId: failedId, directory: "system", offset: page.nextOffset, limit: 2 });
	assert.deepEqual([...page.files, ...rest.files].map(row => row.name.split("/").at(-1)).sort(), ["controlDict", "fvSchemes", "fvSolution"]);
	assert.equal(rest.nextOffset, undefined);
	const firstBytes = await read<FileRead>("read_case_file", { path: "checkMesh_coldPlate.json", maxBytes: 512 });
	assert.equal(firstBytes.caseId, failedId, "The saved failed workflow Case is selected without a legacy caseDir or run.json.");
	assert.equal(firstBytes.path, "checkMesh_coldPlate.json");
	assert.equal(firstBytes.offset, 0);
	assert.equal(firstBytes.totalBytes, Buffer.byteLength(report));
	assert.equal(firstBytes.nextOffset, 512);
	const lastBytes = await read<FileRead>("read_case_file", { caseId: failedId, path: firstBytes.path, offset: firstBytes.nextOffset, maxBytes: 4096 });
	assert.equal(lastBytes.offset, 512);
	assert.equal(lastBytes.nextOffset, undefined);
	assert.equal(firstBytes.text + lastBytes.text, report);
	const unicodeStart = await read<FileRead>("read_case_file", { path: "log.unicode", maxBytes: 4 });
	assert.equal(unicodeStart.text, "AA");
	assert.equal(unicodeStart.nextOffset, 2, "A page must not split a UTF-8 character.");
	const unicodeEnd = await read<FileRead>("read_case_file", { path: "log.unicode", offset: unicodeStart.nextOffset });
	assert.equal(unicodeEnd.text, "测BB");
	const historical = await read<FileRead>("read_case_file", { runId, path: "system/controlDict" });
	assert.equal(historical.caseId, historicalId);
	assert.match(historical.text, /Historical result/);
	const explain = await invoke("explain_case_file", { attemptId, path: "checkMesh_coldPlate.json" });
	assert.match(explain.content.map(block => block.text).join("\n"), /Small cell determinant/);

	await refused("read_case_file", { caseId: failedId, runId, path: "system/controlDict" }, /Use one Case ID/);
	await refused("read_case_file", { runId: `${historicalId}@1`, path: "system/controlDict" }, /No matching Case/);
	await refused("read_case_file", { caseId: "linked-case", path: "system/controlDict" }, /No matching Case/);
	await refused("read_case_file", { caseId: failedId, path: "../historical-00000002/system/controlDict" }, /relative path/);
	await refused("read_case_file", { caseId: failedId, path: outside }, /relative path/);
	await refused("read_case_file", { caseId: failedId, path: "log.linked" }, /unlinked Case file/);
	await refused("read_case_file", { caseId: failedId, path: "linked-system/controlDict" }, /regular directory/);
	await refused("list_case_files", { caseId: failedId, directory: "linked-system" }, /regular directory/);
	await refused("read_case_file", { caseId: failedId, path: "log.binary" }, /Only UTF-8 text/);
	assert.equal(agent.state.caseDir, undefined);
	assert.deepEqual(agent.state.draft, before.draft);
	assert.deepEqual(host.history(), before.history);
	assert.deepEqual(store.read(), before.execution);
	assert.deepEqual(gates(), beforeGates);
	const priorState = new ProjectState(project, "v2512");
	priorState.caseDir = join(project, "cases", historicalId);
	const residentReader = caseLibraryTools(priorState, async () => null).find(tool => tool.name === "read_case_file")!;
	const readerContext = runner.createToolContext("read_case_file", undefined);
	await assert.rejects(async () => residentReader.execute("resident-case-default", { path: "system/controlDict" },
		undefined, undefined, readerContext), /Retrieve the full verified result/);
	const previous = await residentReader.execute("resident-case-explicit", { runId, path: "system/controlDict" }, undefined, undefined, readerContext);
	assert.equal((previous.details as FileRead).caseId, historicalId);
	console.log("ok project Case discovery and bounded file reading in the real desktop Pi session, including failed Cases without runs");
} finally {
	await host?.dispose();
	rmSync(scratch, { recursive: true, force: true });
}
