/** Geometry, workflow and immutable face-group evidence with the real local OCP/Gmsh runtime. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ProjectState } from "../src/agent/project-state.ts";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import { cadExportRequest, saveCadExport } from "../src/app/main/cad-export.ts";
import { TaskCadWorkflow } from "../src/app/main/simulation-workflow/cad-workflow.ts";
import { reviewFaceRebinding } from "../src/app/main/simulation-workflow/cad-face-rebinding.ts";
import { TaskOcctPreprocessing } from "../src/app/main/simulation-workflow/occt-preprocessing.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { homeLayout } from "../src/platform/home.ts";
import { rebindFaceGroup, validateBoundFaces } from "../src/engine/cad/face-revision-binding.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const repo = resolve(import.meta.dirname, "..");
const gmshEnv = process.env.THERMAL_GMSH_ENV ?? join(repo, ".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(process.env.THERMAL_OCP_PYTHON_DIR, "Set the pinned OCP runtime directory.");
const project = realpathSync(mkdtempSync(join(tmpdir(), "thermal-face-rebind-")));
const digest = (file: string) => createHash("sha256").update(readFileSync(join(project, file))).digest("hex");
const source = "split-block.step";
try {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv,
		'import os,runpy,sys; sys.path[:0]=[os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]; runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(repo, "src/engine/cad"), join(repo, "scripts/dev/protected-healing-fixture.py"), join(project, source)], { stdio: "pipe" });
	const sourceHash = digest(source);
	const engine = new LocalEngine({
		projectDir: project, calibrate: false, geometry: new GeometryWorker(gmshEnv),
		runtime: { description: "CAD test", async run() { throw new Error("Review must not invoke a solver or mesh command."); },
			start() { throw new Error("Review must not start a solver."); } },
	});
	const original = validateBoundFaces(await engine.boundCadFaces(source, sourceHash, [0, 2]), sourceHash, [0, 2]);
	assert.equal(original.faces.length, 16);
	const top = original.faces.map(row => row.face).filter(face => face.bodyIndex === 0 && face.normal?.[2] === 1);
	const remote = original.faces.map(row => row.face).filter(face => face.bodyIndex === 2 && face.normal?.[2] === 1);
	assert.equal(top.length, 2);
	assert.equal(remote.length, 1);
	const store = engine.faceGroups();
	const group = (id: string, faces: typeof top) => {
		const result = store.save({ name: id, by: "user", how: "Fixture source selection", file: source, fileSha256: sourceHash, faces });
		return { id, evidenceId: result.evidence.evidenceId, evidenceSha256: result.evidenceSha256 };
	};
	const heater = group("heater", top), sink = group("sink", remote);
	const state = new ProjectState(project, "v2512");
	const members = original.faces.filter(row => row.face.bodyIndex === 0);
	const task = "native-face-rebinding";
	const service = new WorkflowDraftStore(project, new AttachmentStore(project, task));
	let draftSaved: Record<string, unknown> | undefined;
	const cad = new TaskCadWorkflow({ state, workflow: service, engine, saveDraft: draft => { draftSaved = structuredClone(draft); } });
	const modelViewIdentity = "f".repeat(64);
	const workflow = new TaskOcctPreprocessing(project, task, async identity => {
		if (identity !== modelViewIdentity) throw new Error("Changed model.");
		return { file: source, sha256: sourceHash };
	}, engine, cad);
	const report = await engine.inspectGeometry(source);
	const boundaries: SimulationSpec["boundaries"] = [
		{ id: "load", where: { kind: "faceGroup", id: heater.id }, condition: { kind: "surfacePower", powerW: 3 } },
		{ id: "ambient", where: { kind: "faceGroup", id: sink.id }, condition: { kind: "fixedTemperature", temperatureC: 25 } },
	];
	const sourceSpec: SimulationSpec = {
		schemaVersion: "0.1", title: "Native face binding fixture", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", format: "step", file: source, units: "mm", unitsConfirmedByUser: true,
			bodies: report.bodies.map((body, i) => ({ id: `part${i}`, cadName: body.cadName, role: "solid", material: "metal" })),
			faceGroups: [heater, sink] },
		materials: { metal: { kind: "solid", name: "Fixture metal", conductivity: { kind: "isotropic", wPerMK: 100 },
			densityKgPerM3: 2000, specificHeatJPerKgK: 900, source: { kind: "library", libraryId: "fixture-metal" } } },
		heatSources: [], boundaries, interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "gmsh", resolution: "medium", cellSizeMm: 0.3, maxCells: 10_000, boundaryLayers: false },
		execution: { cores: 1 }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
	};
	state.restoreDraft(sourceSpec);
	await workflow.act({ kind: "cad-occt-inventory", identity: modelViewIdentity });
	await workflow.act({ kind: "cad-occt-inspect", identity: modelViewIdentity, bodyIndex: 0, smallFeatureMm: 0.05 });
	const inspection = workflow.view(modelViewIdentity)?.inspection;
	assert.ok(inspection?.standard && inspection.nativeIdentity === "geometry");
	await workflow.act({ kind: "cad-occt-stage-protected", identity: modelViewIdentity, bodyIndex: 0,
		evidenceId: inspection.evidenceId, method: "unify-same-domain", faceIndices: members.map(row => row.nativeFaceIndex), toleranceMm: 1e-7 });
	const planId = cad.view()!.plan.id;
	await cad.act({ kind: "cad-create-candidate", planId });
	const candidate = cad.view()!;
	assert.equal(candidate.stage, "candidate", candidate.problem ?? "Missing candidate.");
	assert.ok(candidate.adoptionReviewId && candidate.candidate?.schemaVersion === 5, candidate.adoptionProblem ?? "Missing adoption review.");
	assert.deepEqual(candidate.faceRebinding, [{ id: "heater", sourceFaces: 2, candidateFaces: 1, areaMm2: 2 },
		{ id: "sink", sourceFaces: 1, candidateFaces: 1, areaMm2: 1 }]);
	assert.equal(draftSaved, undefined, "Candidate review must leave the active setup alone.");
	const sliver = group("partial", [top[0]]);
	assert.equal(sourceSpec.geometry.kind, "cad");
	await assert.rejects(reviewFaceRebinding(project, { ...sourceSpec.geometry, faceGroups: [sliver] }, [], candidate.candidate, engine, {}),
		/outside the named group/);
	const duplicate = group("duplicate", top);
	await assert.rejects(reviewFaceRebinding(project, { ...sourceSpec.geometry, faceGroups: [heater, duplicate] },
		[boundaries[0], { id: "overlapping-sink", where: { kind: "faceGroup", id: duplicate.id },
			condition: { kind: "fixedTemperature", temperatureC: 25 } }], candidate.candidate, engine, {}),
		/would carry both 'load' and 'overlapping-sink'/);
	await cad.act({ kind: "cad-adopt", planId, reviewedSettings: true, reviewId: candidate.adoptionReviewId });
	const adopted = state.spec();
	assert.ok(adopted?.geometry.kind === "cad", JSON.stringify(state.issues()));
	assert.deepEqual(adopted.boundaries, boundaries);
	assert.equal(adopted.geometry.file, candidate.candidate.outputFile);
	const rebound = adopted.geometry.faceGroups?.find(ref => ref.id === heater.id);
	assert.ok(rebound && rebound.evidenceId !== heater.evidenceId);
	const heat = store.load(rebound.evidenceId, rebound.evidenceSha256);
	assert.equal(heat.fileSha256, candidate.candidate.outputSha256);
	assert.equal(heat.faces.length, 1);
	assert.equal(heat.areaMm2, 2);
	const repairedIndex = candidate.candidate.bodyMapping.find(row => row.sourceIndex === 0)!.candidateIndex;
	const output = validateBoundFaces(await engine.boundCadFaces(adopted.geometry.file, candidate.candidate.outputSha256, [repairedIndex]),
		candidate.candidate.outputSha256, [repairedIndex]);
	const mergedFace = output.faces.find(row => row.face.faceIndex === heat.faces[0].faceIndex)!.nativeFaceIndex;
	const fragments = candidate.candidate.faceCorrespondence.filter(row => row.candidateFaceIndices.includes(mergedFace));
	const inverseBodies = candidate.candidate.bodyMapping.map(row => ({ ...row, sourceIndex: row.candidateIndex, candidateIndex: row.sourceIndex,
		sourceName: row.candidateName, candidateName: row.sourceName, sourcePath: row.candidatePath, candidatePath: row.sourcePath }));
	assert.equal(rebindFaceGroup(heat, output, original, inverseBodies, [{ bodyIndex: repairedIndex, sourceFaceIndex: mergedFace,
		candidateFaceIndices: fragments.map(row => row.sourceFaceIndex), sourceAreaMm2: heat.areaMm2,
		candidateAreasMm2: fragments.map(row => row.sourceAreaMm2), overlapAreasMm2: fragments.map(row => row.sourceAreaMm2),
		orientationPreserved: true }]).length, 2);
	const domain = await engine.previewThermalDomains(adopted);
	assert.ok(Math.abs(domain.faces.filter(face => face.patchId === "load").reduce((a, face) => a + face.areaMm2, 0) - 2) <= 1e-7);
	await cad.restoreHealing(planId);
	assert.deepEqual(state.draft, sourceSpec);
	assert.equal(digest(source), sourceHash);
	const shellFile = `${source}.shell.step`;
	const shellHash = digest(shellFile), shellIdentity = "e".repeat(64);
	const shellWorkflow = new TaskOcctPreprocessing(project, "native-shell-sewing", async identity => {
		if (identity !== shellIdentity) throw new Error("Changed shell model.");
		return { file: shellFile, sha256: shellHash };
	}, engine, cad);
	await shellWorkflow.act({ kind: "cad-occt-inspect-shell", identity: shellIdentity });
	const shell = shellWorkflow.view(shellIdentity)?.shell;
	assert.equal(shell?.pairs.length, 12);
	assert.ok(shell);
	const sew = { kind: "cad-occt-sew-shell" as const, identity: shellIdentity, carrierId: shell.carrierId, approvedFreeEdgePairs: shell.pairs };
	await assert.rejects(shellWorkflow.act({ ...sew, approvedFreeEdgePairs: sew.approvedFreeEdgePairs.slice(1) }), /Review and approve/);
	await shellWorkflow.act(sew);
	const sewn = shellWorkflow.view(shellIdentity)?.sewnShell;
	assert.ok(sewn?.model.file && sewn.model.sha256);
	assert.equal(sewn.edges, 12);
	assert.equal(digest(sewn.model.file), sewn.model.sha256);
	const exportRequest = { kind: "sewn-shell", identity: shellIdentity, modelId: sewn.model.id, format: "step" };
	assert.ok(cadExportRequest.safeParse(exportRequest).success);
	assert.equal(cadExportRequest.safeParse({ ...exportRequest, path: sewn.model.file }).success, false);
	const exportSignal = new AbortController().signal;
	await assert.rejects(shellWorkflow.exportSewnShell(shellIdentity, `sewn-shell-${"0".repeat(64)}`, exportSignal), /no longer matches/);
	const exportResult = await saveCadExport(homeLayout(project), undefined,
		() => shellWorkflow.exportSewnShell(shellIdentity, sewn.model.id, exportSignal),
		{ choose: async () => join(project, "exported-solid.step"), confirmEditingCopy: async () => { throw new Error("Exact STEP copy must not require editing confirmation."); } }, exportSignal);
	assert.equal(exportResult?.quality, "exact");
	assert.equal(exportResult?.bodies, 1);
	assert.equal(digest("exported-solid.step"), sewn.model.sha256);
	assert.equal(digest(shellFile), shellHash);
	assert.deepEqual(state.draft, sourceSpec);
	console.log("PASS desktop candidate workflow with real OCP and Gmsh: protected healing, bidirectional named face rebinding, retained heat input, incomplete coverage refusal, restoration, and standalone shell review, preview model and exact STEP export.");
} finally {
	rmSync(project, { recursive: true, force: true });
}
