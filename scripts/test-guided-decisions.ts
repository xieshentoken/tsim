import { cadAdoptionSetupGuidance, cadFailureGuidance } from "../src/app/shared/cad-failure-guidance.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { meshOptionChanges } from "../src/agent/mesh-choice-settings.ts";
import { GuidedMesh } from "../src/app/main/simulation-workflow/guided-mesh.ts";
import { GuidedRepair, repairBounds } from "../src/app/main/simulation-workflow/guided-repair.ts";
import type { TaskCadWorkflow } from "../src/app/main/simulation-workflow/cad-workflow.ts";
import type { MeshOption, MeshOptionsReport, SimulationEngine } from "../src/engine/types.ts";
import type { GeometryBodyEvidence } from "../src/engine/cad/diagnostics.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-guided-decisions-")));
try {
	const projectDir = join(root, "project"); mkdirSync(join(projectDir, "cad"), { recursive: true });
	const bytes = "ISO-10303-21;\nEND-ISO-10303-21;\n"; const digest = createHash("sha256").update(bytes).digest("hex");
	writeFileSync(join(projectDir, "cad/source.step"), bytes);
	const attachments = new AttachmentStore(projectDir, "guided"); const workflow = new WorkflowDraftStore(projectDir, attachments);
	await workflow.selectLocalModel({ revision: 0, file: "cad/source.step", name: "source.step", sha256: digest });
	const state = new ProjectState(projectDir, "v2512");
	const spec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
	spec.geometry = { kind: "cad", file: "cad/source.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "Plate", material: Object.keys(spec.materials)[0], role: "solid" }] };
	state.restoreDraft(spec);
	const option: MeshOption = { id: "gmsh-fine", scheme: "gmsh", level: "fine", label: "Tetrahedra · fine", detail: "measured feature estimate", cellSizeMm: 0.25, cells: 400, fluidCells: 0, memoryGB: 0.1, runtimeMinutes: [1, 2], cores: 1, available: true, fits: true };
	const report = { options: [option], notes: [], memoryBudgetGB: 8 } as unknown as MeshOptionsReport;
	let estimates = 0; let persisted = 0; let duringEstimate: (() => void) | undefined;
	const engine = { async meshOptions(_spec: SimulationSpec, opts: { diagnosticOnly?: boolean; skipCalibration?: boolean }) { estimates++; assert.equal(opts.diagnosticOnly, true); assert.equal(opts.skipCalibration, true); duringEstimate?.(); return report; } };
	let mesh = new GuidedMesh(state, workflow, engine, () => { persisted++; });
	assert.equal(mesh.chosen(), false);
	await Promise.all([mesh.estimate(), mesh.estimate()]); assert.equal(estimates, 1);
	const identity = mesh.identity();
	await assert.rejects(mesh.select(identity, "absent"), /unavailable/);
	await mesh.select(identity, option.id);
	assert.equal(state.spec()?.mesh.cellSizeMm, 0.25); assert.equal(state.spec()?.mesh.resolution, "fine"); assert.equal(state.spec()?.mesh.mesher, "gmsh");
	assert.equal(state.spec()?.execution?.cores, 1); assert.equal(mesh.chosen(), true); assert.equal(persisted, 1);
	await mesh.select(identity, option.id); assert.equal(persisted, 1, "repeat delivery must reuse selection");
	// Reopening the estimator exposes fresh options even when the current parameters were chosen already.
	await mesh.estimate(); assert.ok(mesh.view().report); assert.equal(mesh.view().selected, undefined);
	await mesh.select(mesh.identity(), option.id); assert.ok(mesh.view().selected);
	state.restoreDraft(state.draft);
	mesh = new GuidedMesh(state, workflow, engine, () => {}); assert.equal(mesh.chosen(), true, "persisted exact-input choice survives reopening");
	state.applyChanges([{ path: "/title", value: "Changed conditions", source: "user", rationale: "fixture" }]);
	assert.equal(mesh.chosen(), false); await assert.rejects(mesh.select(identity, option.id), /expired/);
	duringEstimate = () => state.applyChanges([{ path: "/title", value: "Changed in flight", source: "user", rationale: "fixture" }]);
	await assert.rejects(mesh.estimate(), /changed during estimation/); assert.equal(mesh.view().report, undefined); duringEstimate = undefined;
	await mesh.estimate(); const stale = mesh.identity(); writeFileSync(join(projectDir, "cad/source.step"), "CHANGED");
	await assert.rejects(mesh.select(stale, option.id), /STEP or operating conditions changed/); writeFileSync(join(projectDir, "cad/source.step"), bytes);
	assert.throws(() => meshOptionChanges(state.spec()!, { ...option, fits: false }), /available mesh/);

	const body = (index: number, cadName: string): GeometryBodyEvidence => ({ index, cadName, minMm: [0, 0, 0], maxMm: [10, 10, 1], bboxMinExtentMm: 1, volumeMm3: 100, surfaceMm2: 240, faceCount: 6, boundaryShellCount: 1 });
	const a = body(0, "Plate"), b = body(1, "Air"); const bounds = repairBounds([a, b]); assert.ok(bounds.min.every(v => v < 0)); assert.ok(bounds.max[2] > 1);
	let proposals = 0; let candidates = 0; let measured = 0; let cadStage = "cancelled";
	const cad = { appliedCandidate: () => undefined, sourceFile: () => "cad/source.step", view: () => ({ stage: cadStage, stale: undefined }),
		async propose(input: { retainBodyIndex: number; trimBodyIndex: number }) { proposals++; assert.equal(input.retainBodyIndex, 1); assert.equal(input.trimBodyIndex, 0); return { id: "plan" }; },
		async act(action: { kind: string }) { assert.equal(action.kind, "cad-create-candidate"); candidates++; cadStage = "candidate"; },
	} as unknown as TaskCadWorkflow;
	const repairEngine = { async inspectGeometry() { return { bodyCount: 2, bodies: [a, b], overlapCheck: { complete: true }, geometryIssues: [], overlaps: [{ a: "Plate", b: "Air", volumeMm3: 0.5 }] }; },
		async probeGeometry() { return { evidenceId: "probe", source: { sha256: digest }, limits: { bodiesTruncated: false }, bodies: [a, b] }; },
		async measureLocalOverlap() { measured++; return { repairEligible: true, blockers: [], evidenceId: "overlap" }; },
	} as unknown as SimulationEngine;
	let repair = new GuidedRepair(state, workflow, repairEngine, cad); await repair.investigate();
	const decision = repair.view()!; assert.equal(decision.status, "decision", decision.diagnosticDetail ?? decision.message); assert.equal(proposals, 0, "ambiguous ownership must wait");
	await assert.rejects(repair.trim(decision.identity, decision.pairs[0].id, 1, false), /confirm its impact/);
	await assert.rejects(repair.trim(decision.identity, decision.pairs[0].id, 3, true), /retained occurrence/);
	await repair.trim(decision.identity, decision.pairs[0].id, 1, true);
	assert.equal(measured, 1); assert.equal(proposals, 1); assert.equal(candidates, 1); assert.equal(repair.view()?.status, "candidate");
	await repair.trim(decision.identity, decision.pairs[0].id, 1, true); assert.equal(candidates, 1);
	const repairFile = join(projectDir, ".thermal", "simulation-workflow", workflow.taskId, "guided-repair.json");
	const legacyRepair = JSON.parse(readFileSync(repairFile, "utf8"));
	legacyRepair.view.message = "候选已独立重读；预览并单独批准采用后重新检查和验网。";
	legacyRepair.view.pairs[0].a.cadName = "用户部件名";
	legacyRepair.view.pairs[0].materials[0] = { name: "用户材料名", material: "未分配", role: "solid" };
	legacyRepair.view.pairs[0].materials[1] = { name: "未指定部件", material: "未分配", role: "未确认" };
	writeFileSync(repairFile, JSON.stringify(legacyRepair));
	const legacyBytes = readFileSync(repairFile, "utf8");
	repair = new GuidedRepair(state, workflow, repairEngine, cad); assert.equal(repair.view()?.status, "candidate");
	assert.match(repair.view()!.message, /independently reread/);
	assert.equal(repair.view()!.pairs[0].a.cadName, "用户部件名");
	assert.equal(repair.view()!.pairs[0].materials[0].material, "未分配", "Assigned user material names are not translated.");
	assert.equal(repair.view()!.pairs[0].materials[1].material, "Unassigned");
	assert.equal(repair.view()!.pairs[0].materials[1].role, "Unconfirmed");
	assert.equal(readFileSync(repairFile, "utf8"), legacyBytes, "Reopening translates only known app status copy without rewriting evidence.");
	cadStage = "cancelled"; assert.equal(repair.view()?.status, "blocked", "cancelled candidate cannot unlock preparation");
	state.applyChanges([{ path: "/title", value: "new inputs", source: "user", rationale: "fixture" }]);
	await assert.rejects(repair.trim(decision.identity, decision.pairs[0].id, 1, true), /current source-bound/);
	const awaitingAssignments = cadAdoptionSetupGuidance("Set the source STEP and assign each source instance a material and role in the setup before adopting a repaired replacement.");
	assert.match(awaitingAssignments!, /candidate was generated and passed geometry verification/);
	assert.match(awaitingAssignments!, /assign materials and roles/);
	assert.doesNotMatch(awaitingAssignments!, /cannot complete a safe repair|correct the source STEP/);
	assert.equal(cadAdoptionSetupGuidance("Protected material occupancy: OCCT failed"), undefined);
	assert.equal(cadAdoptionSetupGuidance("The candidate source hash differs from the current review"), undefined);
	const rawError = "LocalBooleanError /private/tmp/sensitive/repair.out.json Protected material occupancy BOPAlgo_AlertEmptyShape";
	assert.match(cadFailureGuidance(rawError), /material occupancy protection checks/);
	assert.doesNotMatch(cadFailureGuidance(rawError), /private\/tmp|BOPAlgo|LocalBooleanError/);
	assert.match(cadFailureGuidance("Local trim did not retain one valid solid; changes that split or consume the body are unsupported."), /split or consume a whole component/);
	console.log("PASS guided mesh/repair identities, engine parameters, no calibration, stale/reopen/repeat and explicit ownership gates");
} finally { rmSync(root, { recursive: true, force: true }); }
