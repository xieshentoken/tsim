/** Actual XDE, Gmsh and isolated OpenFOAM verification for scoped assembly repair. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import { TaskCadWorkflow } from "../src/app/main/simulation-workflow/cad-workflow.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { GeometryWorkerError } from "../src/engine/cad/worker-process.ts";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import type { LocalOverlapEvidence, OverlapProtectionManifest } from "../src/engine/cad/local-overlap.ts";
import { parseOverlapRepair, type OverlapRepairCandidate, type OverlapRepairJob } from "../src/engine/cad/overlap-repair.ts";
import { prepareRepairAssignments } from "../src/engine/cad/repair-assignments.ts";
import { mapBodies } from "../src/engine/cad/plan.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { EnvScriptRuntime, LauncherRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import type { CadGeometry, SimulationSpec } from "../src/spec/schema.ts";

const root = resolve(import.meta.dirname, "..");
const gmshEnv = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
const ocp = process.env.THERMAL_OCP_PYTHON_DIR;
assert.ok(ocp, "Set THERMAL_OCP_PYTHON_DIR to an isolated OCP 8 environment's site-packages.");
const foamEnv = process.env.THERMAL_OPENFOAM_ENV;
const foamLauncher = join(root, ".thermal-home/runtime/OpenFOAM-v2512.app/Contents/Resources/etc/openfoam");
assert.ok(existsSync(foamEnv ?? foamLauncher), "OpenFOAM is required for isolated mesh verification.");
const evidenceRoot = process.env.THERMAL_ASSEMBLY_TEST_DIR;
if (evidenceRoot) mkdirSync(evidenceRoot, { recursive: true });
const work = mkdtempSync(join(evidenceRoot ?? tmpdir(), "thermal-assembly-repair-"));
const project = join(work, "project");
const home = homeLayout(join(work, "home"));
ensureHome(home);
mkdirSync(project);
const env = childEnv(home);
const worker = new GeometryWorker(gmshEnv, { env });
const workDir = join(project, ".thermal", "geometry");
const repairRoot = join(workDir, "geometry-repairs");
const diagnostics = new ProjectGeometryDiagnostics({ projectDir: project, workDir, worker });
const sha = (file: string) => createHash("sha256").update(readFileSync(join(project, file))).digest("hex");
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} differs from ${b} by more than ${eps}`);
const openFoam = foamEnv ? new EnvScriptRuntime(foamEnv, env) : new LauncherRuntime(foamLauncher, env);
const commands: string[] = [];
const runtime: RuntimeAdapter = {
	description: openFoam.description,
	run(command, opts) {
		assert.match(command, /^(gmshToFoam|splitMeshRegions|checkMesh|blockMesh)\b/, "Only mesh tools may run.");
		commands.push(command);
		return openFoam.run(command, opts);
	},
	start() { throw new Error("Solver must never start during isolated mesh validation."); },
};
const engine = new LocalEngine({ projectDir: project, runtime, geometry: worker, localModelBytes: async () => 0, calibrate: false });
const state = new ProjectState(project, "v2512");
const cut = { min: [7.9, -3, -1], max: [10.1, 3, 4] } as OverlapRepairJob["boundsMm"];

function fixture(file: string, flag?: string) {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv,
		'import runpy,sys,os; sys.path.append(os.environ["THERMAL_OCP_PYTHON_DIR"]); script=sys.argv.pop(1); runpy.run_path(script, run_name="__main__")',
		join(root, "scripts/dev/assembly-repair-fixture.py"), join(project, file), ...(flag ? [flag] : [])], { env, stdio: "pipe" });
}

const solid = (name: string, wPerMK: number) => ({ kind: "solid" as const, name, densityKgPerM3: 2700,
	specificHeatJPerKgK: 900, conductivity: { kind: "isotropic" as const, wPerMK }, source: { kind: "library" as const, libraryId: name } });
function setup(file: string): SimulationSpec & { geometry: CadGeometry } {
	return { schemaVersion: "0.1", title: "Placed, repeated assembly", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [
			{ id: "ignored", cadName: "Module Block*", role: "ignore", material: "al" },
			{ id: "far", cadName: "Far Block", role: "ignore", material: "al" },
			{ id: "cooler", cadName: "Neighbour", role: "solid", material: "al" },
			{ id: "cylinders", cadName: "Rotated Cylinder*", role: "solid", material: "pc" },
			{ id: "keeper", cadName: "*", role: "solid", material: "al" },
		] }, materials: { al: solid("Aluminium", 205), pc: solid("Polycarbonate", 0.2) },
		heatSources: [{ id: "power", body: "cylinders", powerW: 1 }],
		boundaries: [{ id: "sink", where: { kind: "bodyFace", body: "cooler", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } }],
		interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "gmsh", resolution: "medium", cellSizeMm: 0.75, maxCells: 500_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
}

async function verifyMeasuredProposal(probe: Awaited<ReturnType<typeof diagnostics.probe>>, job: OverlapRepairJob) {
	const id = "measured-overlap";
	const attachments = new AttachmentStore(project, id);
	const workflow = new WorkflowDraftStore(project, attachments);
	state.restoreDraft(setup(job.file));
	const originalSpec = state.hash();
	const mustNotRun = () => { throw new Error("The proposal must only submit the CAD review."); };
	const desktop = () => new TaskCadWorkflow({ state, engine, workflow, saveDraft: mustNotRun });
	const cadWorkflow = desktop();
	const agent = await createThermalAgent({ engine, state, cadWorkflow, projectDir: project, agentDir: home.agent,
		runtimeVersion: "v2512", skillsDir: join(root, "skills"), ui: { reviewSpec: mustNotRun, chooseMesh: mustNotRun, showView: mustNotRun } });
	try {
		const session = agent.session;
		const tool = session.getToolDefinition("prepare_conformal_mesh")!;
		const runner = session.extensionRunner!;
		async function execute<T>(request: Record<string, unknown>) {
			assert.ok(Value.Check(tool.parameters, request));
			const callId = String(request.action);
			const gate = await runner.emitToolCall({ type: "tool_call", toolCallId: callId, toolName: tool.name, input: request });
			assert.equal(gate?.block, undefined);
			const result = await tool.execute(callId, request, undefined, undefined, runner.createToolContext(callId, undefined));
			return JSON.parse(result.content.find(block => block.type === "text")!.text) as T;
		}
		const measure = (boundsMm: OverlapRepairJob["boundsMm"], other = job.trimBodyIndex) =>
			execute<LocalOverlapEvidence>({ action: "measure_overlap", file: job.file, overlap: {
				sourceSha256: job.sourceSha256, bodyIndices: [job.retainBodyIndex, other], boundsMm,
			} });
		const proposal = { strategy: "overlap-trim", retainBodyIndex: job.retainBodyIndex, trimBodyIndex: job.trimBodyIndex,
			sourceSha256: job.sourceSha256, probeEvidenceId: probe.evidenceId, description: "Retain Retainer and trim the measured common material from Rotated Cylinder." };
		const propose = (boundsMm: OverlapRepairJob["boundsMm"], overlapEvidenceId: string) =>
			execute<{ status: string; plan?: { id: string }; problems?: string[] }>({ action: "propose_repair", file: job.file,
				repair: { ...proposal, overlapEvidenceId, boundsMm } });
		const partialBounds: OverlapRepairJob["boundsMm"] = { ...job.boundsMm, max: [9.5, 3, 4] };
		const partial = await measure(partialBounds);
		assert.equal(partial.status, "measured");
		assert.equal(partial.measurement?.wholePairCovered, false);
		assert.ok(partial.measurement!.volumeMm3 > 0);
		assert.equal((await propose(partialBounds, partial.evidenceId)).status, "blocked");
		const zero = await measure(job.boundsMm, probe.bodies.find(body => body.cadName === "Far Block")!.index);
		assert.equal(zero.measurement?.volumeMm3, 0);
		assert.equal(zero.repairEligible, false);
		assert.equal(cadWorkflow.view(), undefined);

		const evidence = await measure(job.boundsMm);
		assert.equal(evidence.repairEligible, true, JSON.stringify(evidence));
		assert.equal(evidence.measurement?.components.length, 1);
		near(evidence.measurement!.volumeMm3, 3 * (8 * Math.acos(0.5) - Math.sqrt(12)));
		assert.equal((await propose(partialBounds, evidence.evidenceId)).status, "blocked");
		const candidateCount = readdirSync(repairRoot).length;
		const review = await propose(job.boundsMm, evidence.evidenceId);
		assert.equal(review.status, "repair_review", JSON.stringify(review));
		const planId = review.plan!.id;
		assert.equal((await propose(job.boundsMm, evidence.evidenceId)).plan?.id, planId);
		assert.equal(desktop().view()?.stage, "review");
		assert.equal(readdirSync(repairRoot).length, candidateCount);
		const protectionFile = `.thermal/simulation-workflow/${id}/cad/protection-${planId}.json`;
		const bytes = readFileSync(join(project, protectionFile));
		const manifest = JSON.parse(bytes.toString("utf8")) as OverlapProtectionManifest;
		assert.equal(manifest.overlapEvidenceSha256, sha(evidence.evidenceFile));
		assert.deepEqual(manifest.components, evidence.measurement!.components);
		const hash = sha(protectionFile);
		const worker = desktop();
		writeFileSync(join(project, protectionFile), Buffer.concat([bytes, Buffer.from("\n")]));
		await worker.act({ kind: "cad-create-candidate", planId });
		assert.equal(worker.view()?.stage, "blocked");
		assert.match(worker.view()?.problem ?? "", /protection JSON changed/);
		assert.equal(readdirSync(repairRoot).length, candidateCount);
		writeFileSync(join(project, protectionFile), bytes);
		worker.cancel(planId);
		const replacement = await propose(job.boundsMm, evidence.evidenceId);
		assert.equal(replacement.status, "repair_review");
		assert.equal(worker.view()?.stage, "review");
		await worker.act({ kind: "cad-create-candidate", planId: replacement.plan!.id });
		const result = worker.view();
		assert.equal(result?.stage, "candidate", JSON.stringify(result));
		assert.equal(result.candidate?.schemaVersion, 2);
		assert.equal(result.candidate.verification.measuredProtectionSha256, hash);
		assert.equal(state.hash(), originalSpec);
		assert.equal(sha(job.file), job.sourceSha256);
		assert.deepEqual(commands, []);
		console.log("PASS: Registered local Boolean tool distinguished zero and partial overlap, generated a source-bound JSON and CAD review, and verified the JSON after isolated STEP readback.");
	} finally {
		await agent.dispose();
	}
}

try {
	const path = "fixture.step";
	fixture(path);
	const source = await diagnostics.probe({ file: path });
	const keep = source.bodies.find(b => b.cadName === "Retainer")!;
	const trim = source.bodies.find(b => b.cadName === "Rotated Cylinder")!;
	assert.equal(source.totals.bodies, 7);
	assert.ok(keep.index > 1 && trim.index > 1);
	const job: OverlapRepairJob = { file: path, sourceSha256: source.source.sha256, retainBodyIndex: keep.index, trimBodyIndex: trim.index, boundsMm: cut };
	const candidate = await diagnostics.repairOverlap(job);
	assert.equal(candidate.schemaVersion, 2);
	assert.equal(candidate.assembly, "xde");
	assert.equal(candidate.bodyMapping.length, 7);
	assert.equal(candidate.residualOverlapMm3, 0);
	assert.deepEqual(candidate.verification.neighbourContacts.map(item => item.sourceIndex), [1]);
	near(candidate.verification.neighbourContacts[0]!.areaMm2, 0.5);
	near(candidate.removedVolumeMm3, 3 * (8 * Math.acos(0.5) - Math.sqrt(12)));
	near(candidate.contactAreaMm2, 4 * Math.PI);
	const revised = candidate.bodyMapping.find(row => row.sourceIndex === trim.index)!;
	assert.ok(revised.sourcePlacement.some(n => n === 10));
	assert.deepEqual(revised.sourcePlacement, revised.candidatePlacement);
	for (const row of candidate.bodyMapping.filter(row => row.sourceIndex !== trim.index)) {
		near(row.beforeVolumeMm3, row.afterVolumeMm3);
	}
	assert.equal(sha(path), source.source.sha256);
	assert.equal(sha(candidate.outputFile), candidate.outputSha256);
	const saved = JSON.parse(readFileSync(join(project, candidate.metadataFile), "utf8"));
	assert.equal(saved.specApplied, false);
	assert.throws(() => parseOverlapRepair({ ...saved, bodyMapping: [saved.bodyMapping[0], ...saved.bodyMapping.slice(0, 6)] }), /malformed/i);
	const inspect = await worker.inspect(join(project, candidate.outputFile), workDir);
	assert.equal(inspect.overlapCheck?.complete, true);
	assert.deepEqual(inspect.overlaps, []);
	// A distinct repeat behind the 0.1 um gap stays on its original side of the nearby trim.
	const nearModule = inspect.bodies.find(b => b.cadName === "Module Block")!;
	const trimBody = inspect.bodies[revised.candidateIndex]!;
	near(nearModule.minMm[0]! - trimBody.maxMm[0]!, .0001, 1e-7);

	await verifyMeasuredProposal(source, job);
	const published = readdirSync(repairRoot);
	await assert.rejects(diagnostics.repairOverlap({ ...job, sourceSha256: "0".repeat(64) }), /changed since/);
	await assert.rejects(diagnostics.repairOverlap({ ...job, boundsMm: { ...cut, max: [9.5, 3, 4] } }), /outside the supplied repair bounds/);
	fixture("ambiguous.step", "--ambiguous");
	await assert.rejects(diagnostics.repairOverlap({ ...job, file: "ambiguous.step", sourceSha256: sha("ambiguous.step") }), /ambiguous/i);
	const controller = new AbortController();
	await assert.rejects(diagnostics.repairOverlap(job, { signal: controller.signal, onProgress(e) {
		if (e.phase === "assembly-repair-cut") controller.abort();
	} }), (e: unknown) => e instanceof GeometryWorkerError && e.code === "aborted");
	await assert.rejects(diagnostics.repairOverlap(job, { timeoutMs: 1 }), (e: unknown) => e instanceof GeometryWorkerError && e.code === "timeout");
	assert.deepEqual(readdirSync(repairRoot), published);

	fixture("lineage.step", "--second-overlap");
	const first = await diagnostics.repairOverlap({ ...job, file: "lineage.step", sourceSha256: sha("lineage.step") });
	assert.equal(first.schemaVersion, 2);
	const secondSpec: OverlapRepairJob = { ...job, file: first.outputFile, sourceSha256: first.outputSha256,
		retainBodyIndex: first.bodyMapping.find(row => row.sourceName === "Second Retainer")!.candidateIndex,
		trimBodyIndex: first.bodyMapping.find(row => row.sourceName === "Rotated Cylinder_2")!.candidateIndex,
		boundsMm: { min: [19.9, 7, -1], max: [22.1, 13, 4] } };
	const second = await diagnostics.repairOverlap(secondSpec);
	assert.equal(second.schemaVersion, 2);
	const lastIds = new Map(first.bodyMapping.map(row => [row.candidateIndex, row.instanceId]));
	for (const row of second.bodyMapping) assert.equal(row.instanceId, lastIds.get(row.sourceIndex));

	const chainSpec = setup("lineage.step");
	chainSpec.geometry.bodies.unshift(
		{ id: "secondKeeper", cadName: "Second Retainer", role: "solid", material: "al" },
		{ id: "secondCylinder", cadName: "Rotated Cylinder_2", role: "solid", material: "pc" },
	);
	state.restoreDraft(chainSpec);
	const workflow = new WorkflowDraftStore(project, new AttachmentStore(project, "assembly-task"));
	let adopted: Record<string, unknown> | undefined;
	const openReview = () => new TaskCadWorkflow({ state, workflow, engine, saveDraft: draft => { adopted = structuredClone(draft); } });
	let review = openReview();
	const propose = async (sourceFile: string, retainName: string, trimName: string, boundsMm: OverlapRepairJob["boundsMm"]) => {
		const probe = await diagnostics.probe({ file: sourceFile });
		return review.propose({ file: sourceFile, sourceSha256: probe.source.sha256, probeEvidenceId: probe.evidenceId,
			retainBodyIndex: probe.bodies.find(body => body.cadName === retainName)!.index,
			trimBodyIndex: probe.bodies.find(body => body.cadName === trimName)!.index,
			backend: "assembly", description: `Retain ${retainName} and trim ${trimName}.`, boundsMm });
	};
	const beforeChain = sha("lineage.step");
	await assert.rejects(propose(first.outputFile, "Second Retainer", "Rotated Cylinder_2", secondSpec.boundsMm), /no matching approval/);
	const dismissed = await propose("lineage.step", "Retainer", "Rotated Cylinder", cut);
	review.cancel(dismissed.id);
	const firstPlan = await propose("lineage.step", "Retainer", "Rotated Cylinder", cut);
	assert.notEqual(firstPlan.id, dismissed.id);
	await review.act({ kind: "cad-create-candidate", planId: firstPlan.id });
	const intermediate = review.view()!;
	assert.equal(intermediate.stage, "candidate", JSON.stringify(intermediate));
	assert.match(intermediate.adoptionProblem ?? "", /no unresolved signed-volume or overlap/);
	assert.equal(adopted, undefined);
	const intermediatePath = intermediate.candidate!.outputFile;
	const savedIntermediate = readFileSync(join(project, intermediatePath));
	writeFileSync(join(project, intermediatePath), Buffer.concat([savedIntermediate, Buffer.from("\n")]));
	await assert.rejects(propose(intermediatePath, "Second Retainer", "Rotated Cylinder_2", secondSpec.boundsMm), /no matching approval/);
	writeFileSync(join(project, intermediatePath), savedIntermediate);
	review = openReview();
	const secondPlan = await propose(intermediatePath, "Second Retainer", "Rotated Cylinder_2", secondSpec.boundsMm);
	assert.equal(secondPlan.baseline?.sha256, beforeChain);
	assert.equal(secondPlan.baseline?.revisions, 1);
	await review.act({ kind: "cad-create-candidate", planId: secondPlan.id });
	const finalReview = review.view()!;
	assert.equal(finalReview.stage, "candidate", JSON.stringify(finalReview));
	assert.equal(finalReview.adoptionProblem, undefined, JSON.stringify(finalReview));
	assert.equal(sha("lineage.step"), beforeChain);
	assert.equal(adopted, undefined);
	assert.deepEqual(state.spec(), chainSpec);
	state.applyChanges([{ path: "/title", value: "Updated assembly setup", source: "user", rationale: "Test refreshed review." }]);
	await assert.rejects(review.act({ kind: "cad-adopt", planId: secondPlan.id, reviewedSettings: true, reviewId: finalReview.adoptionReviewId! }), /Recheck/);
	await review.act({ kind: "cad-review-candidate", planId: secondPlan.id, ...review.view()!.currentSetup! });
	const rebound = review.view()!;
	assert.notEqual(rebound.adoptionReviewId, finalReview.adoptionReviewId);
	await review.act({ kind: "cad-adopt", planId: secondPlan.id, reviewedSettings: true, reviewId: rebound.adoptionReviewId! });
	assert.equal(review.view()?.stage, "adopted");
	const adoptedDraft = adopted as Record<string, unknown> | undefined;
	assert.equal((adoptedDraft?.geometry as CadGeometry).file, finalReview.candidate?.outputFile);
	assert.deepEqual(adoptedDraft?.materials, chainSpec.materials);
	const mappedChain = prepareRepairAssignments(chainSpec, finalReview.candidate!, [intermediate.candidate!]);
	assert.ok(mappedChain.expectedInterfaces.some(pair => pair.includes("keeper") && pair.includes("cylinders")));
	assert.ok(mappedChain.expectedInterfaces.some(pair => pair.includes("secondKeeper") && pair.includes("secondCylinder")));

	const spec = setup(path);
	const shuffled = structuredClone(candidate) as OverlapRepairCandidate;
	const total = candidate.bodyMapping.length;
	for (const row of shuffled.bodyMapping) row.candidateIndex = total - 1 - row.candidateIndex;
	const shuffledImport = { ...inspect, bodies: inspect.bodies.toReversed().map((b, index) => ({ ...b, index })) };
	const mapped = prepareRepairAssignments(spec, shuffled);
	const ownership = mapBodies(spec.geometry, shuffledImport, mapped.cadAssignments);
	assert.deepEqual(ownership.find(r => r.id === "cylinders")!.indices,
		mapped.cadAssignments.filter(r => r.bodyId === "cylinders").map(r => r.candidateIndex));
	assert.deepEqual(mapped.expectedInterfaces, [["keeper", "cylinders"], ["cylinders", "cooler"]]);
	assert.deepEqual(mapped.affectedSettings.heatSources, ["power"]);

	state.restoreDraft(spec);
	const beforeSpec = state.hash();
	const assignments = prepareRepairAssignments(spec, candidate);
	const snapshot = structuredClone(spec);
	snapshot.geometry.file = candidate.outputFile;
	const result = await engine.prepareConformalMesh(snapshot, { ...assignments, sourceSha256: candidate.outputSha256 });
	writeFileSync(join(work, "mesh-tool-result.json"), JSON.stringify(result, null, 2));
	assert.equal(result.status, "mesh_verified", JSON.stringify({ status: result.status, problems: "problems" in result ? result.problems : [], evidence: work }));
	const strict = await engine.prepareConformalMesh(snapshot, { ...assignments, sourceSha256: candidate.outputSha256, strictMesh: true });
	writeFileSync(join(work, "strict-mesh-tool-result.json"), JSON.stringify(strict, null, 2));
	assert.equal(strict.status, "mesh_verified", JSON.stringify({ status: strict.status, problems: strict.problems, evidence: work }));
	assert.equal(strict.mesh?.quality?.passed, true);
	assert.ok(strict.mesh.cells > result.mesh!.cells);
	assert.deepEqual(strict.mesh.conformalInterfaces, result.mesh?.conformalInterfaces);
	assert.ok(commands.some(c => c.startsWith("gmshToFoam")));
	assert.ok(commands.includes("checkMesh -allRegions"));
	assert.ok(commands.includes("checkMesh -allRegions -allTopology -allGeometry"));
	assert.equal(state.hash(), beforeSpec);
	assert.equal(state.caseDir, undefined);
	console.log(`PASS: 7 CAD occurrences, preserved repeat and neighbour contact, rejected invalid requests, stable revision lineage, isolated conformal mesh (${work})`);
} finally {
	if (!evidenceRoot) rmSync(work, { recursive: true, force: true });
}
