/** Standalone entry point, bundled into each remote export. No GUI or Pi imports. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { validateSpec } from "../../spec/validate.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { GeometryWorker } from "../cad/worker.ts";
import { LocalEngine } from "../local-engine.ts";
import { openfoamPathProblem } from "../../platform/home.ts";
import { solverFor } from "../solver.ts";
import { checkOpenFoam, configureCores, contained, inputSignature, readState, remoteEnvironment, remoteRuntime, type RemoteState } from "./remote-runtime.ts";

function args() {
	const [action, ...options] = process.argv.slice(2);
	if (!["mesh", "run", "check-inputs"].includes(action)) throw new Error("Use bash Allmesh [--cores N] [--rebuild], or bash Allrun [--cores N] [--rerun].");
	let cores = 1, rebuild = false, rerun = false;
	for (let i = 0; i < options.length; i++) {
		if (options[i] === "--cores") { cores = Number(options[++i]); if (!Number.isSafeInteger(cores) || cores < 1 || cores > 4096) throw new Error("--cores requires an integer between 1 and 4096."); }
		else if (options[i] === "--rebuild" && action === "mesh") rebuild = true;
		else if (options[i] === "--rerun" && action === "run") rerun = true;
		else throw new Error("Unknown or misplaced option: " + options[i]);
	}
	return { action, cores, rebuild, rerun };
}

async function main() {
	const [major, minor] = process.versions.node.split(".").map(Number);
	if (major < 22 || (major === 22 && minor < 19)) throw new Error("Node.js 22.19 or newer is required.");
	const root = realpathSync(dirname(fileURLToPath(import.meta.url)));
	const problem = openfoamPathProblem(root); if (problem) throw new Error(problem);
	const options = args();
	const spec = JSON.parse(readFileSync(contained(root, "spec.json"), "utf8")) as SimulationSpec;
	const issues = validateSpec(spec).filter(i => i.level === "error");
	if (issues.length) throw new Error("Invalid exported specification: " + issues.map(i => `${i.path}: ${i.message}`).join("; "));
	if (spec.runtime.version !== "v2512") throw new Error("This remote runner supports ESI/OpenCFD OpenFOAM v2512 specifications only.");
	const solver = solverFor(spec);
	if (solver === "calculix") throw new Error("This is a CalculiX-only specification; no OpenFOAM case can be generated.");
	if (solver === "coupled") console.warn("OpenFOAM thermal stage only: no CalculiX mapping, warpage or stress is run by this package.");
	spec.execution = { cores: options.cores };
	const signature = await inputSignature(root, spec);
	if (options.action === "check-inputs") { console.log(JSON.stringify({ valid: true, signature, solverStage: "OpenFOAM thermal", cores: options.cores })); return; }

	const lock = contained(root, ".remote-operation.lock");
	try { mkdirSync(lock); } catch { throw new Error("Another package operation may be active. Keep the lock while it runs; remove it manually only after verifying that no worker or solver remains."); }
	writeFileSync(join(lock, "pid"), String(process.pid));
	const abort = new AbortController();
	const env = remoteEnvironment(root), runtime = remoteRuntime(env);
	let engine: LocalEngine | undefined, activeRun: string | undefined;
	const stop = () => { abort.abort(); if (activeRun && engine) void engine.stopRun(activeRun).catch(error => console.error(String(error))); };
	process.on("SIGINT", stop); process.on("SIGTERM", stop);
	try {
		await checkOpenFoam(root, runtime, options.cores, abort.signal);
		const worker = spec.geometry.kind === "cad" ? new GeometryWorker(env.THERMAL_GMSH_ENV || "/dev/null", { script: contained(root, "worker/worker.py"), env }) : undefined;
		engine = new LocalEngine({ projectDir: root, runtime, geometry: worker, calibrate: false, localModelBytes: async () => 0 });
		let state = readState(root);
		const makeMesh = async (): Promise<RemoteState> => {
			const slug = spec.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "") || "case";
			const hash = createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 8);
			const target = contained(root, "cases/" + slug + "-" + hash);
			if (existsSync(target) && !options.rebuild) throw new Error("The generated case already exists. Keep its outputs or explicitly use Allmesh --rebuild.");
			console.log("Generating case and CAD mesh on this computer…");
			const generated = await engine!.generateCase(spec, { signal: abort.signal });
			const report = await engine!.mesh(generated.caseDir, abort.signal);
			if (!report.checkMeshPassed) throw new Error("Mesh verification failed: " + report.problems.join("; "));
			abort.signal.throwIfAborted();
			if (await inputSignature(root, spec) !== signature) throw new Error("Inputs changed while meshing. Do not solve this case; inspect the files and regenerate explicitly.");
			configureCores(generated.caseDir, options.cores);
			const ready: RemoteState = { version: 1, signature, caseDir: relative(root, generated.caseDir).split("\\").join("/"), cores: options.cores };
			writeFileSync(contained(root, ".remote-state.json"), JSON.stringify(ready, null, 2) + "\n");
			console.log("Mesh checked: " + ready.caseDir);
			return ready;
		};
		if (options.action === "mesh") { await makeMesh(); return; }
		if (!state) state = await makeMesh();
		if (state.signature !== signature || state.cores !== options.cores) throw new Error("Specification, STEP or core count changed after mesh generation. Review the inputs and use Allmesh --rebuild with the chosen --cores value.");
		const caseDir = contained(root, state.caseDir);
		const meshReport = JSON.parse(readFileSync(join(caseDir, ".thermal", "mesh.json"), "utf8"));
		if (meshReport.checkMeshPassed !== true) throw new Error("This case has no passed mesh report. Regenerate and check the mesh before solving.");
		if (existsSync(join(caseDir, ".thermal", "run.json")) && !options.rerun) throw new Error("This case already has a run. --rerun explicitly starts over and removes its old result time folders.");
		abort.signal.throwIfAborted();
		console.log("Starting chtMultiRegionSimpleFoam with " + options.cores + " process(es)…");
		activeRun = await engine.startRun(caseDir, abort.signal);
		const status = await engine.waitForRun(activeRun); activeRun = undefined;
		const checks = await engine.verify(status.runId);
		const metrics = await engine.metrics(status.runId, ["maxTemperature", "heatedSurfaceTemperature", "surfaceTemperatureSpread", "coolantTemperatureRise", "pressureDrop", "thermalResistance", "averageTemperature"]);
		writeFileSync(join(caseDir, "verification.json"), JSON.stringify({ status, checks }, null, 2) + "\n");
		writeFileSync(join(caseDir, "metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
		console.log(JSON.stringify({ case: basename(caseDir), state: status.state, failedChecks: checks.filter(c => c.status === "fail").length }));
		if (abort.signal.aborted) process.exitCode = 130;
		else if (status.state === "failed" || status.state === "diverged" || checks.some(c => c.status === "fail")) process.exitCode = 1;
	} finally {
		process.off("SIGINT", stop); process.off("SIGTERM", stop);
		rmSync(lock, { recursive: true, force: true });
	}
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
