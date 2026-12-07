/** Real registered tool → Gmsh/OCC → OpenFOAM mesh utilities, on disposable STEP fixtures. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { createThermalAgent } from "../src/agent/session.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { TaskCadWorkflow } from "../src/app/main/simulation-workflow/cad-workflow.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { EnvScriptRuntime, LauncherRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { ProjectGeometryEvidence } from "../src/engine/cad/project-diagnostics.ts";

const root = resolve(import.meta.dirname, "..");
const gmshEnv = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
const foamEnv = process.env.THERMAL_OPENFOAM_ENV;
const foamLauncher = join(root, ".thermal-home/runtime/OpenFOAM-v2512.app/Contents/Resources/etc/openfoam");
assert.ok(existsSync(gmshEnv) && (foamEnv ? existsSync(foamEnv) : existsSync(foamLauncher)), "This test needs Gmsh and OpenFOAM.");
const work = mkdtempSync(join(tmpdir(), "thermal-mesh-prep-"));
const guiFixture = process.argv.includes("--gui-fixture");
const home = homeLayout(join(work, guiFixture ? "gui-home" : "home"));
const project = guiFixture ? join(home.projects, "default") : join(work, "project");
ensureHome(home);
mkdirSync(project, { recursive: true });
const env = childEnv(home);
const foam = foamEnv ? new EnvScriptRuntime(foamEnv, env) : new LauncherRuntime(foamLauncher, env);
const commands: string[] = [];
const runtime: RuntimeAdapter = {
	description: foam.description,
	run(command, opts) {
		assert.match(command, /^(gmshToFoam|splitMeshRegions|checkMesh|blockMesh)\b/, "Only mesh utilities may run");
		commands.push(command);
		return foam.run(command, opts);
	},
	start() { throw new Error("The solver must not start during mesh preparation."); },
};
const engine = new LocalEngine({ projectDir: project, runtime, geometry: new GeometryWorker(gmshEnv, { env }),
	calibrationFile: join(work, "must-not-calibrate.json"), localModelBytes: async () => 0 });
const state = new ProjectState(project, "v2512");
const guiTask = guiFixture ? new TaskStore(project) : undefined;
const workflow = new WorkflowDraftStore(project, new AttachmentStore(project, guiTask?.active.id ?? "mesh-task"));
let savedDraft: Record<string, unknown> | undefined;
function openCad() {
	return new TaskCadWorkflow({ state, workflow, engine, saveDraft: draft => { savedDraft = structuredClone(draft); } });
}
let cadWorkflow = openCad();
const tools = new Map(createThermalTools({ engine, state, cadWorkflow, ui: {
	async reviewSpec() { throw new Error("Isolated mesh preparation should not approve the current spec."); },
	async chooseMesh() { throw new Error("Isolated mesh preparation should use the current mesh settings."); },
	async showView() {},
} }).map(tool => [tool.name, tool]));
async function call(name: string, args: Record<string, unknown>) {
	assert.equal(state.gate(name, args), undefined);
	const tool = tools.get(name)!;
	assert.ok(Value.Check(tool.parameters, args));
	return (await tool.execute(name, args as never, undefined, undefined, undefined as never)).details;
}
const digest = (file: string) => createHash("sha256").update(readFileSync(join(project, file))).digest("hex");
const fixtureScript = `
import os, sys
sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber("General.Terminal", 0)
for filename, start in [(sys.argv[1], 10), (sys.argv[2], 9)]:
    gmsh.model.add(filename)
    gmsh.model.occ.addBox(0, 0, 0, 10, 10, 10)
    gmsh.model.occ.addBox(start, 0, 0, 10, 10, 10)
    gmsh.model.occ.synchronize()
    gmsh.write(filename)
gmsh.finalize()
`;
const solid = (name: string, wPerMK: number) => ({ kind: "solid" as const, name, densityKgPerM3: 2700,
	specificHeatJPerKgK: 900, conductivity: { kind: "isotropic" as const, wPerMK }, source: { kind: "library" as const, libraryId: name } });
function setup(file: string, evidence: ProjectGeometryEvidence): SimulationSpec {
	return { schemaVersion: "0.1", title: "Touching solids", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: evidence.bodies.map((body, index) => ({
			cadName: body.cadName, id: index ? "right" : "left", role: "solid" as const, material: index ? "pc" : "al",
		})) }, materials: { al: solid("Aluminium", 205), pc: solid("Polycarbonate", 0.2) },
		heatSources: [{ id: "power", body: "left", powerW: 1 }],
		boundaries: [{ id: "sink", where: { kind: "bodyFace", body: "right", side: "xMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } }],
		interfaces: [{ between: ["left", "right"], resistance: { kind: "perfectContact" } }],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "rectilinear", resolution: "medium", cellSizeMm: 2.5, maxCells: 20_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
}
type Result = { status: string; clear?: boolean; problems?: string[]; evidenceFile?: string;
	mesh?: { conformalInterfaces?: Array<{ regions: string[]; faces: number }> }; candidate?: { outputFile: string } };
let keepFixture = false;
try {
	execFileSync("bash", ["-c", '. "$1"; exec "$GMSH_PYTHON" -I -B -c "$2" "$3" "$4"', "fixture", gmshEnv, fixtureScript,
		join(project, "touch.step"), join(project, "overlap.step")], { env, stdio: "pipe" });
	if (guiTask) {
		const file = "overlap.step";
		const probe = await engine.probeGeometry({ file });
		const left = probe.bodies.find(body => body.minMm[0] < 1)!;
		const right = probe.bodies.find(body => body !== left)!;
		state.restoreDraft(setup(file, probe));
		guiTask.rename(guiTask.active.id, "Isolated CAD repair approval");
		guiTask.checkpoint({ draft: state.draft });
		await cadWorkflow.propose({ file, sourceSha256: probe.source.sha256, probeEvidenceId: probe.evidenceId,
			retainBodyIndex: left.index, trimBodyIndex: right.index,
			description: "Keep the hot block. Trim the overlapping end of the cooled block within the measured window.",
			boundsMm: { min: [8.9, -0.1, -0.1], max: [10.1, 10.1, 10.1] } });
		const fresh = guiTask.create("Fresh STEP inspection");
		const freshState = new ProjectState(project, "v2512");
		freshState.draft.geometry = { kind: "cad", file, format: "step" };
		guiTask.checkpoint({ draft: freshState.draft }, fresh);
		symlinkSync(join(root, ".thermal-home", "runtime"), home.runtime, "dir");
		keepFixture = true;
		console.log(home.root);
	} else {
		for (const file of ["touch.step", "overlap.step"]) {
			const originalHash = digest(file);
			state.draft.geometry = { kind: "cad", file, format: "step" };
			const diagnosis = await call("prepare_conformal_mesh", { action: "inspect" }) as Result;
			assert.equal(diagnosis.status, file === "touch.step" ? "inspected" : "blocked", JSON.stringify(diagnosis));
			assert.equal(diagnosis.clear, file === "touch.step");
			const evidence = await call("probe_geometry", { file }) as ProjectGeometryEvidence;
			state.restoreDraft(setup(file, evidence));
			const draftHash = state.hash();
			if (file === "overlap.step") {
				const failed = await call("prepare_conformal_mesh", { action: "mesh" }) as Result;
				assert.equal(failed.status, "blocked");
				assert.match(failed.problems?.join(" ") ?? "", /overlap/i);
			}
			let result: Result;
			if (file === "touch.step") {
				result = await call("prepare_conformal_mesh", { action: "mesh" }) as Result;
				assert.equal(state.hash(), draftHash);
			} else {
				state.draft.geometry = { kind: "cad", file, format: "step" };
				const incompleteHash = state.hash();
				const left = evidence.bodies.find(body => body.minMm[0] < 1)!;
				const right = evidence.bodies.find(body => body !== left)!;
				const refused = await call("prepare_conformal_mesh", { action: "repair_and_mesh" }) as Result;
				assert.equal(refused.status, "blocked");
				const proposal = await call("prepare_conformal_mesh", {
					action: "propose_repair", repair: { sourceSha256: originalHash, probeEvidenceId: evidence.evidenceId,
						retainBodyIndex: left.index, trimBodyIndex: right.index, description: "Keep the left body and trim the right edge of the overlap.",
						boundsMm: { min: [8.9, -0.1, -0.1], max: [10.1, 10.1, 10.1] } },
				}) as { status: string; plan: { id: string } };
				assert.equal(proposal.status, "repair_review", JSON.stringify(proposal));
				const planId = proposal.plan.id;
				assert.equal(cadWorkflow.view()?.stage, "review");
				assert.equal(savedDraft, undefined);
				const other = new TaskCadWorkflow({ state, engine, workflow: new WorkflowDraftStore(project, new AttachmentStore(project, "other-task")),
					saveDraft: () => { throw new Error("Unexpected draft write"); } });
				await assert.rejects(other.act({ kind: "cad-create-candidate", planId }), /no longer current/);
				state.applyChanges([{ path: "/title", value: "Changed after review", source: "user", rationale: "Test draft edit." }]);
				await assert.rejects(cadWorkflow.act({ kind: "cad-create-candidate", planId }), /setup or selected STEP changed/);
				state.restoreDraft({ ...state.draft, title: setup(file, evidence).title });
				assert.equal(state.hash(), incompleteHash);
				assert.equal(cadWorkflow.view()?.stage, "review");
				await cadWorkflow.act({ kind: "cad-create-candidate", planId });
				const created = cadWorkflow.view();
				assert.equal(created?.stage, "candidate", JSON.stringify(created));
				assert.match(created.adoptionProblem ?? "", /material and role/);
				assert.equal(state.hash(), incompleteHash);
				state.restoreDraft(setup(file, evidence));
				assert.match(cadWorkflow.view()?.stale ?? "", /Recheck/);
				await cadWorkflow.act({ kind: "cad-review-candidate", planId, ...cadWorkflow.view()!.currentSetup! });
				const view = cadWorkflow.view()!;
				assert.equal(view.stage, "candidate");
				assert.equal(view.adoptionProblem, undefined);
				assert.equal(view.candidate?.outputFile, created.candidate?.outputFile);
				assert.equal(state.hash(), draftHash);
				assert.ok(view.candidate && existsSync(join(project, view.candidate.outputFile)));
				for (const path of [view.candidate.outputFile, view.candidate.outputFile.toUpperCase(), ".thermal/alias/../" + view.candidate.outputFile.split("/").slice(1).join("/")]) {
					const geometry = { ...state.spec()!.geometry, file: path };
					await assert.rejects(call("update_spec", { changes: [{ path: "/geometry", value: geometry, source: "user", rationale: "Attempt direct adoption." }] }), /Adopt repaired STEP/);
					await assert.rejects(call("update_spec", { changes: [{ path: "/geometry/file", value: path, source: "user", rationale: "Attempt direct adoption." }] }), /Adopt repaired STEP/);
				}
				assert.equal(await cadWorkflow.verifyPreview(planId, true), view.candidate.outputFile);
				cadWorkflow = openCad();
				assert.equal(cadWorkflow.view()?.stage, "candidate");
				await assert.rejects(cadWorkflow.act({ kind: "cad-create-candidate", planId }), /no longer matches/);
				await assert.rejects(cadWorkflow.act({ kind: "cad-adopt", planId, reviewId: view.adoptionReviewId!, reviewedSettings: false }), /no longer matches/);
				const input = readFileSync(join(project, file));
				writeFileSync(join(project, file), Buffer.concat([input, Buffer.from("\n")]));
				await assert.rejects(cadWorkflow.act({ kind: "cad-adopt", planId, reviewId: view.adoptionReviewId!, reviewedSettings: true }), /STEP bytes changed/);
				assert.equal(state.hash(), draftHash);
				writeFileSync(join(project, file), input);
				await cadWorkflow.act({ kind: "cad-adopt", planId, reviewId: view.adoptionReviewId!, reviewedSettings: true });
				assert.equal(cadWorkflow.view()?.stage, "adopted");
				assert.deepEqual(savedDraft, state.draft);
				const adopted = state.spec()!;
				assert.deepEqual(adopted.materials, setup(file, evidence).materials);
				assert.deepEqual(adopted.boundaries, setup(file, evidence).boundaries);
				assert.deepEqual(adopted.heatSources, setup(file, evidence).heatSources);
				const meshAction = { kind: "cad-prepare-mesh" as const, planId, specHash: state.hash(), meshRevision: 0 };
				await cadWorkflow.act(meshAction);
				result = cadWorkflow.view()!.mesh!;
				await assert.rejects(cadWorkflow.act(meshAction), /no longer matches/);
				const candidate = cadWorkflow.view()!.candidate!;
				const agent = await createThermalAgent({ state, engine, cadWorkflow, projectDir: project, agentDir: home.agent,
					skillsDir: join(root, "skills"), runtimeVersion: "v2512",
					ui: { async reviewSpec() { throw new Error("No simulation approval expected."); },
						async chooseMesh() { throw new Error("No simulation approval expected."); }, async showView() {} } });
				try {
					const runner = agent.session.extensionRunner!;
					const gate = () => runner.emitToolCall({ type: "tool_call", toolCallId: "audit-case", toolName: "generate_case", input: {} });
					assert.match((await gate())?.reason ?? "", /review_spec/);
					state.markMeshChosen();
					state.markConfirmed();
					assert.equal((await gate())?.block, undefined);
					for (const [path, reason] of [
						[file, /STEP bytes changed/], [candidate.outputFile, /STEP bytes changed/],
						[result.evidenceFile!, /strict mesh evidence no longer matches/],
					] as const) {
						const artifact = join(project, path);
						const original = readFileSync(artifact);
						writeFileSync(artifact, Buffer.concat([original, Buffer.from("\n")]));
						const rejected = await gate();
						assert.equal(rejected?.block, true);
						assert.match(rejected?.reason ?? "", reason);
						writeFileSync(artifact, original);
					}
					state.restoreDraft(adopted);
				} finally { await agent.dispose(); }
			}
			assert.equal(result.status, "mesh_verified", JSON.stringify(result));
			assert.ok(result.mesh?.conformalInterfaces?.some(item => item.faces > 0 && item.regions.includes("left") && item.regions.includes("right")));
			assert.match(result.evidenceFile ?? "", /^\.thermal\/mesh-preparations\/mesh-/);
			assert.ok(result.evidenceFile && existsSync(join(project, result.evidenceFile)));
			assert.equal(digest(file), originalHash);
			assert.equal(state.caseDir, undefined);
			assert.match(state.gate("generate_case", {}) ?? "", /review_spec/);
			assert.match(state.gate("run_solver", { action: "start" }) ?? "", /mesh_case/);
			console.log(`PASS ${file}: ${result.status}, ${result.mesh!.conformalInterfaces![0]!.faces} shared faces`);
		}
		assert.equal(commands.filter(command => command.startsWith("checkMesh")).length, 2);
		assert.ok(commands.filter(command => command.startsWith("checkMesh")).every(command => command.includes("-allTopology") && command.includes("-allGeometry")));
		assert.equal(existsSync(join(work, "must-not-calibrate.json")), false);
	}
} finally {
	if (!keepFixture) rmSync(work, { recursive: true, force: true });
}
