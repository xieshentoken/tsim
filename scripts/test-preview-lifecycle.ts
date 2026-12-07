/** Real AgentHost view arbitration with controlled, provider-free engine boundaries. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import type { Engines } from "../src/engine/engines.ts";
import type { SurfaceBundle } from "../src/engine/surfaces.ts";
import type { WorkerRunOptions } from "../src/engine/cad/worker.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import type { ViewPayload, AgentEvent } from "../src/app/shared/api.ts";
import type { ProjectState } from "../src/agent/project-state.ts";

const notebooks = registerHooks({ load(url, context, nextLoad) {
	if (url.endsWith(".ipynb")) return { format: "module", source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};`, shortCircuit: true };
	return nextLoad(url, context);
} });
const { AgentHost } = await import("../src/app/main/agent-host.ts");
notebooks.deregister();

function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
const bundle = (preview?: "geometry" | "mesh"): SurfaceBundle => ({ time: "1", twoD: false, patches: [], rangeC: [0, 1], preview });
const home = homeLayout(mkdtempSync(join(tmpdir(), "thermal-preview-lifecycle-"))); ensureHome(home);
const views: ViewPayload[] = [];
const progressEvents: AgentEvent[] = [];
const host = new AgentHost(home, resolveResources(false, "", resolve(".")), { agentEvent(event) { if (event.kind === "previewProgress") progressEvents.push(event); }, reviewRequest() { throw new Error("Preview must not request simulation approval."); }, meshRequest() { throw new Error("Preview must not request a mesh."); }, view(value) { views.push(value); } });
const originalFetch = globalThis.fetch;
let networkCalls = 0, solverCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("Network prohibited in lifecycle test."); };
try {
	await host.open("default");
	const projectDir = join(home.projects, "default");
	// Header-only fixtures exercise import validation/copying, not CAD parsing.
	const imports = join(home.tmp, "imports"); mkdirSync(imports, { recursive: true });
	const good = join(imports, "valid.step"), bad = join(imports, "invalid.step");
	writeFileSync(good, "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
	writeFileSync(bad, "This is not a STEP model.\n");
	const importNotes = (host as unknown as { appNotes: string[] }).appNotes;
	const initialNotes = importNotes.length;
	const firstBatch = host.importModels([good, bad]);
	assert.deepEqual(firstBatch.paths, ["cad/valid.step"]); assert.match(firstBatch.message, /Could not import 1 file/);
	assert.equal(importNotes.length, initialNotes + 1);
	const saved = readFileSync(join(projectDir, firstBatch.paths[0]), "utf8");
	const secondBatch = host.importModels([bad, good, good]);
	assert.deepEqual(secondBatch.paths, ["cad/valid.step"]); assert.match(secondBatch.message, /already in the project/);
	assert.match(secondBatch.message, /Could not import 1 file/); assert.equal(importNotes.length, initialNotes + 2);
	assert.equal(readFileSync(join(projectDir, "cad/valid.step"), "utf8"), saved);
	assert.throws(() => host.importModels([bad, join(imports, "missing.step")]), /No STEP models were imported/);
	assert.equal(importNotes.length, initialNotes + 2); assert.throws(() => host.importModels([]), /at least one STEP/);
	assert.equal(importNotes.length, initialNotes + 2);
	console.log("ok partial batches retain successful copies and unique paths, report failures, and never record false or duplicate success notes");
	const caseDir = join(projectDir, "cases/saved"); mkdirSync(join(caseDir, ".thermal"), { recursive: true });
	const spec = JSON.parse(readFileSync("examples/cold-plate.spec.json", "utf8"));
	writeFileSync(join(caseDir, ".thermal/case.json"), JSON.stringify({ spec, plan: { cells: 1, regions: [] } }));
	writeFileSync(join(caseDir, ".thermal/run.json"), JSON.stringify({ runId: "saved@1", state: "stopped", iterations: 1 }));
	const active = host as unknown as { engine: Engines; runtime: RuntimeAdapter; agent: { state: ProjectState } };
	const draftBefore = JSON.stringify(active.agent.state.draft);
	const requests = new Map<string, ReturnType<typeof deferred<SurfaceBundle>> & { options: WorkerRunOptions }>();
	let waitStatus: ReturnType<typeof deferred<unknown>> | undefined;
	active.engine = {
		previewGeometry(file: string, options: WorkerRunOptions) {
			const request = { ...deferred<SurfaceBundle>(), options }; requests.set(file, request);
			if (file.includes("cancel")) options.signal?.addEventListener("abort", () => request.reject(new Error("Worker cancelled.")), { once: true });
			return request.promise;
		},
		async previewMesh() { return bundle("mesh"); }, caseDirOf: () => caseDir,
		stressRunOf: () => "saved@1", calculix: { surfaces: () => bundle() },
		runStatus: async () => waitStatus ? waitStatus.promise : { runId: "saved@1", state: "stopped", iteration: 1, logTail: [] },
		verify: async () => [], metrics: async () => [], isCalculixRun: () => false, isCoupledRun: () => false,
	} as unknown as Engines;
	active.runtime = { description: "forbidden test runtime", async run() { solverCalls++; throw new Error("No runtime command permitted."); }, start() { solverCalls++; throw new Error("No solver permitted."); } };

	const slowA = host.previewModel("cad/slow-a.step");
	const fastB = host.previewModel("cad/fast-b.step");
	assert.equal(requests.get("cad/slow-a.step")!.options.signal!.aborted, true);
	assert.equal(requests.get("cad/fast-b.step")!.options.timeoutMs, 120_000);
	assert.equal(requests.get("cad/fast-b.step")!.options.prepareTimeoutMs, 600_000);
	requests.get("cad/slow-a.step")!.options.onProgress?.({ phase: "step-read", elapsedMs: 10, details: {} });
	assert.equal(progressEvents.length, 0, "Superseded preview progress must not reach the renderer.");
	requests.get("cad/fast-b.step")!.options.onProgress?.({ phase: "step-read", elapsedMs: 20, details: {} });
	assert.deepEqual(progressEvents.at(-1), { kind: "previewProgress", path: "cad/fast-b.step", text: "Reading STEP model (up to 10 min)" });
	requests.get("cad/fast-b.step")!.options.onProgress?.({ phase: "preview-tessellation", elapsedMs: 30, details: {} });
	assert.deepEqual(progressEvents.at(-1), { kind: "previewProgress", path: "cad/fast-b.step", text: "Drawing model (up to 2 min)" });
	requests.get("cad/fast-b.step")!.resolve(bundle("geometry")); await fastB;
	requests.get("cad/slow-a.step")!.resolve(bundle("geometry")); await slowA;
	assert.deepEqual(views.map(v => v.request.runId), ["cad/fast-b.step"]);
	console.log("ok newer model preview cancels and supersedes an older worker even when that worker returns late");

	const cancelled = host.previewModel("cad/cancel.step");
	await assert.rejects(host.taskAction({ kind: "create" }), /Wait/);
	await host.cancelModelPreview(); await cancelled;
	assert.equal(views.length, 1);
	await host.taskAction({ kind: "create", title: "After preview cancellation" });
	assert.equal(views.length, 1);
	console.log("ok dedicated preview cancellation settles the worker, preserves the current view and releases task switching");

	const slowC = host.previewModel("cad/slow-c.step");
	await host.openRun("saved@1");
	requests.get("cad/slow-c.step")!.resolve(bundle("geometry")); await slowC;
	assert.deepEqual(views.map(v => v.request.runId), ["cad/fast-b.step", "saved@1"]);
	console.log("ok opening a saved run supersedes a pending STEP preview without a late replacement");

	waitStatus = deferred<unknown>();
	const slowRun = host.openRun("saved@1");
	const fastD = host.previewModel("cad/fast-d.step");
	requests.get("cad/fast-d.step")!.resolve(bundle("geometry")); await fastD;
	waitStatus.resolve({ runId: "saved@1", state: "stopped", iteration: 1, logTail: [] }); await slowRun; waitStatus = undefined;
	assert.equal(views.at(-1)!.request.runId, "cad/fast-d.step");
	console.log("ok an older result lookup cannot reclaim the view after a newer model selection");

	const failure = host.previewModel("cad/broken.step"); requests.get("cad/broken.step")!.reject(new Error("Invalid STEP topology"));
	await assert.rejects(failure, /topology/);
	assert.equal(views.at(-1)!.request.runId, "cad/fast-d.step");
	await host.previewMesh("saved@1"); assert.equal(views.at(-1)!.bundle.preview, "mesh");
	const fallback = host.previewModel("cad/coarse-fallback.step", "fallback");
	const coarseRequest = requests.get("cad/coarse-fallback.step")!;
	assert.equal(coarseRequest.options.previewDetail, "coarse");
	assert.equal(coarseRequest.options.timeoutMs, 240_000);
	coarseRequest.options.onProgress?.({ phase: "preview-tessellation", elapsedMs: 10, details: {} });
	assert.match((progressEvents.at(-1) as Extract<AgentEvent, { kind: "previewProgress" }>).text, /display-only coarse CAD.*4 min/);
	coarseRequest.resolve(bundle("geometry")); await fallback;
	assert.equal(views.at(-1)!.backgroundModel, true);
	assert.equal(views.at(-1)!.selectedViewport, false);
	assert.equal(requests.get("cad/fast-b.step")!.options.previewDetail, undefined);
	assert.equal(JSON.stringify(active.agent.state.draft), draftBefore);
	assert.match(active.agent.state.gate("generate_case", {})!, /confirm/);
	assert.equal(networkCalls, 0); assert.equal(solverCalls, 0);
	console.log("ok invalid STEP preview preserves the previous view and draft; mesh preview and execution approval remain independent");
} finally {
	await host.dispose();
	globalThis.fetch = originalFetch;
}
