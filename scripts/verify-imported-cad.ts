/** Opt-in, isolated acceptance of a supplied STEP through real tools. Never solves. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { GeometryWorker, type GeometryProgress } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { AppUi, GeometryReport } from "../src/engine/types.ts";
import type { ProjectGeometryEvidence } from "../src/engine/cad/project-diagnostics.ts";

const option = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
if (!option("--source") || !option("--out")) throw new Error("Supply --source /absolute/model.stp --out /absolute/isolated-evidence. This script copies the model and never opens a production session.");
const source = resolve(option("--source")!);
const out = resolve(option("--out")!);
const phase = option("--phase") ?? "all";
assert.ok(["all", "prepare", "preview", "probe", "inspect"].includes(phase));
mkdirSync(out, { recursive: true, mode: 0o700 });
const projectDir = join(out, "project"); mkdirSync(join(projectDir, "cad"), { recursive: true });
const file = join(projectDir, "cad/model.stp");
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const before = digest(source);
if (!existsSync(file)) copyFileSync(source, file, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
assert.equal(digest(file), before, "An existing acceptance copy belongs to another source; use a new evidence directory.");
const root = resolve(import.meta.dirname, "..");
const envScript = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
let lastPrinted = 0, networkCalls = 0, solverCalls = 0;
const checkpoints: Array<Record<string, unknown>> = [];
const save = (name: string, data: unknown) => writeFileSync(join(out, name + ".json"), JSON.stringify(data, null, 2));
const progress = (event: GeometryProgress) => {
	appendFileSync(join(out, "progress.jsonl"), JSON.stringify({ observedAt: new Date().toISOString(), ...event }) + "\n");
	if (Date.now() - lastPrinted > 15_000) { console.log(JSON.stringify(event)); lastPrinted = Date.now(); }
};
const worker = new GeometryWorker(envScript);
const inspect = worker.inspect.bind(worker), probe = worker.probe.bind(worker);
worker.inspect = (file, dir, opts) => inspect(file, dir, { ...opts, onProgress: progress });
worker.probe = (job, dir, opts) => probe(job, dir, { ...opts, onProgress: progress });
const runtime: RuntimeAdapter = { description: "No runtime execution authorized", async run() { solverCalls++; throw new Error("No solver or mesher authorized."); }, start() { solverCalls++; throw new Error("No solver authorized."); } };
const engine = new LocalEngine({ projectDir, geometry: worker, runtime, calibrate: false, localModelBytes: async () => 0 });
const state = new ProjectState(projectDir, "v2512");
state.applyChanges([{ path: "/geometry", value: { kind: "cad", file: "cad/model.stp", format: "step" }, source: "user", rationale: "Isolated diagnostic copy of the explicitly selected model." }]);
const draftBefore = state.hash();
const ui: AppUi = { async reviewSpec() { throw new Error("No simulation review authorized."); }, async chooseMesh() { throw new Error("No mesh authorized."); }, async showView() {} };
const tools = new Map(createThermalTools({ engine, state, ui }).map(t => [t.name, t]));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { networkCalls++; throw new Error("No provider or network authorized."); };
async function call(name: string, args: Record<string, unknown>) {
	const gate = state.gate(name, args); assert.equal(gate, undefined, gate ?? "The diagnostic tool must be allowed.");
	const tool = tools.get(name); assert.ok(tool); assert.ok(Value.Check(tool.parameters, args));
	return tool.execute(`isolated-${name}`, args as never, undefined, undefined, undefined as never);
}
try {
	assert.ok(state.gate("run_solver", { action: "start" }));
	const work = join(projectDir, ".thermal/geometry");
	if (["all", "prepare"].includes(phase)) {
		const cold = await worker.prepare(file, work, { onProgress: progress }); save("prepare-first", cold);
		const warm = await worker.prepare(file, work, { onProgress: progress }); save("prepare-warm", warm); assert.equal(warm.cacheHit, true);
		checkpoints.push({ phase: "prepare", cold, warm }); save("checkpoint", checkpoints);
	}
	if (["all", "preview"].includes(phase)) {
		const result = await worker.preview(file, work, { timeoutMs: 120_000, onProgress: progress });
		save("preview-summary", { bodies: result.bodies, triangles: result.patches.reduce((n, p) => n + p.triangles.length / 3, 0), previewWarnings: result.previewWarnings, faceCoverage: result.faceCoverage, preparation: result.preparation });
		assert.ok(result.bodies && result.bodies > 0); assert.equal(result.patches.length, result.bodies);
		checkpoints.push({ phase: "preview", bodies: result.bodies }); save("checkpoint", checkpoints);
	}
	if (["all", "probe"].includes(phase)) {
		const result = (await call("probe_geometry", { file: "cad/model.stp", bodyIndices: [0, 2], sections: [{ axis: "z", positionMm: 18.6784703558 }] })).details as ProjectGeometryEvidence;
		save("probe", result); assert.equal(result.source.sha256, before); assert.equal(result.bodies.length, 2); assert.equal(result.sections.length, 2);
		assert.equal(result.preparation?.cacheHit, true);
		checkpoints.push({ phase: "probe", bodies: result.totals.bodies, sections: result.sections.length, measurementMs: result.durationMs, preparation: result.preparation }); save("checkpoint", checkpoints);
	}
	if (["all", "inspect"].includes(phase)) {
		const result = (await call("inspect_geometry", { file: "cad/model.stp" })).details as GeometryReport;
		save("inspect", result); assert.ok(result.bodies.length > 0);
		const cachedAt = Date.now(), raw = await worker.inspect(file, work);
		const cachedMs = Date.now() - cachedAt;
		assert.equal(raw.bodies.length, result.bodyCount);
		let preparationBlocked = false;
		if (result.geometryIssues?.length) {
			assert.equal(result.overlapCheck?.complete, false);
			assert.equal(raw.geometryIssues?.length, result.geometryIssues.length);
			assert.equal(raw.bodies.filter(body => body.volumeMm3 <= 0).length, result.geometryIssues.length);
			const spec = JSON.parse(readFileSync(join(root, "examples/cold-plate.spec.json"), "utf8")) as SimulationSpec;
			spec.title = "Isolated CAD validity guard";
			spec.geometry = { kind: "cad", file: "cad/model.stp", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "part", cadName: "*", role: "solid", material: "copper" }] };
			await assert.rejects(engine.estimateResources(spec, { diagnosticOnly: true }), /Non-positive signed CAD volume/);
			await assert.rejects(engine.generateCase(spec), /Non-positive signed CAD volume/);
			assert.equal(existsSync(join(projectDir, "cases")), false, "Unresolved geometry must be rejected before creating cases.");
			preparationBlocked = true;
		}
		checkpoints.push({ phase: "inspect", bodies: result.bodyCount, representatives: result.bodies.length, geometryIssues: result.geometryIssues?.length ?? 0, overlapCheck: result.overlapCheck, overlaps: result.overlaps.length, cachedMs, preparationBlocked }); save("checkpoint", checkpoints);
	}
	assert.equal(state.hash(), draftBefore); assert.equal(solverCalls, 0); assert.equal(networkCalls, 0);
	save(`acceptance-${phase}`, { completed: true, phase, sourceSha256: before, sourceUnchanged: digest(source) === before, copyUnchanged: digest(file) === before, checkpoints, solverCalls, networkCalls, modelCalls: 0, draftUnchanged: true });
	console.log("Acceptance passed: " + phase);
} catch (error) {
	save(`acceptance-${phase}`, { completed: false, phase, sourceSha256: before, sourceUnchanged: digest(source) === before, checkpoints, solverCalls, networkCalls, modelCalls: 0, error: error instanceof Error ? error.message : String(error) });
	throw error;
} finally { globalThis.fetch = originalFetch; assert.equal(digest(source), before); assert.equal(digest(file), before); }
