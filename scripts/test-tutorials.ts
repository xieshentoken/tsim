/**
 * End-to-end: every tutorial through the real engine and OpenFOAM, then the
 * verification checks. Fails on any failed check. Needs an OpenFOAM install
 * (see scripts/dev/install-openfoam-ubuntu.sh); skips with a message otherwise.
 *
 * Usage: node scripts/test-tutorials.ts [projectDir] [tutorialName...]
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { home } from "./lib/dev-home.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { loadTutorials } from "../src/app/main/resources.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-tutorials"));
const runtime = findRuntime(home);
if (!runtime) {
	console.log("SKIP: no OpenFOAM installation found");
	process.exit(0);
}
console.log(`${runtime.description}\nproject: ${projectDir}\n`);

const openfoam = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0 });
// Tutorial 3 (warpage and stress) runs on CalculiX; the router picks the solver per spec.
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: findCalculix(home), timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const tutorialsDir = join(import.meta.dirname, "..", "tutorials");
let failures = 0;

for (const { id: name, reference } of loadTutorials(tutorialsDir)) {
	if (reference) continue;
	if (only.length > 0 && !only.includes(name)) continue;
	const spec = JSON.parse(readFileSync(join(tutorialsDir, name, "spec.json"), "utf8"));
	const started = Date.now();
	console.log(`== ${name}: ${spec.title}`);

	const errors = validateSpec(spec).filter((i) => i.level === "error");
	if (errors.length > 0) throw new Error(`${name}: invalid spec: ${JSON.stringify(errors)}`);

	const estimate = await engine.estimateResources(spec);
	console.log(`   estimate: ${estimate.cells} cells, ${estimate.memoryGB} GB, ${estimate.runtimeMinutes.join("–")} min`);
	const { caseDir } = await engine.generateCase(spec);
	const mesh = await engine.mesh(caseDir);
	console.log(`   mesh: ${mesh.cells} cells, checkMesh ${mesh.checkMeshPassed ? "OK" : `FAILED ${mesh.problems.join("; ")}`}`);
	const runId = await engine.startRun(caseDir);
	const status = await engine.waitForRun(runId);
	console.log(`   run: ${status.state} after ${status.iteration} iterations (${((Date.now() - started) / 1000).toFixed(0)} s)`);

	const checks = await engine.verify(runId);
	for (const c of checks) {
		if (c.status === "fail") failures++;
		console.log(`   ${{ pass: "PASS", warning: "NOTE", fail: "FAIL", notApplicable: "N/A " }[c.status]} ${c.name}: ${c.detail}`);
	}
	// Every tutorial has a hand estimate, and the run must agree with it.
	const hand = checks.find((c) => c.name === "Hand estimate (1D network)");
	if (hand?.status !== "pass") {
		failures++;
		console.log(`   FAIL hand estimate: ${hand ? "the run disagrees with it" : "no comparison with the hand estimate"}`);
	}
	for (const m of await engine.metrics(runId, spec.outputs.metrics)) console.log(`        ${m.metric} = ${m.value} ${m.unit}${m.where ? `  (${m.where})` : ""}`);
	console.log();
}

if (only.length === 0 || only.includes("stop")) {
	// The app's Stop button: the solver must write and exit within a few iterations.
	const spec = JSON.parse(readFileSync(join(tutorialsDir, "02-heated-plate", "spec.json"), "utf8"));
	const { caseDir } = await engine.generateCase(spec);
	await engine.mesh(caseDir);
	const runId = await engine.startRun(caseDir);
	await new Promise((r) => setTimeout(r, 4000));
	await engine.stopRun(runId);
	const status = await engine.waitForRun(runId);
	const ok = status.state === "stopped" && status.iteration < 1000;
	if (!ok) failures++;
	console.log(`== stop\n   ${ok ? "PASS" : "FAIL"} Stop request: ${status.state} at iteration ${status.iteration}\n`);
}

console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
