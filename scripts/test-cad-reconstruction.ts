/** Real OCP/Gmsh/OpenFOAM regression through the desktop engine, Pi registration and CAD actions. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import { reconstructionJobFor, type CadRepairPlan } from "../src/app/shared/cad-workflow.ts";
import { partialReconstructionFailure, recoverReconstructionReview } from "../src/app/main/simulation-workflow/cad-reconstruction-review.ts";
import { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import type { CadValidityEvidence, ProjectGeometryEvidence } from "../src/engine/cad/project-diagnostics.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec, SolidMaterial } from "../src/spec/schema.ts";

const partialEvidence = {
	reconstruction: { stage: "native-reconstruction" },
	cadReconstruction: { bodies: [{ bodyIndex: 2, exact: true, failedFaceIndices: [], stockExchange: {
		passes: [{ pass: "initial", failedEdgeCount: 5 }], boundaryNeighborhoods: [{
			acceptedEdits: [{}, {}], finalReadback: { standard: true, exact: false,
				failedFaceIndices: [6], failedEdgeCount: 1, toleranceIncreases: [], transportIssues: [] },
		}],
	} }] },
};
const partial = partialReconstructionFailure(partialEvidence);
assert.equal(partial?.details.bodies?.[0]?.remainingFailedFaces, 0);
assert.deepEqual(partial?.details.bodies?.[0]?.stockReadback, {
	ordinary: true, exact: false, failedFaces: 1, unmatchedFailedFaces: undefined,
	failedEdges: 1, toleranceIncreases: 0, transportIssues: 0, acceptedPrivateEdits: 2,
});
assert.equal(partial?.bodyChecks[0]?.nativeExact, true);
assert.equal(partial?.bodyChecks[0]?.readback?.exact, false);
const blockedAfterCut = partialReconstructionFailure({ reconstruction: {
	stage: "postcut-stock-qualification",
	selected: [{ bodyIndex: 0, nativeExact: true }, { bodyIndex: 1, nativeExact: true }],
	postCutStock: [
		{ bodyIndex: 0, accepted: false, boundaryNeighborhoods: { acceptedEdits: [{}] },
			finalReadback: { standard: true, exact: false, failedFaceIndices: [2], measuredBoundaries: [{}, {}],
				toleranceIncreases: [], transportIssues: [] } },
		{ bodyIndex: 1, accepted: true, finalReadback: { standard: true, exact: true, failedFaceIndices: [], measuredBoundaries: [],
			toleranceIncreases: [], transportIssues: [] } },
	],
} });
assert.deepEqual(blockedAfterCut?.bodyChecks.map(body => [body.bodyIndex, body.nativeExact, body.readback?.exact, body.readback?.failedEdges]),
	[[0, true, false, 2], [1, true, true, 0]]);

const root = resolve(import.meta.dirname, "..");
const natural = process.argv.includes("--natural");
const gmshEnv = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(process.env.THERMAL_OCP_PYTHON_DIR, "Set THERMAL_OCP_PYTHON_DIR to the application OCP 8 installation.");
const work = realpathSync(mkdtempSync(join(tmpdir(), "thermal-reconstruction-workflow-")));
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const material = (name: string, wPerMK: number): SolidMaterial => ({
	kind: "solid", name, densityKgPerM3: 2000, specificHeatJPerKgK: 900,
	conductivity: { kind: "isotropic", wPerMK }, source: { kind: "library", libraryId: name },
});

try {
	const source = join(work, "off-support-assembly.step");
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv,
		'import os,runpy,sys; sys.path.extend([os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]); runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(root, "src/engine/cad"), join(root, "scripts/dev/reconstruction-step-fixture.py"), source,
		...(natural ? ["--ownership-window"] : [])]);
	const home = homeLayout(join(work, "home"));
	ensureHome(home);
	const env = childEnv(home);
	const foam = findRuntime(home);
	assert.ok(foam, "Use THERMAL_OPENFOAM_ENV to provide the installed v2512 runtime.");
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
	const projectDir = join(work, "project");
	mkdirSync(projectDir);
	const openfoam = new LocalEngine({ projectDir, runtime, geometry: new GeometryWorker(gmshEnv, { env }), calibrate: false, localModelBytes: async () => 0 });
	const calculix = new CalculixEngine({ projectDir, timing: () => openfoam.timing(), machine: () => openfoam.machine() });
	const engines = new Engines(projectDir, openfoam, calculix);
	const state = new ProjectState(projectDir, "v2512");
	const taskId = "reconstruction-control";
	const attachments = new AttachmentStore(projectDir, taskId);
	let checkpoint: Record<string, unknown> | undefined;
	const phases = new Set<string>();
	const workflow = new ConversationSimulation(state, taskId, attachments, engines, true,
		progress => phases.add(progress.phase), draft => { checkpoint = structuredClone(draft); });

	const imported = await attachments.import([source]);
	assert.deepEqual(imported.errors, []);
	const step = imported.attachments[0]!;
	attachments.markSent([step.id]);
	await workflow.act({ kind: "select-model", revision: 0, attachmentId: step.id });
	const model = await workflow.store.verifyModel();
	const hash = sha(source);
	assert.equal(model.sha256, hash);

	const agent = await createThermalAgent({
		state, engine: engines, cadWorkflow: workflow.cad, workflowDraft: workflow.store,
		projectDir, agentDir: home.agent, skillsDir: join(root, "skills"), runtimeVersion: "v2512",
		ui: { async reviewSpec() { throw new Error("No solver approval expected."); },
			async chooseMesh() { throw new Error("No solver approval expected."); }, async showView() {} },
	});
	try {
		const runner = agent.session.extensionRunner;
		assert.ok(runner);
		async function call<T>(name: string, input: Record<string, unknown>) {
			const tool = agent.session.getToolDefinition(name);
			assert.ok(tool && Value.Check(tool.parameters, input));
			const toolCallId = `reconstruction-${name}`;
			const gate = await runner!.emitToolCall({ type: "tool_call", toolCallId, toolName: name, input });
			assert.equal(gate?.block, undefined, gate?.reason ?? "Tool should be allowed.");
			return (await tool.execute(toolCallId, input, undefined, undefined, runner!.createToolContext(toolCallId, undefined))).details as T;
		}
		const probe = await call<ProjectGeometryEvidence>("probe_geometry", { file: model.projectFile });
		assert.equal(probe.bodies.length, 3);
		assert.equal(probe.source.sha256, hash);
		const selected = probe.bodies.find(body => body.cadName === "Off-support edge")!;
		assert.ok(selected);
		const indices = [selected.index, ...(natural ? [probe.bodies.find(body => body.cadName === "Off-support trim owner")!.index] : [])];
		const diagnosis = await call<CadValidityEvidence>("prepare_conformal_mesh", {
			action: "diagnose_validity", file: model.projectFile, validity: { sourceSha256: hash, bodyIndices: indices },
		});
		const invalid = diagnosis.bodies[0]!;
		assert.ok(invalid.standard && !invalid.exact && invalid.policy.status === "requires_reconstruction", JSON.stringify(diagnosis));
		assert.ok(invalid.faces.some(face => face.edges.some(edge => (edge.deviation?.supportDistanceAtWitnessMm ?? 0) > edge.toleranceMm)));

		const spec: SimulationSpec = {
			schemaVersion: "0.1", title: "Three-product reconstruction control", scale: "device", runtime: { distribution: "esi", version: "v2512" },
			geometry: { kind: "cad", file: model.projectFile, format: "step", units: "mm", unitsConfirmedByUser: true,
				bodies: probe.bodies.map(body => ({ id: `part${body.index}`, cadName: body.cadName, role: "solid",
					material: body.cadName === "Protected polymer" ? "polymer" : "metal" })) },
			materials: { metal: material("Aluminium", 205), polymer: material("Polycarbonate", .2) },
			heatSources: [{ id: "power", body: `part${selected.index}`, powerW: 1 }],
			boundaries: probe.bodies.map(body => ({ id: `sink${body.index}`, where: { kind: "bodyExterior", body: `part${body.index}` },
				condition: { kind: "fixedTemperature", temperatureC: 25 } })),
			interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
			mesh: { mesher: "gmsh", resolution: "medium", cellSizeMm: .25, maxCells: 200_000, boundaryLayers: false },
			execution: { cores: 1 }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
		};
		state.restoreDraft(spec);
		let protectionAttachmentId: string | undefined;
		if (natural) {
			const contour = JSON.parse(execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "proof", gmshEnv,
				'import os,runpy,sys; sys.path.extend([os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]); runpy.run_path(sys.argv.pop(1),run_name="__main__")',
				join(root, "src/engine/cad"), join(root, "scripts/dev/reconstruction-natural-fixture-profile.py"), source,
				...indices.map(String)], { encoding: "utf8" }));
			const manifest = join(work, "natural-interface.json");
			writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, sourceSha256: hash, bodyIndices: indices,
				protection: { naturalInterfaces: [contour] } }), { flag: "wx" });
			const imported = await attachments.import([manifest]);
			assert.deepEqual(imported.errors, []);
			protectionAttachmentId = imported.attachments.find(item => item.name === "natural-interface.json")?.id;
			assert.ok(protectionAttachmentId);
			attachments.markSent([protectionAttachmentId]);
		}
		const proposed = await call<{ status: string; plan?: CadRepairPlan }>("prepare_conformal_mesh", { action: "propose_repair", repair: {
			strategy: "edge-surface-reconstruction", sourceSha256: hash, bodyIndices: indices,
			probeEvidenceId: probe.evidenceId, cadValidityEvidenceId: diagnosis.evidenceId,
			description: natural ? "Reconstruct both solids and remove the measured connected duplicate material." :
				"Reconstruct the common off-support 3D edge of the selected solid.",
			...(protectionAttachmentId && { protectionAttachmentId }),
		} });
		assert.equal(proposed.status, "repair_review", JSON.stringify(proposed));
		assert.equal(workflow.cad.view()?.candidate, undefined);
		const plan = proposed.plan;
		assert.ok(plan?.strategy === "edge-surface-reconstruction");
		const id = "e6c31a0c-11ee-4715-822e-2d9165a5869a";
		const evidenceFile = `.thermal/geometry/evidence/${id}.json`;
		const { file, sourceSha256, ...operation } = reconstructionJobFor(plan);
		const legacy = { evidenceId: id, evidenceFile, phase: "reconstruction-step-readback", reconstruction: { details: {} } };
		const historicEvidence = { schemaVersion: 1, status: "blocked", strategy: plan.strategy, phase: legacy.phase,
			file, sourceSha256, operation, details: { ...partialEvidence, cadReconstruction: { sourceChartEvidence: "x".repeat(2 * 1024 * 1024), bodies: [
				{ ...partialEvidence.cadReconstruction.bodies[0], bodyIndex: selected.index },
			] } } };
		writeFileSync(join(projectDir, evidenceFile), JSON.stringify(historicEvidence), { flag: "wx" });
		const restored = recoverReconstructionReview(projectDir, plan, legacy);
		assert.equal(restored.diagnosticNote, undefined);
		assert.equal(restored.reconstruction?.bodyChecks?.[0]?.bodyIndex, selected.index);
		assert.equal(restored.reconstruction?.bodyChecks?.[0]?.readback?.failedEdges, 1);
		assert.ok(JSON.stringify(restored).length < 4096, "Only measured counts and identifiers should be loaded into the GUI.");
		assert.match(recoverReconstructionReview(projectDir, { ...plan, sourceSha256: "0".repeat(64) }, legacy).diagnosticNote ?? "", /different CAD revision/);
		assert.match(recoverReconstructionReview(projectDir, plan, { ...legacy, evidenceFile: "../other.json" }).diagnosticNote ?? "", /no matching/);
		const planId = proposed.plan!.id;
		await workflow.cad.act({ kind: "cad-create-candidate", planId });
		const review = workflow.cad.view()!;
		const candidate = review.candidate;
		if (review.failure?.evidenceFile) console.error(readFileSync(join(projectDir, review.failure.evidenceFile), "utf8"));
		assert.equal(review.stage, "candidate", review.problem ?? JSON.stringify(review));
		assert.ok(candidate?.schemaVersion === 4 && review.adoptionReviewId, JSON.stringify(review));
		assert.equal(candidate.verification.protectedOccurrenceCount, natural ? 1 : 2);
		assert.equal(candidate.bodyMapping.length, 3);
		assert.ok(candidate.verification.selected[0]!.modifiedEdgeCount > 0);
		const orderedPhases = [...phases];
		if (natural) {
			assert.equal(candidate.verification.naturalInterfaces?.[0]?.afterFaceCount, 1);
			const cut = orderedPhases.indexOf("reconstruction-natural-interface");
			const stock = orderedPhases.indexOf("reconstruction-postcut-stock");
			assert.ok(cut >= 0 && stock > cut && orderedPhases.indexOf("reconstruction-step-write") > stock,
				JSON.stringify(orderedPhases));
		} else {
			assert.ok(!phases.has("reconstruction-postcut-stock"));
		}
		for (const protectedRow of candidate.bodyMapping.filter(row => !indices.includes(row.sourceIndex))) {
			assert.equal(protectedRow.sourceFingerprint, protectedRow.candidateFingerprint);
			assert.deepEqual(protectedRow.sourcePlacement, protectedRow.candidatePlacement);
		}
		assert.equal(checkpoint, undefined);
		assert.equal(sha(join(projectDir, model.projectFile)), hash);
		assert.equal(sha(join(projectDir, candidate.outputFile)), candidate.outputSha256);
		await workflow.cad.act({ kind: "cad-adopt", planId, reviewId: review.adoptionReviewId, reviewedSettings: true });
		assert.deepEqual(checkpoint, { ...spec, geometry: { ...spec.geometry, file: candidate.outputFile } });
		await workflow.cad.act({ kind: "cad-prepare-mesh", planId, specHash: state.hash(), meshRevision: 0, separated: !natural });
		const ready = workflow.cad.view()!;
		const savedDiagnostics = (await workflow.cad.readRepairStatus())?.diagnostics;
		assert.equal(savedDiagnostics?.partition.status, "observed");
		assert.match(savedDiagnostics?.partition.reason ?? "", /strict mesh checks passed.+no individual partition findings/);
		assert.ok(savedDiagnostics?.partition.evidence?.sha256);
		assert.equal(ready.stage, "mesh_verified", JSON.stringify(ready.mesh?.problems ?? ready.problem));
		assert.equal(ready.mesh?.mesh?.regions.length, 3);
		assert.equal(ready.mesh?.mesh?.quality?.mode, "strict");
		assert.equal(ready.mesh?.mesh?.quality?.passed, true);
		if (!natural) assert.equal(ready.mesh?.separationEvidence?.sharedFaces, 0);
		assert.ok(commands.some(command => /^checkMesh\b/.test(command) &&
			["-allRegions", "-allTopology", "-allGeometry"].every(flag => command.includes(flag))));
		assert.deepEqual(await workflow.cad.verifyAppliedCandidate(), {
			expectedInterfaces: natural ? [indices.map(index => `part${index}`)] : [],
			separatedRegions: ready.mesh?.separationEvidence?.regions,
		});
		assert.equal(sha(join(projectDir, model.projectFile)), hash);
		const output = process.argv.slice(2).find(argument => argument !== "--natural");
		if (output) writeFileSync(output, JSON.stringify({ sourceSha256: hash, probe, diagnosis, candidate,
			strictMesh: ready.mesh, phases: [...phases], commands, solverCalls: 0 }, null, 2), { flag: "wx" });
		console.log(`PASS ${natural ? "natural overlap" : "common-edge"} reconstruction through Pi, approval, adoption and strict OpenFOAM mesh (${ready.mesh?.mesh?.cells} cells, 3 regions).`);
	} finally { await agent.dispose(); }
} finally { rmSync(work, { recursive: true, force: true }); }
