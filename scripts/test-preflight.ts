/** Public tool/state behaviour: no provider, CAD worker, mesh or solver is run. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Value } from "typebox/value";
import { createThermalTools } from "../src/agent/tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { buildPreflight, diagnoseFailure } from "../src/engine/preflight.ts";
import { diagnosticText, DIAGNOSTIC_TEXT_BYTES } from "../src/agent/diagnostic-tools.ts";
import { SYSTEM_PROMPT } from "../src/agent/system-prompt.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { GeometryProbeResult } from "../src/engine/cad/diagnostics.ts";
import type { AppUi, MeshDecision, MeshOptionsReport, ResourceEstimate, SimulationEngine } from "../src/engine/types.ts";

const load = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")) as SimulationSpec;
const state = new ProjectState("/tmp/preflight-behaviour", "v2512");
const spec = load("examples/cold-plate.spec.json");
const estimate: ResourceEstimate = { cells: 1000, memoryGB: 1, runtimeMinutes: [1, 2], cores: 1, timingSource: "offline fixture", fitsBudget: true, conflicts: [], notes: [] };
const meshOptions: MeshOptionsReport = {
	machine: { cpu: "Fixture", logicalCores: 4, performanceCores: 4, memoryGB: 32, platform: "darwin" },
	timing: { fluid: 1e-6, solid: 1e-6, speedup: [1], source: "fixture" }, memoryBudgetGB: 28.4, notes: [],
	options: [{ id: "huge", scheme: "gmsh", level: "coarse", label: "Coarse tetrahedra", detail: "Synthetic over-budget candidate", cells: 130e6, fluidCells: 100e6, memoryGB: 259.4, runtimeMinutes: [60, 120], cores: 1, available: true, fits: false, reason: "Exceeds memory budget" }],
};
const probe: GeometryProbeResult = { schemaVersion: 1, source: { sha256: "a".repeat(64), sizeBytes: 42, lengthUnit: "mm", coordinateUnit: "mm" }, measuredAt: new Date().toISOString(), durationMs: 1, totals: { bodies: 1, volumeMm3: 10 }, bodies: [], sections: [], limitations: ["Sections are sampled evidence."], limits: { maxBodies: 32, maxSections: 12, maxSectionFaces: 64, maxTimeMs: 60_000, maxOutputBytes: 2 ** 21, bodiesTruncated: false } };
let probeFailure = "", resourceFailure = "", meshingFailure = "", generationFailure = "";
let calls = 0, reviews = 0;
let decision: MeshDecision = { cancelled: true, feedback: "Diagnose alternatives without running." };
const engine = {
	async probeGeometry(_job: unknown, opts?: { timeoutMs?: number }) { assert.equal(opts?.timeoutMs, 60_000, "Probe execution retains its 60-second budget, including warm BREP loading."); calls++; if (probeFailure) throw new Error(probeFailure); return structuredClone(probe); },
	async estimateResources() { calls++; if (resourceFailure) throw new Error(resourceFailure); return structuredClone(estimate); },
	async meshOptions() { calls++; return structuredClone(meshOptions); },
	async generateCase() { calls++; if (generationFailure) throw new Error(generationFailure); return { caseDir: "/tmp/preflight-behaviour/cases/a", files: [] }; },
	async mesh() { calls++; if (meshingFailure) throw new Error(meshingFailure); return { cells: 1000, regions: [], checkMeshPassed: false, problems: ["checkMesh: negative-volume cell"] }; },
	async runStatus(runId: string) { calls++; return { runId, state: "stopped", logTail: [] }; },
	async verify() { calls++; return [{ name: "Temperatures", status: "warning", detail: "Temperature undershoot requires review." }]; },
	async readVerificationChecks() { calls++; return [{ name: "Temperatures", status: "warning", detail: "Temperature undershoot requires review." }]; },
} as unknown as SimulationEngine;
const ui: AppUi = { async chooseMesh() { reviews++; return decision; }, async reviewSpec() { throw new Error("No approval is authorized in this test."); }, async showView() {} };
const tools = new Map(createThermalTools({ engine, state, ui }).map(t => [t.name, t]));
async function call(name: string, input: Record<string, unknown> = {}, signal?: AbortSignal) {
	const tool = tools.get(name)!;
	assert.ok(tool); assert.ok(Value.Check(tool.parameters, input));
	const reason = state.gate(name, input); if (reason) throw new Error(reason);
	return tool.execute("offline-preflight", input as never, signal, undefined, undefined as never);
}
const content = (result: Awaited<ReturnType<typeof call>>) => JSON.parse(result.content.find(c => c.type === "text")!.text);

const original = state.hash();
const incomplete = content(await call("preflight_model"));
assert.equal(incomplete.status, "needs-changes"); assert.equal(incomplete.physics, "undetermined");
assert.equal(calls, 0); assert.equal(reviews, 0); assert.equal(state.hash(), original);
assert.match(state.gate("generate_case", {})!, /confirm/);
console.log("ok  incomplete preflight reports missing inputs without execution, approval or draft mutation");

for (const [file, expected] of [["tutorials/01-tim-stack/spec.json", "solid conduction"], ["tutorials/02-heated-plate/spec.json", "conjugate forced flow"], ["examples/cold-plate.spec.json", "conjugate forced flow"], ["examples/heat-sink-forced-air.spec.json", "conjugate forced flow"]]) {
	const s = load(file); assert.equal(buildPreflight({ spec: s, issues: [] }).physics, expected);
}
const natural = load("examples/heat-sink-forced-air.spec.json");
natural.boundaries = natural.boundaries.filter(b => !["inlet", "outlet"].includes(b.condition.kind));
assert.match(buildPreflight({ spec: natural, issues: [] }).physics, /buoyant/);
assert.ok(buildPreflight({ spec: natural, issues: [] }).questions.some(q => /gravity/.test(q)));
console.log("ok  solid, liquid, forced-air and buoyant-flow reviews keep distinct physical questions");

for (const [message, expected] of [
	["Exceeded time budget after 60 seconds", /time budget/],
	["Fluid temperature outside valid property range", /material property's validated/],
	["File outside project", /file-access/],
	["Pins extend outside cavity", /mesher.*prerequisites/],
	["checkMesh: negative volume cell", /Mesh quality/],
] as const) assert.match(diagnoseFailure({ stage: "fixture", message, specHash: "a", current: true }).explanation, expected);
const warning = buildPreflight({ issues: [], checks: [{ name: "Active run", status: "warning", detail: "Still running; accuracy unknown." }] }).findings[0];
assert.equal(warning.severity, "warning"); assert.doesNotMatch(JSON.stringify(warning), /belongs to a previous spec|operation failed/);
assert.equal(diagnoseFailure({ stage: "mesh", message: "checkMesh failed", specHash: "old", current: false }).severity, "info");
console.log("ok  time, material range, path and mesh evidence are distinct; warnings are not stale failures");

const occMessage = "Unknown OpenCASCADE entity of dimension 3 with tag 3 (phase=occ-synchronize, elapsed=4.2s)";
const occFinding = diagnoseFailure({ stage: "geometry inspection", message: occMessage, specHash: "fixture", current: true });
assert.equal(occFinding.evidence[0], occMessage);
assert.match(occFinding.explanation, /runtime entity\/tag/);
assert.match(occFinding.explanation, /does not by itself establish corrupt or truncated STEP/);
assert.ok(occFinding.actions.some(item => /same gmsh\/OpenCASCADE kernel.*not independent/.test(item.reason)));
assert.match(occFinding.explanation, /Filename normalization.*does not establish file damage/);
for (const phase of ["step-read", "cache-lock-wait", "brep-loading", "section-measurement", "unknown"]) {
	const timeoutMessage = `Geometry worker timed out after 60 seconds; phase=${phase}; lastCompleted=source-hash; elapsedMs=60001`;
	const finding = diagnoseFailure({ stage: "geometry probe", message: timeoutMessage, specHash: "fixture", current: true });
	assert.equal(finding.evidence[0], timeoutMessage, "Phase and elapsed evidence must reach the diagnostic report unchanged.");
	assert.match(finding.explanation, /phase is absent, it remains unknown/);
	assert.match(finding.explanation, /does not establish a deadlock, an overly fine mesh or a truncated STEP/);
	assert.ok(finding.actions.some(item => /Preparation and probe execution have separate budgets/.test(item.reason) && /Probe execution includes warm BREP loading and selected measurements/.test(item.reason)));
	assert.ok(finding.actions.some(item => /only if selection-dependent measurements/.test(item.reason) && /do not shorten whole-file STEP import, warm BREP loading or cache-lock waiting/.test(item.reason)));
}
assert.match(SYSTEM_PROMPT, /Filename normalization during import is a path policy, not evidence of file damage/);
assert.match(SYSTEM_PROMPT, /share a CAD kernel; agreement between them is not independent validation/);
assert.match(SYSTEM_PROMPT, /preparation.*10 minutes.*probe execution, including warm BREP loading and selected measurements.*60-second/s);
assert.match(tools.get("probe_geometry")!.description, /preparation budget.*10 minutes.*probe execution \(warm BREP loading and selected measurements\): 60 seconds/s);
assert.match(tools.get("probe_geometry")!.description, /measurements, not whole-file STEP import, warm BREP loading or cache-lock waiting/);
console.log("ok  OCC tag errors and phase-specific timeouts retain evidence without claiming broken STEP, mesh refinement or independent-kernel validation");

state.restoreDraft(structuredClone(spec) as unknown as Record<string, unknown>);
probeFailure = "Exceeded time budget after 60 seconds"; resourceFailure = "Material property data cannot represent this temperature";
let report = content(await call("preflight_model", { includeGeometry: true, includeResources: true }));
assert.ok(report.findings.some((f: { code: string }) => f.code === "failure:geometry probe"));
assert.ok(report.findings.some((f: { code: string }) => f.code === "failure:resource estimate"));
probeFailure = resourceFailure = "";
report = content(await call("preflight_model", { includeGeometry: true, includeResources: true }));
assert.ok(!report.findings.some((f: { code: string }) => f.code.startsWith("failure:")));
assert.equal(state.failureEvidence(), undefined);
console.log("ok  all requested operation errors survive together and successful recovery clears stale failures");

const beforeOccDiagnosis = state.hash();
probeFailure = occMessage;
await assert.rejects(() => call("probe_geometry", { file: "cad/fixture.step" }), /Unknown OpenCASCADE/);
const occurrence = content(await call("diagnose_case"));
const failure = occurrence.currentSetup.findings.find((item: { code: string }) => item.code === "failure:geometry probe");
assert.ok(failure); assert.equal(failure.evidence[0], occMessage);
assert.match(failure.explanation, /does not by itself establish corrupt or truncated STEP/);
assert.equal(state.hash(), beforeOccDiagnosis, "Read-only failure diagnosis does not change the draft.");
probeFailure = "";
await call("probe_geometry", { file: "cad/fixture.step" });
assert.equal(state.failureEvidence(), undefined);
console.log("ok  registered probe/diagnosis tools preserve the exact OCC failure and clear it only after a successful diagnostic");

const beforeSignedVolumeDiagnosis = state.hash();
for (const signedVolumeMm3 of [0, -0.000123]) {
	const volumeMessage = `Non-positive signed CAD volume: body=3, signedVolumeMm3=${signedVolumeMm3}; geometryIssues retained; overlapCheck.complete=false; overlaps=[]`;
	const finding = diagnoseFailure({ stage: "geometry inspection", message: volumeMessage, specHash: "fixture", current: true });
	assert.equal(finding.evidence[0], volumeMessage);
	assert.match(finding.explanation, /observed non-positive signed CAD volumes/);
	assert.match(finding.explanation, /does not establish STEP truncation or invalid topology in every body/);
	assert.doesNotMatch(finding.explanation, /Mesh quality checks failed/);
	assert.ok(finding.actions.some(item => /Do not take absolute values, silently ignore issues or delete bodies/.test(item.reason)));
	assert.ok(finding.actions.some(item => /overlapCheck.complete=false.*incomplete.*empty overlaps array is not evidence of no overlaps/.test(item.reason)));
	assert.ok(finding.actions.some(item => item.conditions.some(condition => /mapping, resource planning and case generation blocked/.test(condition))));
	resourceFailure = volumeMessage;
	const observed = content(await call("preflight_model", { includeResources: true }));
	const failedEstimate = observed.findings.find((item: { code: string }) => item.code === "failure:resource estimate");
	assert.equal(observed.status, "needs-changes"); assert.ok(failedEstimate); assert.equal(failedEstimate.evidence[0], volumeMessage);
	assert.match(failedEstimate.explanation, /Incomplete overlap verification cannot establish no overlaps or readiness for simulation/);
}
assert.equal(state.hash(), beforeSignedVolumeDiagnosis);
assert.match(SYSTEM_PROMPT, /geometryIssues for non-positive signed CAD volumes/);
assert.match(SYSTEM_PROMPT, /Do not take absolute values, silently ignore issues, delete bodies or discard the complete body inventory/);
assert.match(SYSTEM_PROMPT, /empty overlaps array.*does not establish no overlaps or readiness for simulation/);
assert.match(tools.get("diagnose_case")!.description, /Incomplete overlapCheck is not clearance even when overlaps is empty/);
const signedProbe: GeometryProbeResult = { ...structuredClone(probe), totals: { bodies: 3, volumeMm3: 10 }, bodies: [
	{ index: 0, cadName: "positive-body", volumeMm3: 10, minMm: [0, 0, 0], maxMm: [1, 1, 10], bboxMinExtentMm: 1, surfaceMm2: 42, faceCount: 6, boundaryShellCount: 1 },
	{ index: 1, cadName: "zero-body", volumeMm3: 0, minMm: [0, 0, 0], maxMm: [1, 1, 1], bboxMinExtentMm: 1, surfaceMm2: 6, faceCount: 6, boundaryShellCount: 1 },
	{ index: 2, cadName: "tiny-negative-body", volumeMm3: -1e-15, minMm: [0, 0, 0], maxMm: [1, 1, 1], bboxMinExtentMm: 1, surfaceMm2: 6, faceCount: 6, boundaryShellCount: 1 },
] };
const signedProbeBefore = structuredClone(signedProbe);
const signedReport = buildPreflight({ spec, issues: [], geometry: signedProbe });
assert.equal(signedReport.status, "needs-changes");
const signedFindings = signedReport.findings.filter(item => item.code.startsWith("signed-cad-volume:"));
assert.deepEqual(signedFindings.map(item => [item.code, item.severity]), [["signed-cad-volume:1", "error"], ["signed-cad-volume:2", "error"]]);
assert.match(signedFindings[0].evidence[0], /body index=1, name="zero-body", signedVolumeMm3=0/);
assert.match(signedFindings[1].evidence[0], /body index=2, name="tiny-negative-body", signedVolumeMm3=-1e-15/);
assert.deepEqual(signedReport.geometry, signedProbeBefore); assert.deepEqual(signedProbe, signedProbeBefore);
const positiveReport = buildPreflight({ spec, issues: [], geometry: { ...structuredClone(signedProbe), bodies: [signedProbe.bodies[0]], totals: { bodies: 1, volumeMm3: 10 } } });
assert.ok(!positiveReport.findings.some(item => item.code.startsWith("signed-cad-volume:")));
assert.doesNotMatch(JSON.stringify(positiveReport.findings), /topology is valid|ready for simulation/);
resourceFailure = "";
await call("preflight_model", { includeResources: true }); assert.equal(state.failureEvidence(), undefined);
console.log("ok  zero/negative signed CAD volumes retain body evidence, remain distinct from mesh errors and block readiness while overlap verification is incomplete");

const beforeChoice = state.hash();
const choice = await call("choose_mesh", { summary: "Investigate the over-budget fixture." });
assert.match(choice.content.find(c => c.type === "text")!.text, /Diagnostic evidence/);
assert.equal(state.hash(), beforeChoice); assert.match(state.gate("review_spec", {})!, /choose_mesh/);
assert.ok(state.failureEvidence()?.current);
decision = { optionId: "huge" };
await assert.rejects(() => call("choose_mesh", { summary: "Forged over-budget selection" }), /exceeds the budget/);
decision = { custom: { scheme: "gmsh", cellSizeMm: -1 } };
await assert.rejects(() => call("choose_mesh", { summary: "Unsupported custom scheme" }), /does not offer/);
assert.equal(state.hash(), beforeChoice);
console.log("ok  no-fit diagnosis preserves setup; invalid renderer choices cannot bypass the resource gate");

state.markConfirmed(); state.markCaseGenerated("/tmp/preflight-behaviour/cases/a"); state.markMeshed(); state.recordEstimate(estimate);
assert.equal(state.gate("run_solver", { action: "start" }), undefined);
await call("mesh_case"); assert.match(state.gate("run_solver", { action: "start" })!, /checkMesh/);
state.markMeshed(); meshingFailure = "Failed mesh conversion";
await assert.rejects(() => call("mesh_case"), /conversion/);
assert.match(state.gate("run_solver", { action: "start" })!, /checkMesh/);
state.markMeshed(); generationFailure = "Interrupted after replacing case files";
await assert.rejects(() => call("generate_case"), /Interrupted/);
assert.match(state.gate("run_solver", { action: "start" })!, /missing|older/);
generationFailure = ""; await call("generate_case");
assert.match(state.gate("run_solver", { action: "start" })!, /missing|older/);
console.log("ok  failed same-spec mesh retries and regeneration invalidate prior mesh authorization");

const runReport = content(await call("diagnose_case", { runId: "historic-solid@123" }));
assert.equal(runReport.selectedRun.runId, "historic-solid@123");
assert.match(runReport.selectedRun.provenance, /not necessarily the current draft/);
assert.equal(runReport.selectedRun.physics, undefined);
assert.equal(runReport.selectedRun.findings[0].severity, "warning");
await assert.rejects(() => call("diagnose_case", { runId: "../outside@123" }));
console.log("ok  historical-run checks are separated from current-setup physics and reject path-like identifiers");

const large = { evidenceId: "bounded-proof", evidenceFile: ".thermal/geometry/evidence.json", bodies: [{ cadName: "针翅\"\\".repeat(100_000) }] };
const bounded = diagnosticText(large);
assert.ok(Buffer.byteLength(bounded) <= DIAGNOSTIC_TEXT_BYTES);
assert.equal(JSON.parse(bounded).truncated, true); assert.equal(JSON.parse(bounded).evidenceId, "bounded-proof");
console.log("ok  final model text is byte-bounded even for long UTF-8 CAD names; evidence pointers remain");

const stopped = new AbortController(); stopped.abort();
await assert.rejects(() => call("preflight_model", {}, stopped.signal), /stopped/);
console.log("ok  cancelled preflight does not emit a completed report");
