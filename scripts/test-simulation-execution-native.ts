/** Native Gmsh/OpenFOAM acceptance in a disposable project. Add --analysis to exercise analysis and reporting on request. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PlanStore } from "../src/workflow/analysis-plan.ts";
import { runAcceptance } from "../src/agent/plan-tools.ts";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { casePreparationTools } from "../src/agent/case-preparation-tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { runChatReport } from "../src/app/main/chat-report.ts";
import { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import { TaskSimulationExecution } from "../src/app/main/simulation-workflow/execution.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { ReportService } from "../src/report/service.ts";
import { ReportStore } from "../src/report/store.ts";
import type { SimulationSpec, SolidMaterial } from "../src/spec/schema.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-workflow-native-")));
const home = { ...homeLayout(join(scratch, "home")), runtime: homeLayout(join(import.meta.dirname, "..", ".thermal-home")).runtime };
const geometry = findGeometryWorker(home);
const openfoam = findRuntime(home);

try {
	if (!geometry || !openfoam) {
		console.log("SKIP: Gmsh and OpenFOAM are required");
	} else {
		ensureHome(home);
		await runFixture(geometry, openfoam);
	}
} finally {
	if (process.argv.includes("--keep-evidence")) console.log(`Native test artifacts: ${scratch}`);
	else rmSync(scratch, { recursive: true, force: true });
}

async function runFixture(
	geometry: NonNullable<ReturnType<typeof findGeometryWorker>>,
	openfoam: NonNullable<ReturnType<typeof findRuntime>>,
) {
	const projectDir = join(scratch, "project");
	const cad = join(projectDir, "cad");
	mkdirSync(cad, { recursive: true });
	const script = join(import.meta.dirname, "dev", "synthetic_step.py");
	execFileSync("bash", ["-c", '. "$1"; exec "$GMSH_PYTHON" -I -B "$2" "$3"', "fixture", geometry.envScript, script, cad], { env: childEnv(home), stdio: "pipe" });
	const digest = (file: string) => createHash("sha256").update(readFileSync(join(projectDir, file))).digest("hex");

	let starts = 0;
	let authorized = false;
	const analysisFlow = process.argv.includes("--analysis");
	const transient = process.argv.includes("--transient");
	const meshRetry = process.argv.includes("--mesh-retry");
	const meshRepair = process.argv.includes("--mesh-repair");
	const meshEvidence = process.argv.includes("--mesh-evidence") || meshRepair;
	let checkedMeshes = 0;
	const runtime: RuntimeAdapter = {
		description: openfoam.description,
		run(command, opts) {
			assert.doesNotMatch(command, /chtMultiRegionSimpleFoam/, "Preparation must not trigger calibration");
			if (meshEvidence && command.startsWith("checkMesh ") && (!meshRepair || checkedMeshes++ === 0)) {
				assert.match(command, /-writeChecks json -writeSets vtk/);
				const polyMesh = join(opts.cwd!, "constant", "copper", "polyMesh");
				const faces = readFileSync(join(polyMesh, "faces"), "utf8");
				const first = /^3\(\s*(\d+)\s+(\d+)\s+\d+\s*\)/m.exec(faces);
				assert.ok(first, faces.slice(0, 1400));
				const path = join(polyMesh, "points");
				const original = readFileSync(path, "utf8");
				const points = [...original.matchAll(/^\((-?[\d.eE+\-]+\s+-?[\d.eE+\-]+\s+-?[\d.eE+\-]+)\)$/gm)];
				const a = points[Number(first[1])], b = points[Number(first[2])];
				assert.ok(a && b && a[0] !== b[0]);
				writeFileSync(path, original.slice(0, a.index) + b[0] + original.slice(a.index! + a[0].length));
			}
			return openfoam.run(command, opts);
		},
		start(command, opts) {
			assert.equal(authorized, true, "Only the explicit native action may start the solver");
			starts++;
			assert.equal(command, transient ? "chtMultiRegionFoam" : "chtMultiRegionSimpleFoam");
			return openfoam.start(command, opts);
		},
	};
	const calibration = join(scratch, "must-not-calibrate.json");
	const engine = new LocalEngine({ projectDir, runtime, geometry, calibrationFile: calibration, localModelBytes: async () => 0, pollMs: 250 });
	if (meshEvidence) {
		// This conversation fixture explicitly exercises the same extended native checks used by GUI/repaired CAD.
		const generate = engine.generateCase.bind(engine), mesh = engine.mesh.bind(engine);
		engine.generateCase = (spec, opts) => generate(spec, { ...opts, strictMesh: true });
		engine.mesh = (dir, signal, progress, opts) => mesh(dir, signal, progress, { ...opts, strictMesh: true });
	}
	const solid = (name: string, conductivity: number, densityKgPerM3: number, specificHeatJPerKgK: number): SolidMaterial => ({
		kind: "solid", name, densityKgPerM3, specificHeatJPerKgK,
		conductivity: { kind: "isotropic", wPerMK: conductivity }, source: { kind: "library", libraryId: name },
	});
	const rod: SimulationSpec = {
		schemaVersion: "0.1", title: "Conversation STEP test copper and brass rod", scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: "cad/rod.step", format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: [{ id: "copper", cadName: "ROD_CU", role: "solid", material: "copper" }, { id: "brass", cadName: "ROD_BRASS", role: "solid", material: "brass" }] },
		materials: { copper: solid("Copper C110", 388, 8940, 385), brass: solid("Brass C260", 109, 8530, 380) },
		heatSources: [],
		boundaries: [
			{ id: "cold", where: { kind: "bodyFace", body: "copper", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 20 } },
			{ id: "hot", where: { kind: "bodyFace", body: "brass", side: "zMax" }, condition: { kind: "heatFlux", wPerM2: 200_000 } },
		],
		interfaces: [{ between: ["copper", "brass"], resistance: { kind: "contactResistance", m2KPerW: 1e-5 } }],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "gmsh", resolution: "medium", maxCells: 300_000, boundaryLayers: false },
		execution: { cores: 1 },
		outputs: { metrics: ["maxTemperature", "thermalResistance"], probes: [] }, assumptions: [],
	};
	if (transient) {
		rod.physics.time = { kind: "transient", endTimeS: 0.2, writeEveryS: 0.01 };
		rod.heatSources = [{ id: "pulse", body: "brass", powerW: 4, profile: [{ timeS: 0, factor: 1 }, { timeS: 0.05, factor: 1 }, { timeS: 0.051, factor: 0 }] }];
		rod.outputs.metrics = ["maxTemperature", "peakTemperature"];
	}
	const taskId = "isolated-rod";
	const plans = new PlanStore(projectDir, taskId);
	const taskPlan = { question: "Does controlled heating keep the rod below 80 °C?", agreedWithUser: true,
		targets: [{ quantity: "maxTemperatureC", max: 80 }], evidence: { meshStudy: "no", uncertainty: "no" } } as const;
	const savePlan = (max: number, store = plans) => store.save({ ...taskPlan, targets: [{ quantity: "maxTemperatureC", max }] });
	if (analysisFlow) savePlan(80);
	const state = new ProjectState(projectDir, "v2512");
	const attachments = new AttachmentStore(projectDir, taskId);
	const phases = new Set<string>();
	let checkpoint: Record<string, unknown> | undefined;
	const openWorkflow = (local = engine, store = attachments) => {
		const workflow = new ConversationSimulation(state, taskId, store, local, true,
			progress => { phases.add(progress.phase); }, draft => { checkpoint = structuredClone(draft); });
		if (analysisFlow) workflow.analysis.setReports(new ReportService({
			engine: local, runtime, projectDir, taskId, decisions: workflow.decisions, app: "ThermalSim native acceptance",
		}));
		return workflow;
	};
	let workflow = openWorkflow();
	const reportPath = join(scratch, "rod-conditions.txt");
	writeFileSync(reportPath, "Cold-end sink temperature: 20 °C\nHot-end heat flux: 200000 W/m²\nNominal electrical input: 566.12 W\n");
	const imported = await attachments.import([join(cad, "rod.step"), reportPath]);
	assert.deepEqual(imported.errors, []);
	const [stepAttachment, reportAttachment] = imported.attachments;
	assert.ok(stepAttachment && reportAttachment);
	assert.equal((await workflow.view()).models.length, 0, "Unsent model must remain unavailable.");
	attachments.markSent([stepAttachment.id, reportAttachment.id]);
	const cite = (line: number, quote: string) => ({ attachmentId: reportAttachment.id, locator: { kind: "line" as const, line }, quote });
	const conditions = [
		{ key: "sink-temperature", label: "Cold-end sink temperature", candidates: [
			{ value: 20, unit: "°C", kind: "measured" as const, citation: cite(1, "Cold-end sink temperature: 20 °C") },
		] },
		{ key: "operating-heat-input", label: "Hot-end heat flux", candidates: [
			{ value: 200000, unit: "W/m²", kind: "measured" as const, citation: cite(2, "Hot-end heat flux: 200000 W/m²") },
		] },
	];
	const draft = await workflow.store.update({
		revision: 0, title: "Rod test with missing operating heat input", fields: [
			{ key: "nameplate-power", label: "Nominal electrical input", candidates: [
				{ value: 566.12, unit: "W", kind: "rated" as const, citation: cite(3, "Nominal electrical input: 566.12 W") },
			] },
			{ key: "operating-heat-input", label: "Operating heat input", candidates: [] },
		],
	});
	await workflow.act({ kind: "select-model", revision: draft.revision, attachmentId: stepAttachment.id });
	const selected = await workflow.store.verifyModel();
	const sourceSha = digest("cad/rod.step");
	assert.equal(selected.sha256, sourceSha);
	assert.equal(rod.geometry.kind, "cad");
	rod.geometry.file = selected.projectFile;
	if (meshRetry) rod.mesh.mesher = "rectilinear";
	state.restoreDraft(rod);
	const missing = await workflow.view();
	assert.match(missing.setupProblems.join(" "), /Operating heat input needs an input/);
	assert.equal(missing.setup, undefined);
	await assert.rejects(workflow.act({ kind: "prepare", revision: missing.draft.revision, specHash: "1".repeat(64) }), /Operating heat input needs an input/);
	assert.equal(starts, 0);
	assert.equal((await workflow.view()).execution, undefined);
	let incompleteAnalysisId: string | undefined;
	if (analysisFlow) {
		await workflow.act({ kind: "analysis-start" });
		const incomplete = (await workflow.view()).analysis;
		assert.ok(incomplete);
		assert.equal(incomplete.stage, "needs_inputs", JSON.stringify(incomplete));
		assert.equal(incomplete.basis.sourceSha256, sourceSha);
		assert.ok(incomplete.findings.some(finding => finding.id === "geometry-inventory"));
		assert.ok(incomplete.findings.some(finding => finding.area === "setup" && /Operating heat input/.test(finding.message)));
		assert.equal(incomplete.preparationId, undefined);
		assert.equal(workflow.preparation.status(), undefined);
		assert.equal(starts, 0);
		incompleteAnalysisId = incomplete.id;
	}
	console.log("ok  Sent STEP and report selected through task workflow; nameplate power does not satisfy the missing operating heat input");

	await workflow.store.update({ revision: missing.draft.revision, title: "Rod test measured boundaries", fields: conditions });
	const ready = await workflow.view();
	assert.ok(ready.setup, ready.setupProblems.join(" "));
	const fingerprint = ready.setup.hash;
	const modelReview = workflow.modelReview;
	const firstLook = modelReview.view()!;
	await modelReview.inspect(firstLook.identity);
	await modelReview.preview(firstLook.previewIdentity);
	for (const step of ["inspection", "domains", "ports", "interfaces"] as const) await modelReview.confirm(firstLook.identity, step);
	await modelReview.assertReady();
	const mismatch = new TaskSimulationExecution({ projectDir, taskId: "mismatch", engine,
		readSetup: () => ({ fingerprint, spec: rod, cadSha256: "1".repeat(64) }) });
	await assert.rejects(mismatch.prepare(fingerprint), /STEP file no longer matches/);
	assert.equal(await mismatch.status(), undefined);
	const prepareOnly = process.argv.includes("--prepare-only");
	const reports = new ReportStore(projectDir);
	let analysisId: string | undefined;
	if (analysisFlow) {
		assert.equal(ready.analysis?.stage, "stale");
		await workflow.act({ kind: "analysis-start" });
		const reviewed = await workflow.view();
		assert.ok(reviewed.analysis);
		assert.equal(reviewed.analysis.stage, "awaiting_setup", JSON.stringify(reviewed));
		assert.notEqual(reviewed.analysis.id, incompleteAnalysisId);
		assert.equal(reviewed.analysis.preparationId, reviewed.preparation?.id);
		assert.equal(reviewed.analysis.basis.draftRevision, reviewed.draft.revision);
		assert.equal(reviewed.execution, undefined);
		assert.equal(starts, 0);
		assert.deepEqual(reports.list(), []);
		analysisId = reviewed.analysis.id;
		workflow = openWorkflow();
		assert.equal((await workflow.view()).analysis?.id, analysisId);
		assert.equal((await workflow.view()).analysis?.stage, "awaiting_setup");
		console.log("ok  Full analysis found missing inputs, invalidated old findings after a draft edit, and preserved the native setup approval across reopening");
	}
	if (meshRetry || meshEvidence) {
		const [tool] = casePreparationTools(workflow.preparation);
		const started = await tool.execute("prepare-rod-mesh-feedback", { action: "start" }, undefined, undefined, undefined as never);
		assert.equal(started.details.stage, "setup_review");
		await workflow.act({ kind: "prepare", revision: ready.draft.revision, specHash: fingerprint });
		const failed = workflow.preparation.status()!;
		assert.equal(failed.meshFailure?.sourceSha256, sourceSha);
		if (meshEvidence) {
			assert.equal(failed.stage, "mesh_repair_review", JSON.stringify(failed));
			assert.equal(failed.meshFailure.phase, "mesh-check");
			assert.ok(failed.meshRepair?.sizing, "A native located bad set supports one bounded sizing experiment.");
			const copper = failed.meshFailure.checks?.regions.find(region => region.name === "copper");
			assert.equal(copper?.checks?.jsonParsed, true, JSON.stringify(failed));
			assert.equal(copper.sourceCadPattern, "ROD_CU");
			const located = copper.sets.find(set => set.geometry);
			assert.ok(located, JSON.stringify(copper.sets));
			assert.ok(located.geometry!.boundsMm.max[2] <= 10.001);
			if (analysisFlow) {
				const status = (await workflow.view()).analysis;
				assert.equal(status?.stage, "awaiting_mesh_retry");
				const quality = status.diagnostics?.find(item => item.kind === "mesh-quality");
				assert.ok(quality?.caseId && failed.meshFailure.caseDirectory === `cases/${quality.caseId}`);
				assert.ok(quality.evidence.some(line => line.includes("copper") && line.includes("ROD_CU") &&
					line.includes(located.name) && line.includes(JSON.stringify(located.geometry!.boundsMm))));
				assert.equal(quality.retryId, failed.meshRepair.id);
			}
			assert.equal(starts, 0);
			console.log(`ok  Native checkMesh locates ${located.name} in copper (${located.count} ${located.kind}s); ${JSON.stringify(located.geometry!.boundsMm)} mm; native sizing approval pending`);
			if (meshRepair) {
				const failedExecution = (await workflow.view()).execution!;
				const approval = { kind: "case-preparation-approve-mesh", revision: ready.draft.revision, specHash: fingerprint, id: failed.meshRepair.id } as const;
				await assert.rejects(workflow.act({ ...approval, sizingScale: 0.1 }), /multiplier/);
				await workflow.act({ ...approval, sizingScale: 1 });
				const result = workflow.preparation.status()!;
				assert.ok(result.meshComparison?.after?.quality, JSON.stringify(result));
				const accepted = result.meshComparison.after.checkMeshPassed;
				assert.equal(result.stage, accepted ? "mesh_ready" : "blocked", JSON.stringify(result));
				assert.equal(result.meshComparison.outcome, accepted ? "passed" : "failed");
				assert.equal(result.meshComparison.before?.quality?.passed, false);
				assert.equal(result.meshComparison.after.quality.passed, accepted);
				assert.ok(result.meshComparison.after.quality.regions.every(region => region.cells! > 0));
				assert.ok(result.meshComparison.after.conformalInterfaces?.every(link => link.faces > 0));
				assert.equal(result.meshComparison.failedAttemptId, failedExecution.attemptId);
				assert.notEqual(result.meshComparison.retryAttemptId, failedExecution.attemptId);
				if (!accepted) assert.equal(result.case, undefined, "A fresh mesh with any remaining strict failure is blocked.");
				assert.equal(result.meshComparison.rollback.mesh.refinementZones, undefined);
				const archive = join(projectDir, ".thermal/simulation-workflow", taskId, "attempts", `${failedExecution.attemptId}.json`);
				assert.equal(JSON.parse(readFileSync(archive, "utf8")).stage, "failed");
				assert.equal(JSON.parse(readFileSync(join(projectDir, failed.meshFailure.caseDirectory!, ".thermal/mesh.json"), "utf8")).checkMeshPassed, false);
				assert.equal(digest(selected.projectFile), sourceSha);
				assert.equal(starts, 0);
				writeFileSync(join(scratch, "mesh-repair-comparison.json"), JSON.stringify(result.meshComparison, null, 2));
				console.log("ok  Native failed mesh → reviewed local sizing → new measured mesh; strict result controls gate, original Case and failed attempt retained; zero solver starts", JSON.stringify(result.meshComparison));
			}
			return;
		}
		assert.equal(failed.stage, "mesh_repair_review", JSON.stringify(failed));
		assert.equal(checkpoint, undefined);
		assert.deepEqual(failed.meshRepair?.targets?.map(item => item.region), ["copper", "brass"]);
		const pendingAnalysis = analysisFlow ? (await workflow.view()).analysis : undefined;
		if (analysisFlow) {
			assert.equal(pendingAnalysis?.stage, "awaiting_mesh_retry");
			assert.ok(pendingAnalysis.diagnostics?.some(item => item.phase === failed.meshFailure?.phase &&
				item.retryId === failed.meshRepair?.id && item.sourceSha256 === sourceSha && item.nextAction.includes("Gmsh") &&
				item.evidence.some(line => line.includes("copper") && line.includes("ROD_CU"))), JSON.stringify(pendingAnalysis.diagnostics));
		}
		const approval = { kind: "case-preparation-approve-mesh", revision: ready.draft.revision, specHash: fingerprint, id: failed.meshRepair!.id } as const;
		await workflow.act(approval);
		const repaired = workflow.preparation.status()!;
		assert.equal(repaired.stage, "mesh_ready", JSON.stringify(repaired));
		assert.ok(repaired.case);
		assert.notEqual(repaired.case.attemptId, failed.meshRepair!.failedAttemptId);
		assert.deepEqual(checkpoint, { ...rod, mesh: { ...rod.mesh, mesher: "gmsh" } });
		assert.equal(digest(selected.projectFile), sourceSha);
		await assert.rejects(workflow.act(approval), /settings changed/);
		assert.equal((await workflow.preparation.resume())?.case?.attemptId, repaired.case.attemptId);
		if (analysisFlow) {
			const status = (await workflow.view()).analysis;
			assert.equal(status?.stage, "awaiting_solver");
			assert.equal(status.attemptId, repaired.case.attemptId);
			assert.deepEqual(status.diagnostics, pendingAnalysis?.diagnostics);
		}
		assert.equal(starts, 0);
		console.log(`ok  Actual box grid rejected both curved CAD regions. One native approval changed only mesh.mesher and checked a new Gmsh Case, with zero solver starts.`);
		return;
	}
	if (prepareOnly) {
		const [tool] = casePreparationTools(workflow.preparation);
		const started = await tool.execute("prepare-rod", { action: "start" }, undefined, undefined, undefined as never);
		assert.equal(started.details.stage, "setup_review", JSON.stringify(started.details));
		assert.equal((await workflow.view()).execution, undefined);
		const reopened = new ConversationSimulation(state, taskId, attachments, engine, true, progress => { phases.add(progress.phase); });
		assert.equal((await reopened.preparation.resume())?.stage, "setup_review");
		const approval = { kind: "prepare", revision: ready.draft.revision, specHash: fingerprint } as const;
		await reopened.act(approval);
		const meshIdentity = reopened.modelReview.view()!.identity;
		const acceptedAttempt = reopened.execution.modelWindowRecord()!.attemptId;
		await assert.rejects(reopened.modelReview.assertReady(acceptedAttempt), /mesh/);
		await reopened.modelReview.confirm(meshIdentity, "mesh");
		await reopened.modelReview.assertReady(acceptedAttempt);
		const checked = reopened.preparation.status()!;
		assert.equal(checked.stage, "mesh_ready", JSON.stringify(checked));
		assert.ok(checked.case);
		const directory = await reopened.preparation.checkedFolder(checked.id);
		assert.equal(directory, join(projectDir, checked.case.directory));
		await reopened.act(approval);
		assert.equal(reopened.preparation.status()?.case?.attemptId, checked.case.attemptId);
		const recordFile = join(projectDir, ".thermal", "simulation-workflow", taskId, "case-preparation.json");
		const saved = JSON.parse(readFileSync(recordFile, "utf8"));
		writeFileSync(recordFile, JSON.stringify({ ...saved, stage: "preparing_case", case: undefined }));
		const recovered = new ConversationSimulation(state, taskId, attachments, engine, true);
		assert.deepEqual((await recovered.preparation.resume())?.case, checked.case);
		const controlDict = join(directory, "system", "controlDict");
		const dict = readFileSync(controlDict);
		writeFileSync(controlDict, Buffer.concat([dict, Buffer.from("\n")]));
		await assert.rejects(recovered.preparation.checkedFolder(checked.id), /changed after mesh verification/);
		writeFileSync(controlDict, dict);
		console.log("ok  Actual Case tool, one native setup approval, durable checked delivery, duplicate approval and recovery without a new Case; changed inputs rejected");
	} else {
		await workflow.act({ kind: "prepare", revision: ready.draft.revision, specHash: fingerprint });
	}
	const prepared = (await workflow.view()).execution;
	assert.ok(prepared);
	assert.equal(prepared.stage, "mesh_ready", prepared.message);
	assert.equal(starts, 0);
	assert.equal(existsSync(calibration), false);
	assert.ok(prepared.mesh?.checkMeshPassed);
	if (transient) assert.ok((prepared.estimate?.transient?.minimumSteps ?? 0) >= 200);
	if (analysisFlow) {
		const meshApproval = (await workflow.view()).analysis;
		assert.equal(meshApproval?.id, analysisId);
		assert.equal(meshApproval?.stage, "awaiting_solver");
		assert.equal(meshApproval?.attemptId, prepared.attemptId);
		await assert.rejects(runChatReport(workflow, "/report"), /pass verification/);
		assert.deepEqual(reports.list(), []);
	}
	const link = prepared.mesh.conformalInterfaces?.find(item => item.regions.includes("copper") && item.regions.includes("brass"));
	assert.ok(link && link.faces > 0, "Each declared interface must have verified oriented faces");
	assert.ok(phases.has("mesh-partition") && phases.has("mesh-convert") && phases.has("mesh-check") && phases.has("mesh-conformity"));
	console.log(`ok  STEP SHA-256 ${sourceSha}; ${prepared.mesh.cells} cells, ${link.faces} shared faces, checkMesh passed with zero solver starts`);
	if (prepareOnly) return;

	authorized = true;
	const startAction = { kind: "start" as const, revision: ready.draft.revision, specHash: fingerprint, attemptId: prepared.attemptId };
	await assert.rejects(workflow.act(startAction), /mesh/);
	await workflow.modelReview.confirm(workflow.modelReview.view()!.identity, "mesh");
	await workflow.act(startAction);
	const started = (await workflow.view()).execution;
	assert.ok(started);
	assert.equal(started.stage, "running", started.message);
	assert.ok(started.run);
	await assert.rejects(workflow.act(startAction), /no longer refers/);
	const savedStatus = await engine.waitForRun(started.run.runId);
	if (transient) assert.deepEqual(savedStatus.transient, { timeS: 0.2, endTimeS: 0.2 });
	if (analysisFlow) {
		savePlan(10);
		savePlan(9, new PlanStore(projectDir, "other-task"));
		const openedEngine = Object.assign(Object.create(engine), { caseDirOf: (id: string) => engine.caseDirOf(id) });
		const acceptance = await runAcceptance(openedEngine, state, started.run.runId, taskId);
		assert.equal(acceptance?.overall, "accepted");
		await assert.rejects(runAcceptance(openedEngine, state, started.run.runId, "other-task"), /no bound analysis plan/);
	}
	const reopenedEngine = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0 });
	const reopenedWorkflow = openWorkflow(reopenedEngine, new AttachmentStore(projectDir, taskId));
	if (analysisFlow) {
		await reopenedWorkflow.preparation.resume();
		await reopenedWorkflow.analysis.resume();
		const verified = (await reopenedWorkflow.view()).analysis;
		assert.equal(verified?.stage, "verified", JSON.stringify(verified));
		assert.equal(verified?.id, analysisId);
		assert.equal(verified?.runId, started.run.runId);
		assert.equal(verified?.reportId, undefined);
		await delay(1000);
		assert.deepEqual(reports.list(), []);
		console.log("ok  The approved run reopens as verified without publishing a report automatically");

		const entry = await runChatReport(reopenedWorkflow, "/report");
		const complete = (await reopenedWorkflow.view()).analysis;
		assert.equal(complete?.stage, "reported", JSON.stringify(complete));
		assert.equal(complete?.reportId, entry.id);
		const source = reopenedWorkflow.execution.verifiedReportSource(started.attemptId, fingerprint);
		const data = reports.read(entry.id);
		assert.deepEqual(data.scope, { kind: "run", runId: started.run.runId });
		assert.deepEqual(data.provenance.workflow, { analysisId, ...source });
		assert.equal(data.mesh?.checkMeshPassed, true);
		assert.equal(data.solution?.state, "converged");
		assert.equal(data.acceptance?.planVersion, 1);
		assert.equal(data.acceptance?.overall, "accepted");
		if (transient) assert.ok(data.results.some(metric => metric.key.startsWith("peakTemperature")));
		assert.match(readFileSync(entry.html, "utf8"), new RegExp(source.savedRunSha256));
		const reopenedReport = openWorkflow(reopenedEngine, new AttachmentStore(projectDir, taskId));
		await reopenedReport.preparation.resume();
		await reopenedReport.analysis.resume();
		assert.equal((await reopenedReport.view()).analysis?.reportId, entry.id);
		assert.equal((await runChatReport(reopenedReport, `/report ${started.run.runId}`)).id, entry.id);
		assert.deepEqual(reports.list().map(report => report.id), [entry.id]);
		console.log("ok  Explicit chat /report publishes one bound report and reuses it across reopening");
	}
	const reopened = (await reopenedWorkflow.view()).execution;
	assert.ok(reopened);
	assert.equal(reopened.stage, "verified", JSON.stringify(reopened.verification ?? reopened.message));
	assert.equal(reopened.run?.runId, started.run.runId);
	const maximum = reopened.metrics?.find(metric => metric.metric === "maxTemperature");
	assert.ok(maximum);
	const predicted = 20 + 200_000 * (0.01 / 388 + 0.01 / 109 + 1e-5);
	if (!transient) assert.ok(Math.abs(maximum.value - predicted) / (predicted - 20) < 0.01, `Measured ${maximum.value} °C, predicted ${predicted} °C`);
	assert.equal(starts, 1);
	assert.equal(digest("cad/rod.step"), sourceSha);
	assert.equal(digest(selected.projectFile), sourceSha);
	console.log(transient ? `ok  Native transient reached ${reopened.run.transient?.timeS} s with a verified energy balance and one solver start.`
		: `ok  One native solve, reopened saved result verified after ${reopened.run.iteration} iterations. Maximum ${maximum.value} °C (series resistance ${predicted.toFixed(3)} °C)`);

	const overlap = structuredClone(rod);
	assert.equal(overlap.geometry.kind, "cad");
	overlap.geometry.file = "cad/overlap.step";
	overlap.geometry.bodies[0].cadName = "BLOCK_A";
	overlap.geometry.bodies[1].cadName = "BLOCK_B";
	overlap.mesh.mesher = "auto";
	const overlapSha = digest(overlap.geometry.file);
	const blocked = new TaskSimulationExecution({ projectDir, taskId: "overlap", engine,
		readSetup: () => ({ fingerprint, spec: overlap, cadSha256: overlapSha }) });
	const failed = await blocked.prepare(fingerprint);
	assert.equal(failed.stage, "failed", failed.message);
	assert.match(failed.message, /overlap by 125 mm³/);
	await assert.rejects(blocked.start(failed.attemptId, fingerprint), /no longer refers/);
	assert.equal(starts, 1);
	assert.equal(digest(overlap.geometry.file), overlapSha);
	console.log("ok  Actual 125 mm³ cross-material overlap blocked before launch");
	if (analysisFlow) {
		state.restoreDraft({ ...rod, title: "Rod setup revision after the original solve" });
		assert.equal((await reopenedWorkflow.view()).analysis?.stage, "stale");
		await assert.rejects(runChatReport(reopenedWorkflow, "/report"), /pass verification/);
		assert.equal(reports.list().length, 1);
	}
}
