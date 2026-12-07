/** Actual tools → Engines → LocalEngine → project boundary → OCC. No model or solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { createThermalTools } from "../src/agent/tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import type { AppUi } from "../src/engine/types.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import type { ProjectGeometryEvidence, ProjectSplitPreview } from "../src/engine/cad/project-diagnostics.ts";
import type { GeometrySplitApplied } from "../src/engine/cad/revisions.ts";

const root = resolve(import.meta.dirname, "..");
const envScript = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
if (!existsSync(envScript)) throw new Error("This test requires the installed gmsh runtime.");
const projectDir = mkdtempSync(join(tmpdir(), "thermal-diagnostic-tools-"));
const originalFetch = globalThis.fetch;
let networkCalls = 0, solverCalls = 0, userReviews = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("Network is prohibited in this isolated geometry test."); };
const runtime: RuntimeAdapter = {
	description: "prohibited solver test runtime",
	async run() { solverCalls++; throw new Error("No solver or mesh command is authorized in this test."); },
	start() { solverCalls++; throw new Error("No solver is authorized in this test."); },
};
const sourceResources = resolveResources(false, "unused", root);
const worker = new GeometryWorker(envScript, { script: sourceResources.geometryWorker });
const openfoam = new LocalEngine({ projectDir, runtime, geometry: worker, calibrate: false, localModelBytes: async () => 0 });
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const state = new ProjectState(projectDir, "v2512");
const ui: AppUi = {
	async reviewSpec() { userReviews++; return { confirmed: false, feedback: "This test does not authorize a simulation." }; },
	async chooseMesh() { throw new Error("Geometry diagnosis must not open mesh selection."); },
	async showView() {},
};
const tools = new Map(createThermalTools({ engine, state, ui }).map(t => [t.name, t]));
async function call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
	const blocked = state.gate(name, args);
	if (blocked) throw new Error(blocked);
	const tool = tools.get(name);
	assert.ok(tool, `Missing registered tool ${name}`);
	assert.ok(Value.Check(tool.parameters, args), `Tool schema rejected ${name}: ${JSON.stringify(args)}`);
	return tool.execute(`offline-${name}`, args as never, signal, undefined, undefined as never);
}

try {
	mkdirSync(join(projectDir, "cad"));
	const file = join(projectDir, "cad/analytic.step");
	execFileSync("bash", ["-c", '. "$1"; exec "${GMSH_PYTHON:-python3}" -I -B "$2" "$3"', "fixture", envScript, join(root, "scripts/dev/geometry-evidence-fixtures.py"), file], { stdio: "pipe" });
	const hash = () => createHash("sha256").update(readFileSync(file)).digest("hex");
	const originalHash = hash();
	// Deliberately incomplete CAD draft: diagnosis must work before a full spec exists.
	state.applyChanges([{ path: "/geometry", value: { kind: "cad", file: "cad/analytic.step", format: "step" }, source: "user", rationale: "Uploaded the small analytic fixture." }]);
	const originalDraft = structuredClone(state.draft);
	const originalStateHash = state.hash();
	const initialGate = state.gate("generate_case", {});
	assert.match(initialGate ?? "", /review_spec/);
	const probe = await call("probe_geometry", { file: "cad/analytic.step", sections: [{ axis: "z", positionMm: 15 }] });
	const evidence = probe.details as ProjectGeometryEvidence;
	assert.equal(evidence.totals.bodies, 2); assert.equal(evidence.source.sha256, originalHash);
	assert.ok(existsSync(join(projectDir, evidence.evidenceFile)));
	assert.equal(JSON.parse(readFileSync(join(projectDir, evidence.evidenceFile), "utf8")).evidenceId, evidence.evidenceId);
	assert.ok(JSON.stringify(probe.content).includes(evidence.evidenceFile), "The agent must receive the saved evidence path.");
	const preflight = await call("preflight_model", { includeGeometry: true, includeResources: true, sections: [{ axis: "x", positionMm: 5 }] });
	const report = preflight.details as { geometry: ProjectGeometryEvidence; resources?: unknown; findings: unknown[] };
	assert.equal(report.geometry.totals.bodies, 2); assert.ok(report.findings.length > 0);
	assert.equal(report.resources, undefined, "Incomplete drafts must not launch a resource estimate requiring a complete spec.");
	assert.ok(existsSync(join(projectDir, report.geometry.evidenceFile)));
	const previewResponse = await call("preview_geometry_split", { file: "cad/analytic.step", axis: "z", positionMm: 15 });
	const preview = previewResponse.details as ProjectSplitPreview;
	assert.equal(preview.after.bodies, 3); assert.equal(preview.file, "cad/analytic.step");
	assert.equal(existsSync(join(projectDir, "cad/candidate.step")), false);
	const revisionResponse = await call("create_geometry_revision", { previewId: preview.previewId, sourceSha256: preview.source.sha256, outputFile: "cad/candidate.step" });
	const revision = revisionResponse.details as GeometrySplitApplied;
	assert.equal(revision.outputFile, "cad/candidate.step");
	assert.equal(JSON.parse(readFileSync(join(projectDir, revision.metadataFile), "utf8")).specApplied, false);
	assert.equal(hash(), originalHash); assert.equal(state.hash(), originalStateHash); assert.deepEqual(state.draft, originalDraft);
	assert.equal(state.gate("generate_case", {}), initialGate);
	await assert.rejects(call("review_spec", { summary: "Attempting to approve a candidate without a chosen mesh." }), /choose_mesh/);
	assert.match(state.gate("run_solver", { action: "start" }) ?? "", /mesh_case/);
	assert.equal(userReviews, 0);
	const candidate = (await call("probe_geometry", { file: revision.outputFile })).details as ProjectGeometryEvidence;
	assert.equal(candidate.totals.bodies, 3);
	assert.ok(Math.abs(candidate.totals.volumeMm3 - evidence.totals.volumeMm3) < 1e-3);
	await assert.rejects(call("create_geometry_revision", { previewId: preview.previewId, sourceSha256: preview.source.sha256, outputFile: "cad/analytic.step" }), /overwrite/);
	await assert.rejects(call("probe_geometry", { file: "../outside.step" }), /traversal/);
	assert.equal(hash(), originalHash); assert.deepEqual(state.draft, originalDraft);
	console.log("ok  registered tools through Engines/LocalEngine/OCC: persisted evidence, incomplete preflight, preview/new STEP, source and draft unchanged, review/run gates preserved");

	// Exercise packaged resource resolution and Python -I sibling imports separately.
	const packagedDir = join(projectDir, "packaged-resources"); mkdirSync(packagedDir);
	for (const filename of ["worker.py", "geometry_diagnostics.py", "geometry_revisions.py", "overlap_repair.py", "preview_tessellation.py", "worker_progress.py", "model_cache.py", "overlap_workspace.py", "overlap_inspection.py", "mesh_interfaces.py", "mesh_partition_diagnostics.py", "tet_boundary_refinement.py", "msh_ascii.py", "gmsh_failure.py", "geometry_memory.py", "cover_planform.py", "surface_patches.py", "thermal_domains.py"]) copyFileSync(join(root, "src/engine/cad", filename), join(packagedDir, filename));
	const packagedResources = resolveResources(true, packagedDir, "unused");
	const packagedWorker = new GeometryWorker(envScript, { script: packagedResources.geometryWorker });
	const packaged = await packagedWorker.probe({ file, sections: [{ axis: "y", positionMm: 10 }] }, join(projectDir, "packaged-work"));
	assert.equal(packaged.totals.bodies, 2);
	const packagedPreview = await packagedWorker.preview(file, join(projectDir, "packaged-work"));
	assert.equal(packagedPreview.bodies, 2);
	assert.equal(packagedPreview.tessellation, "cad");
	assert.ok(packagedPreview.patches.every(p => p.triangles.length > 0));
	assert.equal(networkCalls, 0); assert.equal(solverCalls, 0);
	console.log("ok  packaged resource layout loads geometry/preview sibling Python modules under -I; no network, model, mesher or solver calls");
} finally { globalThis.fetch = originalFetch; rmSync(projectDir, { recursive: true, force: true }); }
