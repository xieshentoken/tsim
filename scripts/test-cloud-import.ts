import { PlanStore, readRunPlan } from "../src/workflow/analysis-plan.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildCase } from "../src/engine/templates/case.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import { caseDirectory } from "../src/engine/case-directory.ts";
import { caseInputsHash, jsonHash, readNativeJson, sha256, SimulationExecutionStore } from "../src/app/main/simulation-workflow/execution-store.ts";
import { TaskCloudSolve, verifyImportedCloud } from "../src/app/main/simulation-workflow/cloud-solve.ts";
import { TaskSimulationExecution } from "../src/app/main/simulation-workflow/execution.ts";
import { cloudDigest, cloudTree } from "../src/app/main/simulation-workflow/cloud-files.ts";
import { temperatureField } from "../src/app/main/simulation-workflow/cloud-result.ts";
import type { CloudInputManifest, CloudResultManifest } from "../src/engine/cloud-handoff/contract.ts";
import type { MeshReport } from "../src/engine/types.ts";
import { ReportStore } from "../src/report/store.ts";
import { TaskAnalysisWorkflow } from "../src/app/main/simulation-workflow/analysis-workflow.ts";
import { runChatReport } from "../src/app/main/chat-report.ts";
import { ReportService } from "../src/report/service.ts";
import { publishSimulationReport } from "../src/report/simulation/publish.ts";
import { TaskCloudJobs } from "../src/app/main/simulation-workflow/cloud-jobs.ts";
import type { CloudJobBackend } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";
import { cloudReturnLocation, setCloudReturnLocation } from "../src/app/main/cloud-return-location.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cloud-import-")));
const put = (file: string, value: string | object) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
const header = (object: string, cls: string, body: string) => `FoamFile { version 2.0; format ascii; class ${cls}; object ${object}; }\n${body}\n`;
try {
	const project = join(scratch, "project"), taskId = "original-task", attemptId = randomUUID(), fingerprint = "a".repeat(64);
	mkdirSync(project);
	const spec = JSON.parse(readFileSync("tutorials/01-tim-stack/spec.json", "utf8"));
	spec.boundaries = spec.boundaries.map((b: { condition: unknown }) => ({ ...b, condition: { kind: "fixedTemperature", temperatureC: 25 } }));
	spec.outputs.metrics = ["maxTemperature", "averageTemperature"];
	const build = buildCase(spec), caseDir = caseDirectory(project, spec, attemptId);
	for (const [file, content] of Object.entries(build.files)) put(join(caseDir, file), content);
	cpSync(join(caseDir, "0.orig"), join(caseDir, "0"), { recursive: true });
	const meta = { spec, plan: build.plan, monitors: build.monitors, maxIterations: build.maxIterations };
	const mesh: MeshReport = { cells: build.plan.regions.length, checkMeshPassed: true, problems: [], regions: build.plan.regions.map(r => ({ name: r.name, kind: r.kind, cells: 1 })),
		quality: { mode: "strict", passed: true, problems: [], exitCode: 0, regions: build.plan.regions.map(r => ({ name: r.name, cells: 1, status: "passed", findings: [], failedChecks: 0 })) } };
	put(join(caseDir, ".thermal/case.json"), meta); put(join(caseDir, ".thermal/mesh.json"), mesh);
	for (const r of build.plan.regions) {
		for (const [name, cls, body] of [["points", "vectorField", "1\n(\n(0 0 0)\n)"], ["faces", "faceList", "1\n(3(0 0 0))"], ["owner", "labelList", "1\n(0)"], ["neighbour", "labelList", "0\n()"], ["boundary", "polyBoundaryMesh", "1\n(outer { type wall; nFaces 1; startFace 0; })"]]) put(join(caseDir, "constant", r.name, "polyMesh", name), header(name, cls, body));
	}
	const store = new SimulationExecutionStore(project, taskId);
	const original = store.write({ version: 1, taskId, attemptId, fingerprint, stage: "mesh_ready", caseName: basename(caseDir), specHash: jsonHash(spec),
		caseHash: readNativeJson(join(caseDir, ".thermal/case.json")).hash, meshHash: readNativeJson(join(caseDir, ".thermal/mesh.json")).hash, inputsHash: await caseInputsHash(caseDir),
		mesh, message: "Ready", updatedAt: new Date().toISOString() });
	const service = new TaskCloudSolve(store, taskId), packageDir = join(scratch, "package");
	const exported = await service.export(packageDir, fingerprint);
	const manifest = readNativeJson(join(packageDir, "input-manifest.json")).value as CloudInputManifest;
	assert.equal(exported.exportId, manifest.handoffId);
	const returnDir = join(scratch, "return"); cpSync(packageDir, returnDir, { recursive: true });
	cpSync(join(returnDir, "case/system"), join(returnDir, "execution/system"), { recursive: true });
	const table = (region: string, name: string, columns: string, rows: string) => put(join(returnDir, "case/postProcessing", region, name, "0/values.dat"), `# ${columns}\n${rows}`);
	for (const m of build.monitors.residuals) table(m.region, m.name, "Time\th_initial", "0\t0.00001\n100\t0.00001\n");
	for (const m of build.monitors.patchAverage) table(m.region, m.name, "Time\taverage(T)", "0\t298.15\n100\t298.15\n");
	for (const m of build.monitors.volumeAverage) table(m.region, m.name, "Time\taverage(T)", "100\t298.15\n");
	for (const m of build.monitors.minMax) table(m.region, m.name, "Time\tfield\tmin\tlocation(min)\tprocessor\tmax\tlocation(max)\tprocessor", "100\tT\t298.15\t(0 0 0)\t0\t298.15\t(0 0 0)\t0\n");
	for (const r of build.plan.regions) {
		cpSync(join(caseDir, "0", r.name), join(returnDir, "case/100", r.name), { recursive: true });
		put(join(returnDir, "case/100", r.name, "T"), header("T", "volScalarField", "dimensions [0 0 0 1 0 0 0]; internalField uniform 298.15; boundaryField { outer { type fixedValue; value uniform 298.15; } }"));
	}
	put(join(returnDir, "case/log.solver"), "trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).\nTime = 100\nEnd\n");
	put(join(returnDir, "case/log.checkMesh"), "Enabling all (cell, face, edge, point) topology checks.\nEnabling all geometry checks.\n" + build.plan.regions.map(region => `Mesh stats ${region.name}\n cells: 1\nMesh OK.`).join("\n") + "\nEnd\n");
	const remoteId = `cloud-${manifest.handoffId}@1`;
	put(join(returnDir, "case/.thermal/run.json"), { runId: remoteId, state: "converged", iterations: 100, caseDir: "." });
	const result: CloudResultManifest = { format: "thermal-cloud-result-v1", handoffId: manifest.handoffId, inputFingerprint: manifest.inputFingerprint, identity: manifest.identity,
		runId: remoteId, state: "converged", finalTime: "100", files: [], environment: { openfoam: "OpenCFD-v2512", foamVersion: "OpenFOAM-v2512", platform: "synthetic", cores: 1, python: "3.9" }, finishedAt: new Date().toISOString() };
	async function saveResult() {
		result.files = [];
		for (const path of await cloudTree(returnDir)) if (path !== "result-manifest.json") { const d = await cloudDigest(returnDir, path); result.files.push({ path, bytes: d.size, sha256: d.sha256, executable: false }); }
		put(join(returnDir, "result-manifest.json"), result);
	}
	await saveResult();
	await assert.rejects(service.import(returnDir, fingerprint, undefined, { exportId: manifest.handoffId, inputFingerprint: manifest.inputFingerprint, cores: 2 }), /approved job export or processor count/);
	await assert.rejects(service.import(returnDir, fingerprint, undefined, { exportId: randomUUID(), inputFingerprint: manifest.inputFingerprint, cores: 1 }), /approved job export or processor count/);
	await assert.rejects(service.import(returnDir, fingerprint, undefined, { exportId: manifest.handoffId, inputFingerprint: "a".repeat(64), cores: 1 }), /approved job export or processor count/);
	assert.deepEqual(store.read(), original);
	{
		const autoProject = join(scratch, "auto-project"), autoTask = "managed-job-task";
		mkdirSync(join(autoProject, "cases"), { recursive: true });
		const managedDestination = join(scratch, "managed-returns");
		mkdirSync(managedDestination);
		await setCloudReturnLocation(autoProject, managedDestination);
		const autoCase = join(autoProject, "cases", basename(caseDir));
		cpSync(caseDir, autoCase, { recursive: true });
		const autoStore = new SimulationExecutionStore(autoProject, autoTask);
		autoStore.write({ ...original, taskId: autoTask });
		const autoEngine = new LocalEngine({ projectDir: autoProject, runtime: {} as RuntimeAdapter });
		let sourcePackage: string | undefined, simulateExitAfterNativeImport = true;
		let corruptAfterDownload = true, preservedRejectedReturn: string | undefined;
		let uploads = 0, submits = 0, downloads = 0, localStarts = 0;
		autoEngine.startRun = async () => { localStarts++; throw new Error("No local solver was approved."); };
		const backend: CloudJobBackend = {
			target: { id: "colab-fixture", identity: "colab-selector-1", label: "Colab fixture", maxCores: 2, maxMemoryGiB: 8, maxWallMinutes: 60 },
			identify: async () => "original-boot",
			upload: async (job, path) => {
				uploads++;
				sourcePackage = path;
				const staged = readNativeJson(join(path, "input-manifest.json")).value as CloudInputManifest;
				assert.equal(staged.handoffId, job.exportId);
				assert.equal(staged.inputFingerprint, job.inputFingerprint);
				assert.equal(staged.identity.task, autoTask);
				assert.ok(path.startsWith(join(autoProject, ".thermal/simulation-workflow", autoTask, "cloud/jobs", job.jobId)));
			},
			submit: async () => { submits++; return { id: "synthetic-1", status: "queued" }; },
			query: async (_job, id) => { assert.equal(id, "synthetic-1"); return { id, status: "succeeded" }; },
			cancel: async () => { throw new Error("Cancellation was not requested."); },
			download: async (job, id, path) => {
				assert.equal(id, "synthetic-1");
				if (existsSync(path)) {
					const existingLog = readFileSync(join(path, "case/log.solver"), "utf8");
					if (existingLog === readFileSync(join(returnDir, "case/log.solver"), "utf8")) return;
					preservedRejectedReturn = path + ".rejected-" + randomUUID();
					renameSync(path, preservedRejectedReturn);
				}
				downloads++;
				cpSync(returnDir, path, { recursive: true });
				const inputFile = join(sourcePackage!, "input-manifest.json");
				const incoming = readNativeJson(inputFile).value as CloudInputManifest;
				cpSync(inputFile, join(path, "input-manifest.json"));
				const runId = `cloud-${incoming.handoffId}@1`;
				put(join(path, "case/.thermal/run.json"), { runId, state: "converged", iterations: 100, caseDir: "." });
				const returned: CloudResultManifest = { ...result, identity: incoming.identity, handoffId: job.exportId,
					inputFingerprint: job.inputFingerprint, runId, files: [] };
				for (const name of await cloudTree(path)) {
					if (name === "result-manifest.json") continue;
					const { size, sha256 } = await cloudDigest(path, name);
					returned.files.push({ path: name, bytes: size, sha256, executable: false });
				}
				put(join(path, "result-manifest.json"), returned);
				if (corruptAfterDownload) {
					corruptAfterDownload = false;
					put(join(path, "case/log.solver"), "Simulated damaged local cache");
				}
			},
		};
		let jobs: TaskCloudJobs;
		const native = new TaskSimulationExecution({ projectDir: autoProject, taskId: autoTask, engine: autoEngine,
			readSetup: () => ({ fingerprint, spec }), cloudJobBlocksLocalStart: id => jobs.blocksLocalStart(id) });
		const restore = () => new TaskCloudJobs(autoProject, autoTask, {
			cloudJobPackage: (...args) => native.cloudJobPackage(...args),
			checkCloudJobSource: (...args) => native.checkCloudJobSource(...args),
			importCloudJob: async (...args) => {
				const run = await native.importCloudJob(...args);
				if (simulateExitAfterNativeImport) throw new Error("Simulated interruption after native import.");
				return run;
			},
		}, () => backend);
		jobs = restore();
		const review = await jobs.prepare({ attemptId, targetId: backend.target.id, cores: 1, memoryGiB: 4, wallMinutes: 30 }, fingerprint);
		assert.equal(review.status, "awaiting-approval");
		assert.equal(uploads + submits + downloads, 0);
		const plans = new PlanStore(autoProject, autoTask);
		const planFile = join(autoProject, plans.evidencePath);
		put(planFile, { plans: [null] });
		await assert.rejects(jobs.approve({ jobId: review.id, approvalDigest: review.approvalDigest! }), /saved analysis plan could not be verified/);
		assert.equal(jobs.status()?.status, "awaiting-approval");
		assert.equal(uploads + submits + downloads, 0);
		assert.deepEqual(autoStore.read(), { ...original, taskId: autoTask });
		rmSync(planFile);
		const approvedPlan = plans.save({ question: "Does the cloud result stay below the fixture limit?", agreedWithUser: true,
			targets: [{ quantity: "maxTemperatureC", max: 80 }], evidence: { meshStudy: "no", uncertainty: "no" } });
		const stagedReadme = join(autoProject, ".thermal/simulation-workflow", autoTask, "cloud/jobs", review.id, "package/README.md");
		const reviewedReadme = readFileSync(stagedReadme, "utf8");
		put(stagedReadme, "!" + reviewedReadme.slice(1));
		const blocked = await jobs.approve({ jobId: review.id, approvalDigest: review.approvalDigest! });
		assert.equal(blocked.status, "uploading");
		assert.match(blocked.message, /approved package/);
		assert.equal(uploads + submits + downloads, 0);
		await assert.rejects(native.start(attemptId, fingerprint), /approved cloud job/);
		put(stagedReadme, reviewedReadme);
		put(planFile, { plans: [null] });
		const queued = await jobs.resume(review.id);
		assert.equal(queued.status, "queued");
		await assert.rejects(native.start(attemptId, fingerprint), /approved cloud job/);
		jobs = restore();
		assert.equal((await jobs.reconnect(review.id)).status, "succeeded");
		assert.equal((await jobs.retrieve(review.id)).status, "succeeded");
		assert.deepEqual(autoStore.read(), { ...original, taskId: autoTask });
		jobs = restore();
		assert.equal((await jobs.retrieve(review.id)).status, "succeeded");
		assert.equal(readFileSync(join(preservedRejectedReturn!, "case/log.solver"), "utf8"), "Simulated damaged local cache");
		const savedAfterImport = autoStore.read();
		assert.equal(savedAfterImport?.stage, "verified");
		const storedManaged = join(managedDestination, "cloud-returns", autoTask,
			`cloud-${savedAfterImport!.importedCloud!.exportId}-${savedAfterImport!.importedCloud!.resultHash}`);
		assert.equal(readFileSync(join(storedManaged, "case/log.solver"), "utf8"), readFileSync(join(returnDir, "case/log.solver"), "utf8"));
		assert.equal(sha256(readFileSync(join(storedManaged, "result-manifest.json"))), savedAfterImport!.importedCloud!.resultHash);
		assert.deepEqual(readRunPlan(autoStore.caseDir(savedAfterImport!), autoTask, original.specHash), approvedPlan);
		simulateExitAfterNativeImport = false;
		jobs = restore();
		const recovered = await jobs.retrieve(review.id);
		assert.equal(recovered.status, "imported");
		assert.equal(recovered.runId, savedAfterImport?.runId);
		assert.deepEqual(autoStore.read(), savedAfterImport);
		assert.equal((await native.status())?.stage, "verified");
		assert.deepEqual([uploads, submits, downloads, localStarts], [1, 1, 2, 0]);
		assert.equal(await caseInputsHash(autoCase), original.inputsHash);
		assert.equal(existsSync(join(autoCase, ".thermal/run.json")), false);
		console.log("ok managed P1 export, separate approval, local start exclusion, same-ID repair of locally damaged return and idempotent recovery after native publication");
	}
	await assert.rejects(new TaskCloudSolve(new SimulationExecutionStore(project, "other-task"), "other-task").import(returnDir, fingerprint));
	await assert.rejects(service.import(returnDir, "b".repeat(64)), /different task|setup/);
	assert.deepEqual(store.read(), original);
	const executionDict = join(returnDir, "execution/system/fvSchemes"), savedDict = readFileSync(executionDict, "utf8");
	put(executionDict, savedDict + "changedSolverControl true;\n"); await saveResult();
	await assert.rejects(service.import(returnDir, fingerprint), /remote solver configuration/);
	put(executionDict, savedDict); await saveResult();
	const logFile = join(returnDir, "case/log.solver"), savedLog = readFileSync(logFile, "utf8");
	put(logFile, savedLog + "[0] #1 Foam::sigFpe::sigHandler(int)\n"); await saveResult();
	await assert.rejects(service.import(returnDir, fingerprint), /clean completion log/);
	put(logFile, savedLog); await saveResult();
	const finalField = join(returnDir, "case/100", build.plan.regions[0].name, "p"), savedField = readFileSync(finalField, "utf8");
	rmSync(finalField); await saveResult();
	await assert.rejects(service.import(returnDir, fingerprint));
	put(finalField, savedField); await saveResult();
	symlinkSync(finalField, join(returnDir, "unlisted-link"));
	await assert.rejects(service.import(returnDir, fingerprint), /linked|unsafe|unlisted/);
	rmSync(join(returnDir, "unlisted-link"));
	put(join(returnDir, "unlisted-file"), "unexpected");
	await assert.rejects(service.import(returnDir, fingerprint), /unlisted|missing files/);
	rmSync(join(returnDir, "unlisted-file"));
	const residualMonitor = build.monitors.residuals[0], residualFile = join(returnDir, "case/postProcessing", residualMonitor.region, residualMonitor.name, "0/values.dat"), savedResidual = readFileSync(residualFile, "utf8");
	put(residualFile, savedResidual.replaceAll("0.00001", "10000")); await saveResult();
	await assert.rejects(service.import(returnDir, fingerprint), /residual convergence/);
	put(residualFile, savedResidual); await saveResult();
	const t = join(returnDir, "case/100", build.plan.regions[0].name, "T"), savedT = readFileSync(t, "utf8");
	put(t, savedT.replaceAll("298.15", "900")); await saveResult();
	await assert.rejects(service.import(returnDir, fingerprint), /hotspot|temperature range/);
	assert.deepEqual(store.read(), original);
	put(t, savedT); await saveResult();
	put(join(returnDir, ".DS_Store"), "Finder metadata");
	await assert.rejects(service.import(returnDir, fingerprint, async () => { throw new Error("Current setup changed during import."); }), /setup changed/);
	assert.deepEqual(store.read(), original);
	assert.equal(cloudReturnLocation(project).usingProjectDefault, true);
	const manualDestination = join(scratch, "manual-returns");
	mkdirSync(manualDestination);
	await setCloudReturnLocation(project, manualDestination);
	const storedManual = join(manualDestination, "cloud-returns", taskId,
		`cloud-${manifest.handoffId}-${sha256(readFileSync(join(returnDir, "result-manifest.json")))}`);
	put(join(storedManual, "occupied.txt"), "Preserve a conflicting destination.");
	await assert.rejects(service.import(returnDir, fingerprint), /missing or unlisted files/);
	assert.deepEqual(store.read(), original);
	assert.equal(readFileSync(join(storedManual, "occupied.txt"), "utf8"), "Preserve a conflicting destination.");
	rmSync(storedManual, { recursive: true });
	const imported = await service.import(join(returnDir, "result-manifest.json"), fingerprint);
	assert.equal(imported.stage, "verified"); assert.notEqual(imported.attemptId, original.attemptId); assert.notEqual(imported.caseName, original.caseName);
	assert.equal(store.hasClaim(imported), false); assert.equal(existsSync(join(caseDir, ".thermal/run.json")), false);
	assert.equal(await caseInputsHash(caseDir), original.inputsHash);
	assert.deepEqual(await cloudTree(storedManual), await cloudTree(returnDir));
	assert.equal(readFileSync(join(storedManual, "case/100", build.plan.regions[0].name, "T"), "utf8"), savedT);
	await setCloudReturnLocation(project, undefined);
	assert.deepEqual(await service.import(returnDir, fingerprint), imported);
	assert.ok(store.caseDir(imported).startsWith(join(project, "cases") + "/"));
	await setCloudReturnLocation(project, returnDir);
	await assert.rejects(service.import(returnDir, fingerprint), /outside the source return package/);
	assert.equal(existsSync(join(returnDir, "cloud-returns")), false);
	await setCloudReturnLocation(project, manualDestination);
	assert.deepEqual(await service.import(returnDir, fingerprint), imported);
	assert.deepEqual(await service.import(storedManual, fingerprint), imported);
	const storedT = join(storedManual, "case/100", build.plan.regions[0].name, "T");
	put(storedT, "A changed archived field must be preserved and reported.");
	await assert.rejects(service.import(returnDir, fingerprint), /saved cloud return differs/);
	assert.equal(readFileSync(storedT, "utf8"), "A changed archived field must be preserved and reported.");
	assert.deepEqual(store.read(), imported);
	put(storedT, savedT);
	assert.deepEqual(await service.import(returnDir, fingerprint), imported);
	put(t, savedT + "tampered after first import");
	await assert.rejects(service.import(returnDir, fingerprint), /recorded digest/);
	assert.deepEqual(store.read(), imported);
	put(t, savedT);
	await verifyImportedCloud(store.caseDir(imported), imported);
	const local = new LocalEngine({ projectDir: project, runtime: {} as RuntimeAdapter });
	let setupFingerprint = fingerprint;
	const workflow = new TaskSimulationExecution({ projectDir: project, taskId, engine: local, readSetup: () => ({ fingerprint: setupFingerprint, spec }) });
	const receipt = await workflow.status(); assert.equal(receipt?.stage, "verified", receipt?.message ?? "Missing receipt"); assert.equal(receipt.run?.state, "converged");
	assert.equal(workflow.verifiedReportSource(imported.attemptId, fingerprint).runId, imported.runId);
	const src = { projectDir: project, taskId, engine: local, app: "synthetic test", runtimes: ["OpenFOAM v2512"] };
	const reports = new ReportStore(project);
	const report = await publishSimulationReport(reports, src, imported.runId!);
	assert.ok(report.id); assert.ok(reports.published(report.id)?.data.simulation?.sections.some(section => section.id === "cloud-source")); assert.deepEqual((await publishSimulationReport(reports, src, imported.runId!)).id, report.id);
	let residentOutcomePending = false;
	const analysis = new TaskAnalysisWorkflow({ projectDir: project, taskId, execution: workflow, setupReady: () => true,
		residentOutcomePending: () => residentOutcomePending,
		readBasis: () => { throw new Error("No new analysis approval is implied by an imported result."); },
		investigate: async () => { throw new Error("No geometry/solver operation is allowed."); },
		preparation: { status: () => undefined, start: async () => { throw new Error("No preparation is allowed."); }, cancel: () => { throw new Error("No preparation is allowed."); } } });
	analysis.setReports(new ReportService({ projectDir: project, taskId, engine: local, app: "synthetic test" }));
	assert.equal((await runChatReport({ analysis }, "/reportsim")).id, report.id);
	assert.equal((await runChatReport({ analysis }, `/reportsim ${imported.runId}`)).id, report.id);
	residentOutcomePending = true;
	await assert.rejects(runChatReport({ analysis }, "/reportsim"), /Finish solving the current remote mesh and retrieve the full result before reporting/);
	assert.equal((await runChatReport({ analysis }, `/reportsim ${imported.runId}`)).id, report.id);
	residentOutcomePending = false;
	setupFingerprint = "b".repeat(64);
	await assert.rejects(runChatReport({ analysis }, "/reportsim"), /changed|differs/);
	setupFingerprint = fingerprint;
	const field = join(store.caseDir(imported), "100", build.plan.regions[0].name, "T");
	put(field, savedT.replaceAll("298.15", "800"));
	assert.equal((await new TaskSimulationExecution({ projectDir: project, taskId, engine: new LocalEngine({ projectDir: project, runtime: {} as RuntimeAdapter }), readSetup: () => ({ fingerprint, spec }) }).status())?.stage, "uncertain");
	assert.equal(existsSync(join(caseDir, ".thermal/run.json")), false);
	console.log("ok task/export/input/run matching; forged extrema rejection; isolated import; idempotent retry; restart native checks and manual simulation report; tampered field denial; zero solver launches");
	const parser = join(scratch, "T");
	put(parser, header("T", "volScalarField", "internalField nonuniform List<scalar> 2 (294 299); boundaryField { cold { type fixedValue; value uniform 293.15; } hot { type mixed; refValue uniform 500; value nonuniform List<scalar> 2 (300 301); } }"));
	assert.deepEqual(await temperatureField(parser, 2), { min: 293.15, max: 301 });
	put(parser, header("T", "volScalarField", "internalField nonuniform List<scalar> 2 (294); boundaryField {}"));
	await assert.rejects(temperatureField(parser, 2), /truncated/);
	console.log("ok actual internal and boundary scalar extrema, mixed refValue excluded, truncated field rejected");
} finally { rmSync(scratch, { recursive: true, force: true }); }
