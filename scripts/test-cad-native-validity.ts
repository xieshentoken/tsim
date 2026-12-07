/** Real OCCT/Gmsh curved STEP diagnostic and scoped pcurve candidate, no solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { Value } from "typebox/value";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import type { ConversationSimulation as ConversationSimulationType } from "../src/app/main/simulation-workflow/host.ts";
import { CadRepairStore } from "../src/app/main/simulation-workflow/cad-repair-store.ts";
import { parseCadValidity } from "../src/engine/cad/cad-validity.ts";
import { parseProtectionManifest } from "../src/engine/cad/reconstruction.ts";
import { parseCadRepair, type PcurveRepairJob } from "../src/engine/cad/pcurve-repair.ts";
import { ProjectGeometryDiagnostics, type CadValidityEvidence, type ProjectGeometryEvidence } from "../src/engine/cad/project-diagnostics.ts";
import { GeometryWorker, GeometryWorkerError } from "../src/engine/cad/worker.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { EnvScriptRuntime, findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import type { CadRepairPlan } from "../src/app/shared/cad-workflow.ts";
import type { CadPcurveTrialReceipt } from "../src/app/shared/cad-pcurve-trial.ts";
import type { CadPcurveFitResult } from "../src/app/shared/cad-pcurve-fit.ts";
import type { CasePreparationReceipt } from "../src/app/shared/case-preparation.ts";
import type { LocalBoundaryEvidence } from "../src/engine/cad/local-boundary.ts";
import type { SimulationSpec, SolidMaterial } from "../src/spec/schema.ts";
import type { PcurveFitSelection } from "../src/engine/cad/pcurve-fit.ts";
import { previewCadHealing } from "../src/app/main/simulation-workflow/cad-healing-preview.ts";

const notebookLoader = registerHooks({ load(url, context, nextLoad) {
	if (url.endsWith(".ipynb")) return { format: "module", source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};`, shortCircuit: true };
	return nextLoad(url, context);
} });
const { ConversationSimulation } = await import("../src/app/main/simulation-workflow/host.ts");
notebookLoader.deregister();

const root = resolve(import.meta.dirname, "..");
const gmshEnv = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(process.env.THERMAL_OCP_PYTHON_DIR, "Use an isolated OCP 8 site-packages for this native test.");
const work = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cad-validity-")));
const project = join(work, "project");
mkdirSync(project);
const workDir = join(project, ".thermal", "geometry");
const repairDir = join(workDir, "geometry-repairs");
const evidenceDir = join(workDir, "evidence");
const worker = new GeometryWorker(gmshEnv);
const diagnostics = new ProjectGeometryDiagnostics({ projectDir: project, workDir, worker });
const file = "curved-source.step";
const sha = (path: string) => createHash("sha256").update(readFileSync(join(project, path))).digest("hex");
const fitTargets = process.argv.some(option => /^--fit-target(?:-single|-partial)?$/.test(option));

function fixture(path: string, ...args: string[]) {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv,
		'import runpy,sys,os; sys.path.extend([os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]); script=sys.argv.pop(1); runpy.run_path(script, run_name="__main__")',
		join(root, "src/engine/cad"), join(root, "scripts/dev/pcurve-repair-fixture.py"), join(project, path), ...args],
		{ env: process.env, stdio: "pipe" });
}
function saved(path: string): unknown { return JSON.parse(readFileSync(join(project, path), "utf8")); }

async function exerciseFitTargets(call: (input: Record<string, unknown>) => Promise<unknown>,
	workflow: ConversationSimulationType, pcurveFit: PcurveFitSelection, partial: boolean,
	history: { attachments: AttachmentStore; projectDir: string; taskId: string; session: SessionManager }) {
	type FitResponse = { status: string; proposalEligible: boolean; pcurveFit: CadPcurveFitResult; problems?: string[] };
	const diagnose = (target: PcurveFitSelection["target"]) =>
		call({ action: "diagnose_pcurve_fit", pcurveFit: { ...pcurveFit, target } }) as Promise<FitResponse>;
	const baseline = await diagnose({ mode: "default" });
	assert.equal(baseline.status, "fit_diagnostic", JSON.stringify(baseline));
	assert.equal(baseline.proposalEligible, false);
	const sides = baseline.pcurveFit.receipt.report.sides;
	assert.ok(sides.every(side => side.fit === "failed" && side.reason === "above_target" && side.best &&
		side.targetMm! < side.best.maxDeviationMm && side.best.maxDeviationMm < side.toleranceMm!));
	assert.ok(sides.every(side => side.best?.pointMm.length === 3 && Number.isFinite(side.best.parameter)));
	assert.equal(workflow.cad.view(), undefined);
	const limit = sides[0]!.toleranceMm!;
	const invalid = await diagnose({ mode: "explicit", targetMm: limit });
	assert.equal(invalid.status, "blocked");
	assert.match(invalid.problems![0]!, /below the original native edge tolerance/);
	const badSide = await call({ action: "diagnose_pcurve_fit", pcurveFit: { ...pcurveFit, faceIndices: [999] } }) as FitResponse;
	assert.equal(badSide.status, "blocked");
	const auto = await diagnose({ mode: "auto" });
	assert.equal(auto.status, "fit_diagnostic", JSON.stringify(auto));
	assert.notEqual(auto.pcurveFit.receiptSha256, baseline.pcurveFit.receiptSha256);
	const report = auto.pcurveFit.receipt.report;
	assert.deepEqual(report.sides.map(side => side.best), sides.map(side => side.best));
	assert.ok(report.sides.every(side => side.fit === "fitted" && side.fittedMm! < side.targetMm! && side.targetMm! < side.toleranceMm!));
	assert.equal(report.native?.exact, !partial);
	assert.equal(report.readback?.exact, !partial, JSON.stringify(report));
	assert.ok(report.sides.every(side => side.readback?.passed), JSON.stringify(report));
	assert.equal(auto.proposalEligible, !partial);
	assert.deepEqual(await diagnose({ mode: "auto" }), auto);
	assert.deepEqual((await call({ action: "repair_status", file: undefined }) as FitResponse).pcurveFit, auto.pcurveFit);
	const { sourceSha256, probeEvidenceId, cadValidityEvidenceId, bodyIndex, edgeIndex, faceIndices } = pcurveFit;
	const request = { action: "propose_repair", repair: { strategy: "edge-surface-reconstruction", sourceSha256, probeEvidenceId,
		cadValidityEvidenceId, bodyIndices: [bodyIndex], pcurveFitReceiptSha256: auto.pcurveFit.receiptSha256,
		...(faceIndices.length === 2 ? { deriveProtection: "preserve-paired-guide", pairedEdgeIndex: edgeIndex }
			: { deriveProtection: "preserve-original-geometry" }),
		description: "Reconstruct only the validated trim scope on the original guide.",
	} };
	if (partial) {
		const refused = await call(request) as FitResponse;
		assert.equal(refused.status, "blocked");
		assert.equal(workflow.cad.view(), undefined);
		console.log("PASS bounded fitting and both STEP trim readbacks retained when whole-solid validity blocks approval.");
		return;
	}
	const explicit = await diagnose({ mode: "explicit", targetMm: limit / 2 });
	assert.equal(explicit.proposalEligible, true, JSON.stringify(explicit));
	assert.ok(explicit.pcurveFit.receipt.report.sides.every(side => side.targetMm === limit / 2));
	const wrongBody = await call({ ...request, repair: { ...request.repair, bodyIndices: [1] } }) as FitResponse;
	assert.equal(wrongBody.status, "blocked");
	const oldTarget = await call({ ...request, repair: { ...request.repair,
		pcurveFitReceiptSha256: baseline.pcurveFit.receiptSha256 } }) as FitResponse;
	assert.equal(oldTarget.status, "blocked");
	const proposal = await call(request) as { status: string };
	assert.equal(proposal.status, "repair_review", JSON.stringify(proposal));
	let plan = workflow.cad.view()?.plan;
	assert.ok(plan?.strategy === "edge-surface-reconstruction" && plan.pcurveFit && plan.generatedProtection);
	assert.equal(plan.pcurveFit.receiptSha256, auto.pcurveFit.receiptSha256);
	if (faceIndices.length === 2) {
		const stored = new CadRepairStore(history.projectDir, history.taskId);
		const manifest = join(work, "fit-target-history.json");
		const bytes = JSON.stringify({ schemaVersion: 1, sourceSha256, bodyIndices: [bodyIndex], protection: plan.protection });
		writeFileSync(manifest, bytes);
		const { attachments, errors } = await history.attachments.import([manifest]);
		assert.deepEqual(errors, []);
		const attachment = attachments.find(item => item.name === "fit-target-history.json");
		assert.ok(attachment);
		history.attachments.markSent([attachment.id]);
		const reference = { id: attachment.id, name: attachment.name, sha256: createHash("sha256").update(bytes).digest("hex") };
		const prior = { ...plan, pcurveFit: undefined, generatedProtection: undefined, protectionAttachment: reference };
		stored.saveDismissed({ version: 1, taskId: history.taskId, stage: "blocked", plan: prior });
		workflow.cad.cancel(plan.id);
		const locked = await call(request) as FitResponse;
		assert.equal(locked.status, "blocked");
		assert.match(locked.problems![0]!, /earlier protected edge or face/);
		const text = `仅允许改写 P000 E${edgeIndex} 在 F${faceIndices[0]}/F${faceIndices[1]} 上的两条参数曲线；三维导向边、支撑面、端点、公差和其他保护不变。`;
		const userMessageId = history.session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		const authorized = await call({ ...request, repair: { ...request.repair, pcurveException: {
			userMessageId, faceIndices, boundaryEvidenceId: pcurveFit.boundaryEvidenceId,
		} } }) as { status: string; pcurveTrial?: CadPcurveTrialReceipt };
		assert.equal(authorized.status, "repair_review", JSON.stringify(authorized));
		assert.deepEqual(authorized.pcurveTrial?.fitPlan, plan.pcurveFit.settings);
		assert.deepEqual(authorized.pcurveTrial?.historicalProtections, [{ planId: prior.id, sha256: reference.sha256 }]);
		plan = workflow.cad.view()?.plan;
		assert.ok(plan?.strategy === "edge-surface-reconstruction" && plan.pcurveFit && plan.pcurveException);
	}
	assert.equal(workflow.cad.view()?.candidate, undefined);
	await workflow.actCad({ kind: "cad-create-candidate", planId: plan.id });
	const review = workflow.cad.view();
	assert.equal(review?.stage, "candidate", JSON.stringify(review));
	assert.ok(review.candidate?.schemaVersion === 4);
	const { operation, verification } = review.candidate;
	assert.deepEqual(operation.pcurveFit, plan.pcurveFit.settings);
	assert.equal(verification.nativeExact, true);
	assert.equal(verification.stepReadbackExact, true);
	assert.equal(verification.toleranceIncrease, false);
	assert.equal(verification.stepPreservation.removedRecordCount, faceIndices.length);
	assert.deepEqual(verification.exteriorGuideTrims?.rows.map(row => row.binding.targetFaceIndex), faceIndices);
	assert.ok(verification.exteriorGuideTrims?.rows.every(row => row.preserved3dGuide && row.preservedSupports && row.preservedVertices &&
		row.preservedOtherTrims && row.preservedMaterial && row.readbackResidualMm <= row.sourceToleranceMm));
	console.log(`PASS ${faceIndices.length}-side original-guide STEP repair with bounded target, GUI approval and exact independent readback.`);
	console.log(JSON.stringify({ default: sides.map(side => ({ goal: side.targetMm, best: side.best })),
		adjusted: report.sides.map(side => ({ goal: side.targetMm, best: side.best, readback: side.readback })) }));
}

try {
	if (fitTargets || process.argv.includes("--paired-case") || process.argv.includes("--pcurve-exception") || process.argv.includes("--paired-partial")) await testApplicationRouting(true);
	else {
	fixture(file);
	const sourceSha256 = sha(file);
	const overlap = {
		bodyIndices: [1, 0], rayBodyIndices: [0, 1], axis: "x",
		boundsMm: { min: [0, 0, 0], max: [1, 1, 1] },
		minPenetrationMm: 0.00005, maxPenetrationMm: 0.0002,
		rays: [{ pointMm: [.5, .5, .5], halfLengthMm: .01 }],
	};
	const point = { bodyIndices: [0, 1], pointMm: [.5, .5, .5], states: ["inside", "inside"], candidateStates: ["outside", "inside"] };
	const referenceGap = {
		bodyIndices: [0, 1], axis: "x", authorityBodyIndex: 1, authoritativeFaceIndex: 2, conflictingFaceIndex: 3,
		minSeparationMm: .0001, maxSeparationMm: .0001,
		rays: [{ pointMm: [1, .5, .5], halfLengthMm: .01, sourceCrossingsMm: { other: 1, authority: 1.0001, conflict: .9999 } }],
		junction: {
			approach: { pointMm: [1, .25, .5], halfLengthMm: .01, sourceCrossingsMm: { other: 1, authority: .99995, conflict: .9999 } },
			zero: { pointMm: [1, .5, .5], halfLengthMm: .01, sourceCrossingsMm: { other: 1, authority: 1, conflict: .9999 } },
			departure: { pointMm: [1, .75, .5], halfLengthMm: .01, sourceCrossingsMm: { other: 1, authority: 1.0001, conflict: .9999 } },
			nearZero: { pointMm: [1, .500001, .5], halfLengthMm: .01, sourceCrossingsMm: { other: 1, authority: 1.0000000014, conflict: .9999 } },
		},
	};
	const manifest = { schemaVersion: 1, sourceSha256, bodyIndices: [0, 1],
		protection: { overlapWindows: [overlap], occupancy: [point], referenceGaps: [referenceGap] },
	};
	assert.deepEqual(parseProtectionManifest(manifest, sourceSha256, [0, 1]), manifest.protection);
	for (const denied of [{ ...point, pointMm: [1.5, .5, .5] }, { ...point, candidateStates: ["inside", "outside"] }]) {
		assert.throws(() => parseProtectionManifest({ ...manifest,
			protection: { ...manifest.protection, occupancy: [denied] },
		}, sourceSha256, [0, 1]), /valid millimetre observations/);
	}
	for (const denied of [
		{ ...referenceGap, authorityBodyIndex: 3 },
		{ ...referenceGap, conflictingFaceIndex: referenceGap.authoritativeFaceIndex },
		{ ...referenceGap, junction: { ...referenceGap.junction, zero: referenceGap.junction.departure } },
		{ ...referenceGap, rays: [{ ...referenceGap.rays[0], sourceCrossingsMm: { other: 1, authority: .9999, conflict: 1.0001 } }] },
	]) {
		assert.throws(() => parseProtectionManifest({ ...manifest,
			protection: { ...manifest.protection, referenceGaps: [denied] },
		}, sourceSha256, [0, 1]), /valid millimetre observations/);
	}
	const diagnosis = await diagnostics.diagnoseCadValidity({ file, sourceSha256, bodyIndices: [0, 1] });
	const invalid = diagnosis.bodies[0]!;
	const issue = invalid.faces[0]!.edges[0]!;
	assert.equal(diagnosis.coverage.complete, true);
	assert.equal(invalid.name, "Curved Control");
	assert.equal(invalid.standard, true);
	assert.equal(invalid.exact, false);
	assert.equal(invalid.policy.status, "pcurve_reprojection_possible");
	assert.equal(invalid.faces[0]!.surfaceKind, "Cylinder");
	assert.equal(issue.toleranceMm, 1e-7);
	assert.ok(Math.abs(issue.deviation!.maxDeviationMm - 1e-6) < 1e-12);
	assert.ok(issue.deviation!.supportDistanceAtWitnessMm! < 1e-12);
	assert.ok(issue.statuses.some(code => ["BRepCheck_InvalidCurveOnSurface", "curve-on-surface-tolerance-exceeded"].includes(code)));
	assert.equal(diagnosis.bodies[1]!.policy.status, "valid");
	assert.equal(parseCadValidity(saved(diagnosis.evidenceFile)).source.sha256, sourceSha256);

	await assert.rejects(diagnostics.repairOverlap({ file, sourceSha256, backend: "assembly",
		retainBodyIndex: 1, trimBodyIndex: 0, boundsMm: { min: [-4, -4, -1], max: [4, 4, 5] } }), error => {
		assert.ok(error instanceof GeometryWorkerError);
		assert.equal(error.phase, "assembly-repair-validity");
		assert.match(error.message, /No cut was run/);
		assert.equal(parseCadValidity(saved(String(error.details.cadValidityEvidenceFile))).bodies[1]!.exact, false);
		return true;
	});
	assert.deepEqual(readdirSync(repairDir), []);
	const job: PcurveRepairJob = { file, sourceSha256, cadValidityEvidenceId: diagnosis.evidenceId,
		bodyIndex: 0, boundsMm: { min: [-3.1, -3.1, -.1], max: [3.1, 3.1, 4.1] } };
	await assert.rejects(diagnostics.repairPcurves({ ...job, sourceSha256: "0".repeat(64) }), /changed since/);
	await assert.rejects(diagnostics.repairPcurves({ ...job, bodyIndex: 1 }), /does not qualify/);
	await assert.rejects(diagnostics.repairPcurves({ ...job, boundsMm: { ...job.boundsMm, max: [2.9, 3.1, 4.1] } }), /outside.*authorized repair bounds/);

	const aborted = new AbortController();
	await assert.rejects(diagnostics.repairPcurves(job, { signal: aborted.signal, onProgress(event) {
		if (event.phase === "pcurve-repair-export") aborted.abort();
	} }), error => error instanceof GeometryWorkerError && error.code === "aborted");
	await assert.rejects(diagnostics.diagnoseCadValidity({ file, sourceSha256, bodyIndices: [0] }, { timeoutMs: 1 }),
		error => error instanceof GeometryWorkerError && error.code === "timeout");
	assert.equal(readdirSync(evidenceDir).length, 2);
	assert.deepEqual(readdirSync(repairDir), []);

	const result = await diagnostics.repairPcurves(job);
	assert.equal(result.schemaVersion, 3);
	assert.equal(result.bodyMapping.length, 2);
	assert.equal(result.verification.reprojected[0]?.deviationAfterMm, 0);
	assert.equal(result.verification.exchangeBooleanChecks, 4);
	assert.equal(result.bodyMapping[1]?.sourceFingerprint, result.bodyMapping[1]?.candidateFingerprint);
	assert.equal(sha(file), sourceSha256);
	assert.equal(sha(result.outputFile), result.outputSha256);
	assert.equal(parseCadRepair(saved(result.metadataFile)).schemaVersion, 3);
	const readback = await diagnostics.diagnoseCadValidity({
		file: result.outputFile, sourceSha256: result.outputSha256, bodyIndices: [0, 1],
	});
	assert.ok(readback.bodies.every(body => body.standard && body.exact));
	writeFileSync(join(project, file), Buffer.concat([readFileSync(join(project, file)), Buffer.from("\n")]));
	await assert.rejects(diagnostics.repairPcurves({ ...job, sourceSha256: sha(file) }), /does not qualify/);
	const nearFile = "protected-near.step";
	fixture(nearFile, "--protected-near");
	const nearSource = sha(nearFile);
	const nearEvidence = await diagnostics.diagnoseCadValidity({ file: nearFile, sourceSha256: nearSource, bodyIndices: [0] });
	await assert.rejects(diagnostics.repairPcurves({
		...job, file: nearFile, sourceSha256: nearSource, cadValidityEvidenceId: nearEvidence.evidenceId,
	}), /potential inter-body contact/);
	assert.equal(readdirSync(repairDir).length, 1);
	console.log("Native CAD diagnostic and pcurve candidate passed real curved STEP, scoped protection, cancellation, timeout and source binding.");
	await testApplicationRouting();
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}

/** Same engine façade, workflow and registered tools as the desktop host, with an offline model session. */
async function testApplicationRouting(paired = false) {
	const withException = process.argv.includes("--pcurve-exception");
	const partial = process.argv.includes("--paired-partial") || process.argv.includes("--fit-target-partial");
	const single = process.argv.includes("--fit-target-single");
	const home = { ...homeLayout(join(work, "router-home")), runtime: join(root, ".thermal-home/runtime") };
	ensureHome(home);
	const env = childEnv(home);
	const foam = process.env.THERMAL_OPENFOAM_ENV ? new EnvScriptRuntime(process.env.THERMAL_OPENFOAM_ENV, env) : findRuntime(home);
	assert.ok(foam, "The native routing regression requires OpenFOAM.");
	const commands: string[] = [];
	const runtime: RuntimeAdapter = {
		description: foam.description,
		run(command, options) {
			assert.match(command, /^(gmshToFoam|splitMeshRegions|checkMesh|blockMesh)\b/);
			commands.push(command);
			return foam.run(command, options);
		},
		start() { throw new Error("CAD preparation must not start a solver."); },
	};
	const projectDir = join(work, "engine-routing");
	mkdirSync(projectDir);
	const openfoam = new LocalEngine({ projectDir, runtime, geometry: new GeometryWorker(gmshEnv, { env }), calibrate: false, localModelBytes: async () => 0 });
	const calculix = new CalculixEngine({ projectDir, timing: () => openfoam.timing(), machine: () => openfoam.machine() });
	const engines = new Engines(projectDir, openfoam, calculix);
	const state = new ProjectState(projectDir, "v2512");
	const taskId = "engine-routing-task";
	const attachments = new AttachmentStore(projectDir, taskId);
	let checkpoint: Record<string, unknown> | undefined;
	const phases = new Set<string>();
	const workflow = new ConversationSimulation(state, taskId, attachments, engines, true,
		progress => { phases.add(progress.phase); }, draft => { checkpoint = structuredClone(draft); });

	const source = "routing-source.step";
	fixture(source, ...(paired ? [partial ? "--paired-partial" : "--paired"] : []),
		...(fitTargets ? ["--fit-target"] : []), ...(single ? ["--fit-target-single"] : []));
	const report = join(work, "conditions.txt");
	writeFileSync(report, "Bath temperature: 25 °C\n");
	const imported = await attachments.import([join(project, source), report]);
	assert.deepEqual(imported.errors, []);
	const [step, conditions] = imported.attachments;
	assert.ok(step && conditions);
	attachments.markSent([step.id, conditions.id]);
	const draft = await workflow.store.update({ revision: 0, title: "Native routing fixture", fields: [{
		key: "bath", label: "Bath temperature",
		candidates: [{ kind: "measured", value: 25, unit: "°C", citation: {
			attachmentId: conditions.id, locator: { kind: "line", line: 1 }, quote: "Bath temperature: 25 °C",
		} }],
	}] });
	await workflow.act({ kind: "select-model", revision: draft.revision, attachmentId: step.id });
	const model = await workflow.store.verifyModel();
	const hash = sha(source);
	assert.equal(model.sha256, hash);

	const sessionManager = SessionManager.inMemory(projectDir);
	const agent = await createThermalAgent({
		state, engine: engines, cadWorkflow: workflow.cad, workflowDraft: workflow.store,
		sessionManager,
		casePreparation: workflow.preparation,
		projectDir, agentDir: home.agent, skillsDir: join(root, "skills"), runtimeVersion: "v2512",
		ui: { async reviewSpec() { throw new Error("No solver approval expected."); },
			async chooseMesh() { throw new Error("No solver approval expected."); }, async showView() {} },
	});
	try {
		const runner = agent.session.extensionRunner;
		assert.ok(runner);
		async function call(name: string, input: Record<string, unknown>) {
			const tool = agent.session.getToolDefinition(name);
			assert.ok(tool, `Missing registered tool ${name}`);
			assert.ok(Value.Check(tool.parameters, input), `Invalid invocation of ${name}`);
			const toolCallId = `routing-${name}`;
			const gate = await runner!.emitToolCall({ type: "tool_call", toolCallId, toolName: name, input });
			assert.equal(gate?.block, undefined, gate?.reason ?? "Tool should be allowed.");
			return (await tool.execute(toolCallId, input, undefined, undefined, runner!.createToolContext(toolCallId, undefined))).details;
		}
		const probe = await call("probe_geometry", { file: model.projectFile }) as ProjectGeometryEvidence;
		const diagnose = { action: "diagnose_validity", file: model.projectFile };
		const diagnosisInput = { ...diagnose, validity: { sourceSha256: hash, bodyIndices: [0, 1] } };
		const missingInput = await call("prepare_conformal_mesh", diagnose) as { status: string; problems: string[] };
		assert.equal(missingInput.status, "blocked");
		assert.match(missingInput.problems.join(" "), /needs the STEP hash and selected body indices/);

		// The real app engine provides the optional capability. Shadow it only for the unavailable-engine negative control.
		Object.defineProperty(engines, "diagnoseCadValidity", { configurable: true, value: undefined });
		try {
			const unavailable = await call("prepare_conformal_mesh", diagnosisInput) as { status: string; problems: string[] };
			assert.equal(unavailable.status, "blocked");
			assert.deepEqual(unavailable.problems, ["Native CAD validity diagnosis is unavailable in this engine."]);
		} finally { Reflect.deleteProperty(engines, "diagnoseCadValidity"); }

		const verdict = await call("prepare_conformal_mesh", diagnosisInput) as CadValidityEvidence & { status: string };
		assert.equal(verdict.status, "blocked");
		assert.ok(verdict.evidenceId, JSON.stringify(verdict));
		assert.equal(verdict.source.sha256, hash);
		if (!paired) {
			assert.equal(verdict.bodies[0]?.policy.status, "pcurve_reprojection_possible");
			assert.ok(Math.abs(verdict.bodies[0]!.faces[0]!.edges[0]!.deviation!.maxDeviationMm - 1e-6) < 1e-12);
		}
		assert.equal(verdict.bodies[1]?.exact, true);

		const solid = (name: string, wPerMK: number): SolidMaterial => ({
			kind: "solid", name, densityKgPerM3: 2700, specificHeatJPerKgK: 900,
			conductivity: { kind: "isotropic", wPerMK }, source: { kind: "library", libraryId: name },
		});
		const spec: SimulationSpec = {
			schemaVersion: "0.1", title: "Native routing fixture", scale: "device", runtime: { distribution: "esi", version: "v2512" },
			geometry: { kind: "cad", file: model.projectFile, format: "step", units: "mm", unitsConfirmedByUser: true,
				bodies: probe.bodies.map((body, index) => ({ id: index ? "protectedSolid" : "curved", cadName: body.cadName,
					role: "solid", material: index ? "plastic" : "metal" })) },
			materials: { metal: solid("Aluminium", 205), plastic: solid("Polycarbonate", .2) },
			heatSources: [{ id: "power", body: "curved", powerW: 1 }],
			boundaries: [
				{ id: "sink", where: { kind: "bodyExterior", body: "curved" }, condition: { kind: "fixedTemperature", temperatureC: 25 } },
				{ id: "protectedSink", where: { kind: "bodyExterior", body: "protectedSolid" }, condition: { kind: "fixedTemperature", temperatureC: 30 } },
			],
			interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
			mesh: { mesher: "gmsh", resolution: "medium", cellSizeMm: 1, maxCells: 500_000, boundaryLayers: false },
			execution: { cores: 1 }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
		};
		if (paired) {
			assert.equal(spec.geometry.kind, "cad");
			spec.geometry.bodies[1]!.role = "ignore";
			spec.boundaries = spec.boundaries.filter(row => row.id !== "protectedSink");
			state.restoreDraft(spec);
			const original = readFileSync(join(projectDir, model.projectFile));
			const edges = verdict.bodies[0]!.faces.flatMap(face => face.edges.map(edge => edge.edgeIndex));
			assert.equal(edges.length, single ? 1 : partial ? 3 : 2, JSON.stringify(verdict.bodies[0]));
			const edgeIndex = single ? edges[0] : edges.find(edge => edges.filter(value => value === edge).length === 2);
			assert.ok(edgeIndex);
			const boundary = await call("prepare_conformal_mesh", { action: "measure_boundary", file: model.projectFile,
				boundary: { sourceSha256: hash, bodyIndex: 0, edgeIndices: [edgeIndex], assessCommon: true } }) as LocalBoundaryEvidence;
			assert.equal(boundary.edges?.[0]?.pairedTrimTrialSupported, !single, JSON.stringify(boundary));
			const common = boundary.edges[0]!.commonSupport;
			assert.equal(common?.status, "measured", JSON.stringify(common));
			assert.equal(common.nearOriginal.length, 1, JSON.stringify(common));
			const faces = boundary.edges[0]!.incidentFaces.map(face => face.faceIndex).sort((a, b) => a - b) as [number, number];
			if (fitTargets) {
				const faceIndices = verdict.bodies[0]!.faces.filter(face => face.edges.some(edge => edge.edgeIndex === edgeIndex))
					.map(face => face.faceIndex).sort((a, b) => a - b);
				const pcurveFit = { sourceSha256: hash, bodyIndex: 0, edgeIndex, faceIndices, probeEvidenceId: probe.evidenceId,
					cadValidityEvidenceId: verdict.evidenceId, boundaryEvidenceId: boundary.evidenceId };
				await exerciseFitTargets(input => call("prepare_conformal_mesh", { file: model.projectFile, ...input }), workflow, pcurveFit, partial,
					{ attachments, projectDir, taskId, session: sessionManager });
				assert.deepEqual(readFileSync(join(projectDir, model.projectFile)), original);
				assert.equal(checkpoint, undefined);
				assert.deepEqual(commands, []);
				return;
			}
			if (partial) {
				const hashOf = (file: string) => createHash("sha256").update(readFileSync(join(projectDir, file))).digest("hex");
				const result = await engines.measureExteriorProtection({ file: model.projectFile, sourceSha256: hash, bodyIndices: [0],
					geometryProbeEvidenceId: probe.evidenceId, cadValidityEvidenceId: verdict.evidenceId,
					evidenceHashes: { probe: hashOf(probe.evidenceFile), validity: hashOf(verdict.evidenceFile) }, pairedEdgeIndex: edgeIndex,
					locks: [{ bodyIndex: 0, edgeIndices: [edgeIndex], faceIndices: faces }],
					pcurveException: { sourceSha256: hash, bodyIndex: 0, instancePath: boundary.instancePath, edgeIndex, faceIndices: faces,
						authorizationSha256: "a".repeat(64), protectedBodyPairs: [] },
				});
				assert.equal(result.trial?.phase, "step_readback", JSON.stringify(result));
				assert.equal(result.trial.fitStarted, true);
				assert.equal(result.trial.native?.exact, false);
				assert.ok(result.trial.native?.failedFaceIndices.length);
				assert.ok(result.trial.sides.every(side => side.fit === "fitted" && side.readback?.passed), JSON.stringify(result.trial));
				assert.equal(result.trial.readback?.exact, false);
				assert.deepEqual(result.rows, [], "A partial readback must not make an approval-ready candidate.");
				assert.equal(workflow.cad.view(), undefined);
				assert.deepEqual(readFileSync(join(projectDir, model.projectFile)), original);
				console.log("PASS both scoped trims survive actual diagnostic STEP readback with unresolved whole-solid defects; no CAD review or candidate.");
				return;
			}
			const proposalRequest = { action: "propose_repair", file: model.projectFile, repair: {
				strategy: "edge-surface-reconstruction", sourceSha256: hash, probeEvidenceId: probe.evidenceId, cadValidityEvidenceId: verdict.evidenceId,
				bodyIndices: [0], deriveProtection: "preserve-paired-guide", pairedEdgeIndex: edgeIndex, description: "Keep the measured guide and both native supports.",
			} };
			const proposal = await call("prepare_conformal_mesh", proposalRequest) as { status: string; plan?: CadRepairPlan };
			assert.equal(proposal.status, "repair_review", JSON.stringify(proposal));
			let plan = workflow.cad.view()?.plan;
			assert.ok(plan?.strategy === "edge-surface-reconstruction" && plan.generatedProtection);
			assert.equal(plan.protection?.exteriorGuideTrims?.schemaVersion, 2);
			assert.equal(plan.generatedProtection.bodies[0]?.failedFacesAfter, 0);
			assert.equal(plan.generatedProtection.bodies[0]?.fits.length, 2);
			assert.equal(checkpoint, undefined);
			if (withException) {
				const cadStore = new CadRepairStore(projectDir, taskId);
				const historyFile = join(work, "historical-protection.json");
				writeFileSync(historyFile, JSON.stringify({ schemaVersion: 1, sourceSha256: hash, bodyIndices: [0], protection: plan.protection }));
				const imported = await attachments.import([historyFile]);
				assert.deepEqual(imported.errors, []);
				const history = imported.attachments.find(item => item.name === "historical-protection.json");
				assert.ok(history);
				attachments.markSent([history.id]);
				const historicalBytes = readFileSync(historyFile);
				const prior = { ...plan, generatedProtection: undefined, protectionAttachment: { id: history.id, name: history.name,
					sha256: createHash("sha256").update(historicalBytes).digest("hex") } };
				cadStore.saveDismissed({ version: 1, taskId, stage: "blocked", plan: prior });
				workflow.cad.cancel(plan.id);
				const without = await call("prepare_conformal_mesh", proposalRequest) as { status: string; problems: string[] };
				assert.equal(without.status, "blocked");
				assert.match(without.problems[0]!, /earlier protected edge or face/);
				const grant = `仅允许改写 P000 E${edgeIndex} 在 F${faces[0]}/F${faces[1]} 上的两条参数曲线；三维导向边、支撑面、端点、公差和其他保护不变。`;
				const userMessageId = sessionManager.appendMessage({ role: "user", content: grant, timestamp: Date.now() });
				const scoped = { ...proposalRequest, repair: { ...proposalRequest.repair,
					pcurveException: { userMessageId, faceIndices: faces, boundaryEvidenceId: boundary.evidenceId } } };
				for (const repair of [
					{ ...scoped.repair, pairedEdgeIndex: edgeIndex + 1 },
					{ ...scoped.repair, bodyIndices: [1] },
					{ ...scoped.repair, pcurveException: { ...scoped.repair.pcurveException, faceIndices: [faces[0], 99] } },
					{ ...scoped.repair, pcurveException: { ...scoped.repair.pcurveException, userMessageId: "different-task-message" } },
					{ ...scoped.repair, sourceSha256: "0".repeat(64) },
				]) {
					const denied = await call("prepare_conformal_mesh", { ...scoped, repair }) as { status: string };
					assert.equal(denied.status, "blocked", JSON.stringify(denied));
				}
				assert.equal(workflow.cad.pcurveTrial(), undefined);
				const exception = await call("prepare_conformal_mesh", scoped) as { status: string; pcurveTrial?: CadPcurveTrialReceipt };
				assert.equal(exception.status, "repair_review", JSON.stringify(exception));
				assert.ok(exception.pcurveTrial);
				assert.equal(exception.pcurveTrial.trial.phase, "review_ready");
				assert.deepEqual(exception.pcurveTrial.historicalProtections, [{ planId: prior.id, sha256: prior.protectionAttachment.sha256 }]);
				assert.equal(workflow.cad.view()?.candidate, undefined);
				const retained = cadStore.read(`dismissed-${prior.id}.json`)?.plan;
				assert.ok(retained?.strategy === "edge-surface-reconstruction");
				assert.deepEqual(retained.protection, prior.protection);
				plan = workflow.cad.view()?.plan;
				assert.ok(plan?.strategy === "edge-surface-reconstruction" && plan.pcurveException);
			}
			const caseStarted = await call("prepare_openfoam_case", { action: "start" }) as CasePreparationReceipt;
			assert.equal(caseStarted.stage, "cad_review");
			await workflow.actCad({ kind: "cad-create-candidate", planId: plan.id });
			const review = workflow.cad.view()!;
			assert.equal(review.stage, "candidate", JSON.stringify(review));
			assert.equal(workflow.preparation.status()?.stage, "candidate_review");
			assert.ok(review.adoptionReviewId && review.candidate?.schemaVersion === 4, JSON.stringify(review));
			assert.equal(review.candidate.verification.exteriorGuideTrims?.rows.length, 2);
			assert.equal(review.candidate.verification.stepPreservation.removedRecordCount, 2);
			if (withException) {
				assert.equal(review.candidate.operation.pcurveException?.authorizationSha256, plan.pcurveException?.guard.authorizationSha256);
				assert.deepEqual(review.candidate.verification.exteriorGuideTrims?.rows.map(row => row.binding.targetFaceIndex), faces);
				console.log("PASS exact task authorization, historic lock, blocked out-of-scope requests, protected STEP write, and independent readback.");
				return;
			}
			await workflow.actCad({ kind: "cad-adopt", planId: plan.id, reviewId: review.adoptionReviewId, reviewedSettings: true });
			const ready = await workflow.view();
			assert.equal(ready.preparation?.stage, "setup_review", JSON.stringify(ready.preparation));
			assert.equal(ready.cad?.stage, "mesh_verified");
			assert.equal(ready.cad.mesh?.mesh?.quality?.passed, true);
			assert.deepEqual(checkpoint, state.draft);
			assert.ok(ready.setup);
			await workflow.act({ kind: "prepare", revision: ready.draft.revision, specHash: ready.setup.hash });
			const delivered = await workflow.view();
			assert.equal(delivered.preparation?.stage, "mesh_ready", JSON.stringify(delivered.preparation));
			assert.ok(await workflow.preparation.checkedFolder(caseStarted.id));
			assert.deepEqual(readFileSync(join(projectDir, model.projectFile)), original);
			console.log(`Paired native repair passed generated protection, two verified STEP readbacks, approved adoption, automatic strict mesh and final Case (${delivered.execution?.mesh?.cells} cells).`);
			return;
		}
		state.restoreDraft(spec);
		// The existing pcurve-only control has exact failures and valid whole-body
		// scope. The separate reconstruction worker must refuse this wrong strategy.
		const protectionFile = join(work, "routing-protection.json");
		writeFileSync(protectionFile, JSON.stringify({
			schemaVersion: 1, sourceSha256: hash, bodyIndices: [0], protection: {},
		}));
		const { attachments: importedProtection, errors } = await attachments.import([protectionFile]);
		assert.deepEqual(errors, []);
		const protection = importedProtection.find(item => item.name === "routing-protection.json")!;
		assert.ok(protection);
		const proposal = { action: "propose_repair", file: model.projectFile, repair: {
			strategy: "edge-surface-reconstruction", sourceSha256: hash, bodyIndices: [0],
			probeEvidenceId: probe.evidenceId, cadValidityEvidenceId: verdict.evidenceId,
			protectionAttachmentId: protection.id, description: "Test the native refusal for a parameter-curve-only defect.",
		} };
		const pending = await call("prepare_conformal_mesh", proposal) as { status: string; problems: string[] };
		assert.equal(pending.status, "blocked");
		assert.match(pending.problems[0]!, /has not been sent in the current task/);
		attachments.markSent([protection.id]);
		const wrongBody = await call("prepare_conformal_mesh", { ...proposal, repair: { ...proposal.repair, bodyIndices: [1] } }) as { status: string };
		assert.equal(wrongBody.status, "blocked");
		const reconstruction = await call("prepare_conformal_mesh", proposal) as { status: string; plan?: CadRepairPlan };
		assert.equal(reconstruction.status, "repair_review", JSON.stringify(reconstruction));
		assert.equal(workflow.cad.view()?.candidate, undefined);
		const plan = workflow.cad.view()?.plan;
		assert.ok(plan?.strategy === "edge-surface-reconstruction");
		assert.equal(plan.protectionAttachment?.id, protection.id);
		assert.equal(plan.protectionAttachment?.sha256, createHash("sha256").update(readFileSync(protectionFile)).digest("hex"));

		const probeFile = join(projectDir, probe.evidenceFile);
		const frozenProbe = readFileSync(probeFile);
		writeFileSync(probeFile, Buffer.concat([frozenProbe, Buffer.from(" ")]));
		try {
			await workflow.cad.act({ kind: "cad-create-candidate", planId: plan.id });
			assert.equal(workflow.cad.view()?.stage, "blocked");
			assert.match(workflow.cad.view()?.problem ?? "", /evidence changed since reconstruction review/);
			assert.equal(phases.has("reconstruction-source-inventory"), false);
		} finally { writeFileSync(probeFile, frozenProbe); }

		// A blocked review persists until the user explicitly dismisses it.
		const old = await call("prepare_conformal_mesh", proposal) as { status: string; problems: string[] };
		assert.equal(old.status, "blocked");
		assert.match(old.problems[0]!, /dismiss the blocked review/);
		assert.equal(workflow.cad.view()?.plan.id, plan.id);
		workflow.cad.cancel(plan.id);
		assert.equal(workflow.cad.view()?.stage, "cancelled");
		const receipt = (id: string) => join(projectDir, ".thermal", "simulation-workflow", taskId, "cad", `dismissed-${id}.json`);
		assert.equal(JSON.parse(readFileSync(receipt(plan.id), "utf8")).stage, "blocked");
		const fresh = await call("prepare_conformal_mesh", proposal) as { status: string; plan?: CadRepairPlan };
		assert.notEqual(fresh.plan?.id, plan.id);
		assert.equal(fresh.status, "repair_review", JSON.stringify(fresh));
		await workflow.cad.act({ kind: "cad-create-candidate", planId: fresh.plan!.id });
		const declined = workflow.cad.view();
		assert.equal(declined?.stage, "blocked", JSON.stringify(declined));
		assert.equal(declined?.candidate, undefined);
		assert.equal(checkpoint, undefined);
		assert.ok(phases.has("reconstruction-source-inventory"), JSON.stringify(declined));
		assert.ok(declined?.failure?.evidenceFile, JSON.stringify(declined));
		const failure = JSON.parse(readFileSync(join(projectDir, declined.failure.evidenceFile), "utf8"));
		assert.equal(failure.strategy, "edge-surface-reconstruction");
		assert.equal(failure.sourceSha256, hash);
		assert.equal(failure.status, "blocked");
		assert.equal(failure.details.reconstruction.candidatePublished, false);
		const frozenFailure = readFileSync(join(projectDir, declined.failure.evidenceFile));
		workflow.cad.cancel(fresh.plan!.id);
		assert.equal(workflow.cad.view()?.stage, "cancelled");
		assert.equal(JSON.parse(readFileSync(receipt(fresh.plan!.id), "utf8")).failure.evidenceFile, declined.failure.evidenceFile);
		assert.deepEqual(readFileSync(join(projectDir, declined.failure.evidenceFile)), frozenFailure);
		assert.deepEqual(readdirSync(join(projectDir, ".thermal", "geometry", "geometry-repairs")), []);
		console.log("Registered reconstruction proposal, sent attachment binding, stale evidence, native refusal and dismissal/reproposal passed.");

		const proposed = await call("prepare_conformal_mesh", { action: "propose_repair", file: model.projectFile, repair: {
			strategy: "pcurve-reprojection", sourceSha256: hash, probeEvidenceId: probe.evidenceId, cadValidityEvidenceId: verdict.evidenceId,
			bodyIndex: 0, boundsMm: { min: [-3.1, -3.1, -.1], max: [3.1, 3.1, 4.1] }, description: "Reproject the curved solid's isolated cylindrical parameter curve.",
		} }) as { status: string; plan?: CadRepairPlan };
		assert.equal(proposed.status, "repair_review", JSON.stringify(proposed));
		workflow.cad.cancel(proposed.plan!.id);
		const inspectionIdentity = workflow.modelReview.view()!.identity;
		const sourceDraft = structuredClone(state.draft);
		await workflow.act({ kind: "cad-occt-inventory", identity: inspectionIdentity });
		const inventory = workflow.occtPreprocessing.view(inspectionIdentity)?.inventory;
		assert.ok(inventory?.complete);
		assert.equal(inventory.count, 2);
		await workflow.act({ kind: "cad-occt-inspect", identity: inspectionIdentity, bodyIndex: 0, smallFeatureMm: 10 });
		const native = workflow.occtPreprocessing.view(inspectionIdentity)?.inspection;
		assert.ok(native?.canHeal && native.complete && native.standard && !native.exact);
		assert.ok(native.problems.some(problem => problem.id.includes("small-edge") && problem.boundsMm));
		assert.ok(native.problems.some(problem => problem.face?.trianglesMm.length));
		assert.deepEqual(state.draft, sourceDraft);
		await assert.rejects(workflow.act({ kind: "cad-occt-stage-healing", identity: "a".repeat(64), bodyIndex: 0, evidenceId: native.evidenceId }), /changed/i);
		await assert.rejects(workflow.act({ kind: "cad-occt-stage-healing", identity: inspectionIdentity, bodyIndex: 1, evidenceId: native.evidenceId }), /inspec/i);
		await workflow.act({ kind: "cad-occt-stage-healing", identity: inspectionIdentity, bodyIndex: 0, evidenceId: native.evidenceId });
		const planId = workflow.cad.view()!.plan.id;
		assert.equal(workflow.cad.view()?.stage, "review");
		assert.equal(workflow.cad.view()?.candidate, undefined);
		await workflow.cad.act({ kind: "cad-create-candidate", planId });
		const candidateView = workflow.cad.view()!;
		const candidate = candidateView.candidate;
		assert.equal(candidateView.stage, "candidate", JSON.stringify(candidateView));
		assert.ok(candidate?.schemaVersion === 3 && candidateView.adoptionReviewId, JSON.stringify(candidateView));
		assert.equal(candidate.verification.reprojected[0]?.deviationAfterMm, 0);
		assert.ok(candidate.verification.stepReadbackExact);
		const surface = await previewCadHealing(projectDir, workflow.cad, workflow.modelReview, worker, inspectionIdentity, planId, new AbortController().signal);
		assert.ok(surface?.sourceRegions?.[0].indices.length && surface.regions[0].indices.length);
		assert.ok(phases.has("pcurve-repair-export"));
		assert.equal(state.spec()?.geometry.kind, "cad");
		assert.equal(checkpoint, undefined);
		await workflow.cad.act({ kind: "cad-adopt", planId, reviewId: candidateView.adoptionReviewId, reviewedSettings: true });
		assert.deepEqual(checkpoint, state.draft);

		await workflow.cad.act({ kind: "cad-prepare-mesh", planId, specHash: state.hash(), meshRevision: 0, separated: true });
		const isolated = workflow.cad.view()!;
		assert.equal(isolated.stage, "mesh_verified", JSON.stringify(isolated.mesh?.problems ?? isolated.problem));
		assert.equal(isolated.mesh?.separationEvidence?.sharedFaces, 0);
		const ready = await workflow.view();
		assert.ok(ready.setup, ready.setupProblems.join(" "));
		const adoptedReview = workflow.modelReview.view()!;
		await workflow.act({ kind: "model-review-inspect", identity: adoptedReview.identity });
		await workflow.modelReview.preview(adoptedReview.previewIdentity);
		for (const step of ["inspection", "domains", "ports", "interfaces"] as const) {
			await workflow.act({ kind: "model-review-confirm", identity: adoptedReview.identity, step });
		}
		const firstOrdinaryCommand = commands.length;
		await workflow.act({ kind: "prepare", revision: ready.draft.revision, specHash: ready.setup.hash });
		const prepared = (await workflow.view()).execution;
		assert.equal(prepared?.stage, "mesh_ready", prepared?.message ?? "Missing ordinary Prepare receipt.");
		assert.equal(prepared?.mesh?.quality?.mode, "strict");
		assert.ok(prepared.mesh.quality.passed);
		assert.deepEqual(prepared.mesh.conformalInterfaces, []);
		assert.ok(commands.slice(firstOrdinaryCommand).some(command => command.startsWith("checkMesh") && command.includes("-allTopology") && command.includes("-allGeometry")));
		const workerDir = join(projectDir, ".thermal", "geometry");
		const meshJobs = readdirSync(workerDir).filter(name => name.startsWith("mesh-"));
		assert.equal(meshJobs.length, 1, "Ordinary Prepare should generate its own native mesh job.");
		const workerRequest = JSON.parse(readFileSync(join(workerDir, meshJobs[0], "mesh.job.json"), "utf8"));
		assert.deepEqual(workerRequest.strictMesh, { maxCells: spec.mesh.maxCells });
		assert.equal(workflow.cad.view()?.canRestoreHealing, true);
		await workflow.act({ kind: "cad-occt-restore", planId });
		assert.deepEqual(state.draft, sourceDraft);
		assert.equal(workflow.cad.appliedCandidate(), undefined);
		assert.equal(sha(source), hash);
		console.log(`Desktop engine routing passed: registered Pi diagnosis, approved pcurve candidate, and strict conversation mesh (${prepared.mesh.cells} cells).`);
	} finally {
		await agent.dispose();
	}
}
