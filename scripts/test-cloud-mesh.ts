/** Mesh-specific approval, transfer envelope, and real strict re-acceptance of a synthetic STEP. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { inputFiles } from "../src/app/main/cloud-jobs/transfer.ts";
import { TaskCloudJobs } from "../src/app/main/simulation-workflow/cloud-jobs.ts";
import type { CloudJobBackend, CloudJobBinding } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";
import { TaskSimulationExecution } from "../src/app/main/simulation-workflow/execution.ts";
import { caseInputsHash, jsonHash, sha256 } from "../src/app/main/simulation-workflow/execution-store.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { caseDirectory } from "../src/engine/case-directory.ts";
import type { CloudMeshResult } from "../src/engine/cloud-handoff/mesh-contract.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec, SolidMaterial } from "../src/spec/schema.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cloud-mesh-")));
const home = { ...homeLayout(join(scratch, "home")), runtime: homeLayout(join(import.meta.dirname, "..", ".thermal-home")).runtime };
const native = findRuntime(home), geometry = findGeometryWorker(home);
try {
	if (!native || !geometry) console.log("SKIP: Native OpenCFD v2512 and Gmsh are required for the cloud mesh fixture.");
	else await fixture(native, geometry);
} finally {
	if (process.argv.includes("--keep-evidence")) console.log(`Cloud mesh test artifacts: ${scratch}`);
	else rmSync(scratch, { recursive: true, force: true });
}

async function fixture(native: RuntimeAdapter, geometry: NonNullable<ReturnType<typeof findGeometryWorker>>) {
	ensureHome(home);
	const projectDir = join(scratch, "project"), cad = join(projectDir, "cad");
	mkdirSync(cad, { recursive: true });
	const script = join(import.meta.dirname, "dev", "synthetic_step.py");
	execFileSync("bash", ["-c", '. "$1"; exec "$GMSH_PYTHON" -I -B "$2" "$3"', "fixture", geometry.envScript, script, cad], { env: childEnv(home), stdio: "pipe" });
	const file = "cad/bilayer.step", source = readFileSync(join(projectDir, file));
	const material = (name: string, conductivity: number): SolidMaterial => ({ kind: "solid", name,
		densityKgPerM3: 8930, specificHeatJPerKgK: 385, conductivity: { kind: "isotropic", wPerMK: conductivity }, source: { kind: "library", libraryId: name } });
	const spec: SimulationSpec = {
		schemaVersion: "0.1", title: "Cloud mesh bilayer", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [
			{ id: "copper", cadName: "BASE_CU", role: "solid", material: "copper" },
			{ id: "silicon", cadName: "CHIP_SI", role: "solid", material: "silicon" },
		] },
		materials: { copper: material("Copper", 388), silicon: material("Silicon", 148) },
		heatSources: [], boundaries: [
			{ id: "cold", where: { kind: "bodyFace", body: "copper", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 20 } },
			{ id: "hot", where: { kind: "bodyFace", body: "silicon", side: "zMax" }, condition: { kind: "surfacePower", powerW: 10 } },
			{ id: "sideA", where: { kind: "bodyFace", body: "copper", side: "xMin" }, condition: { kind: "adiabatic" } },
			{ id: "sideB", where: { kind: "bodyFace", body: "copper", side: "xMax" }, condition: { kind: "fixedTemperature", temperatureC: 30 } },
		],
		interfaces: [{ between: ["copper", "silicon"], resistance: { kind: "perfectContact" } }],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "rectilinear", resolution: "coarse", maxCells: 100_000, boundaryLayers: false, cellSizeMm: 1 },
		execution: { cores: 1 }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
	};
	const runtimeCalls: string[] = [];
	const runtime: RuntimeAdapter = { description: native.description, run(command, options) {
		runtimeCalls.push(command);
		assert.match(command, /^(checkMesh|postProcess|foamDictionary)\b/);
		return native.run(command, options);
	}, start() { throw new Error("No solver process may start before a distinct solver approval."); } };
	const engine = new LocalEngine({ projectDir, runtime, geometry, calibrate: false });
	const fingerprint = jsonHash(spec), taskId = "mesh-fixture";
	let activeFingerprint = fingerprint;
	let uploadCalls = 0, submitCalls = 0, tamperMesh: "directive" | "translate" | "swap" | undefined;
	const exec = new TaskSimulationExecution({ projectDir, taskId, engine, readSetup: () => ({ fingerprint: activeFingerprint, spec, cadSha256: sha256(source), strictMesh: true }) });
	const target = { id: "fixture", label: "Isolated worker", identity: "fixture", maxCores: 2, maxMemoryGiB: 4, maxWallMinutes: 15 };
	const remote = join(scratch, "remote");
	const status = (job: CloudJobBinding) => ({ id: job.jobId, status: "succeeded" as const });
	const backend: CloudJobBackend = {
		target, identify: async () => "existing-runtime",
		async upload(job, folder) {
			uploadCalls++;
			assert.equal(job.mode, "mesh");
			assert.deepEqual((await inputFiles(folder, job.exportId, job.inputFingerprint, "mesh")).map(file => file.path),
				["case/system/blockMeshDict", "case/system/controlDict", "input-manifest.json", "run-remote.py"]);
			await assert.rejects(inputFiles(folder, job.exportId, job.inputFingerprint), /frozen cloud package/);
			rmSync(remote, { force: true, recursive: true });
			cpSync(folder, remote, { recursive: true });
		},
		async submit(job) {
			submitCalls++;
			const meshed = await native.run("python3 run-remote.py --cores 1", { cwd: remote });
			writeFileSync(join(scratch, "remote-worker.log"), meshed.output);
			assert.equal(meshed.code, 0, meshed.output);
			return status(job);
		},
		async query(job) { return status(job); },
		async cancel(job) { return { id: job.jobId, status: "cancelled" }; },
		async download(_job, _remoteId, folder) {
			if (existsSync(folder)) rmSync(folder, { recursive: true });
			cpSync(join(remote, "return"), folder, { recursive: true });
			if (tamperMesh) {
				const path = tamperMesh === "translate" ? "constant/copper/polyMesh/points" : "constant/copper/polyMesh/boundary";
				const file = join(folder, path), manifestFile = join(folder, "result-manifest.json");
				const text = readFileSync(file, "utf8");
				const body = tamperMesh === "directive" ? text + '\n#include "forbidden"\n'
					: tamperMesh === "swap" ? text.replace(/\bside[AB]\b/g, name => name === "sideA" ? "sideB" : "sideA")
					: text.replace(/^\(([-.\deE+]+) ([-.\deE+]+) ([-.\deE+]+)\)$/gm, (_row, x, y, z) => `(${Number(x) + 1} ${y} ${z})`);
				assert.notEqual(body, text);
				writeFileSync(file, body);
				const result = JSON.parse(readFileSync(manifestFile, "utf8")) as CloudMeshResult;
				const entry = result.files.find(file => file.path === path)!;
				entry.bytes = Buffer.byteLength(body); entry.sha256 = sha256(body);
				writeFileSync(manifestFile, JSON.stringify(result));
			}
		},
	};
	const open = () => new TaskCloudJobs(projectDir, taskId, {
		cloudJobPackage: exec.cloudJobPackage.bind(exec), checkCloudJobSource: exec.checkCloudJobSource.bind(exec), importCloudJob: exec.importCloudJob.bind(exec),
		cloudMeshJobPackage: exec.cloudMeshJobPackage.bind(exec), checkCloudMeshJobSource: exec.checkCloudMeshJobSource.bind(exec),
		importCloudMeshJob: async (...input) => (await exec.importCloudMeshJob(...input)).attemptId,
	}, () => backend);
	let jobs = open();
	const request = { kind: "mesh", revision: 1, specHash: fingerprint, targetId: target.id, cores: 1, memoryGiB: 2, wallMinutes: 10 } as const;
	await assert.rejects(jobs.prepare({ ...request, cores: 2 }, fingerprint), /valid cloud resource/);
	const offer = await jobs.prepare(request, fingerprint);
	assert.equal(offer.status, "awaiting-approval", offer.message);
	assert.equal(offer.request.kind, "mesh");
	assert.equal(uploadCalls + submitCalls + runtimeCalls.length, 0);
	assert.equal(await exec.status(), undefined);
	assert.equal(existsSync(join(projectDir, "cases")), false);
	const approval = { jobId: offer.id, approvalDigest: offer.approvalDigest! };
	const stagedCase = join(projectDir, ".thermal", "simulation-workflow", taskId, "cloud", "jobs", offer.id,
		"mesh-approval", basename(caseDirectory(projectDir, spec, offer.id)));
	const sourceReceipt = join(stagedCase, ".thermal", "cad-source.json");
	const originalReceipt = readFileSync(sourceReceipt);
	const frozenSource = JSON.parse(originalReceipt.toString("utf8"));
	assert.equal(frozenSource.sha256, sha256(source));
	assert.equal(frozenSource.projectFile, file);
	writeFileSync(sourceReceipt, JSON.stringify({ ...frozenSource, sha256: sha256("different CAD source") }));
	await assert.rejects(jobs.approve(approval), /CAD source receipt differs/);
	writeFileSync(sourceReceipt, originalReceipt);
	activeFingerprint = sha256("revised");
	await assert.rejects(jobs.approve(approval), /setup has changed/);
	assert.equal(uploadCalls + submitCalls, 0);
	activeFingerprint = fingerprint;
	assert.equal((await jobs.approve(approval)).status, "succeeded");
	assert.equal((await jobs.approve(approval)).status, "succeeded");
	assert.equal(uploadCalls, 1);
	assert.equal(submitCalls, 1);
	assert.equal(jobs.blocksLocalStart("any-attempt"), true);
	assert.equal(runtimeCalls.length, 0);
	jobs = open();
	tamperMesh = "directive";
	const rejected = await jobs.retrieve(offer.id);
	assert.equal(rejected.status, "succeeded");
	assert.match(rejected.message, /reject|failed.*OpenFOAM directive/i);
	assert.equal(await exec.status(), undefined);
	assert.equal(runtimeCalls.length, 0);
	tamperMesh = "translate";
	const shifted = await jobs.retrieve(offer.id);
	assert.equal(shifted.status, "succeeded");
	assert.match(shifted.message, /region extents/);
	assert.equal(await exec.status(), undefined);
	assert.equal(runtimeCalls.length, 0);
	tamperMesh = undefined;
	const accepted = await jobs.retrieve(offer.id);
	assert.equal(accepted.status, "imported", accepted.message);
	assert.equal(accepted.meshAttemptId, offer.id);
	assert.equal(accepted.runId, undefined);
	const execution = await exec.status();
	assert.equal(execution?.stage, "mesh_ready");
	assert.deepEqual(execution?.mesh?.quality?.regions.map(({ name, status }) => [name, status]), [["copper", "passed"], ["silicon", "passed"]]);
	assert.equal(execution?.mesh?.conformalInterfaces?.length, 1);
	assert.ok(execution.mesh?.surfacePowerEvidence?.length);
	const checked = await exec.checkedCase(fingerprint, offer.id);
	assert.ok(checked);
	assert.deepEqual(readFileSync(join(projectDir, checked.directory, ".thermal", "cad-source.json")), originalReceipt);
	assert.equal(exec.hasStartClaim(offer.id, fingerprint), false);
	assert.equal(jobs.blocksLocalStart(offer.id), false);
	assert.equal((await open().retrieve(offer.id)).meshAttemptId, offer.id);
	const replacement = await jobs.prepare(request, fingerprint);
	assert.equal((await jobs.approve({ jobId: replacement.id, approvalDigest: replacement.approvalDigest! })).status, "succeeded");
	tamperMesh = "swap";
	const swapped = await jobs.retrieve(replacement.id);
	assert.equal(swapped.status, "succeeded");
	assert.match(swapped.message, /boundary 'side[AB]' differs/);
	assert.equal((await exec.status())?.attemptId, offer.id);
	assert.equal(await caseInputsHash(join(projectDir, checked.directory)), checked.inputsSha256);
	assert.equal((await jobs.cancel(replacement.id)).status, "cancelled");
	assert.equal(jobs.blocksLocalStart(offer.id), false);
	assert.equal((await exec.status())?.attemptId, offer.id);
	assert.deepEqual(readFileSync(join(projectDir, file)), source);
	console.log(`PASS: separate approval, no local meshing or solver, directive injection, shifted/wrong patch geometry and stale approvals rejected, prior Case preserved, ${execution.mesh?.cells} cells strictly checked across two regions, interface and surface-power evidence, resumed retrieval.`);
}
