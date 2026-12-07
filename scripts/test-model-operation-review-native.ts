/** Current desktop controller, real OCC geometry, retained receipts and independent manual approvals. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { GeometryWorkerError } from "../src/engine/cad/worker-process.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";
const geometry = findGeometryWorker(home); assert.ok(geometry);
const dir = mkdtempSync("/private/tmp/thermal-review-controller-");
mkdirSync(join(dir, "cad")); execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(dir, "cad"))]);
const state = new ProjectState(dir, "v2512"), store = new AttachmentStore(dir, "pin-review");
const engine = new LocalEngine({ projectDir: dir, geometry, calibrate: false, localModelBytes: async () => 0,
	runtime: { description: "no solver", async run() { throw Error("Unexpected simulation"); }, start() { throw Error("Unexpected solver"); } } });
let saved: Record<string, unknown> | undefined;
const host = () => new ConversationSimulation(state, "pin-review", store, engine, true, undefined, draft => { saved = structuredClone(draft); });
const run = host(); const input = "cad/pinfin-coldplate.step";
await run.engineerSetup.bindProject(0, input);
const file = run.store.get().model!.projectFile;
state.restoreDraft({ ...state.draft, geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true,
	bodies: [{ id: "plate", cadName: "*", material: "al", role: "solid" }] },
	materials: { al: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900,
		conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "al6063" } }, water: { kind: "fluid", name: "Water", preset: "water" } },
	fluidDomain: { kind: "coverPlate", material: "water", outline: { kind: "auto", marginMm: 3 }, ports: [
		{ id: "left", xMm: 6.5, yMm: 12, diameterMm: 2 }, { id: "right", xMm: 33.5, yMm: 12, diameterMm: 2 }] },
	boundaries: [{ id: "supply", where: { kind: "port", id: "left" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: .1 } } },
		{ id: "returnFlow", where: { kind: "port", id: "right" }, condition: { kind: "outlet", gaugePressurePa: 0 } }] });
const review = () => run.modelReview.view()!;
const originalChoice = state.meshSignature();
state.applyChanges([{ path: "/exteriorAir", value: { material: "ambient", paddingMm: { xMin: 3, xMax: 3, yMin: 3, yMax: 3, zMin: 3, zMax: 3 } }, source: "user", rationale: "Test mesh choice invalidation" }]);
assert.notEqual(state.meshSignature(), originalChoice);
state.applyChanges([{ path: "/exteriorAir", value: undefined, source: "user", rationale: "Restore original tested geometry" }]);
assert.equal(state.meshSignature(), originalChoice);
await assert.rejects(run.modelReview.assertReady(), /CAD/);
await run.act({ kind: "model-review-inspect", identity: review().identity });
await run.act({ kind: "model-review-confirm", identity: review().identity, step: "inspection" });
await assert.rejects(run.modelReview.confirm(review().identity, "domains"), /preview/);
const before = review();
const nativePreview = engine.previewThermalDomains.bind(engine);
engine.previewThermalDomains = async () => { throw new GeometryWorkerError("Domain partition timed out", "timeout", "thermalDomains", "mesh-partition", "job.json", {}); };
await assert.rejects(run.modelReview.preview(before.previewIdentity), /timed out/);
assert.equal(host().modelReview.view()?.domainFailure?.phase, "mesh-partition");
await assert.rejects(run.modelReview.confirm(before.identity, "domains"), /timed out/);
engine.previewThermalDomains = nativePreview;
const preview = await run.modelReview.preview(before.previewIdentity);
assert.equal(review().domainFailure, undefined);
assert.equal(host().modelReview.view()?.domainFailure, undefined);
assert.equal(preview.regions.find(r => r.id === "plate")!.sourceBodyIndices.length, 62);
assert.ok(preview.faces.some(f => f.portId === "left" && f.role === "inlet"));
for (const step of ["domains", "ports", "interfaces"] as const) await run.act({ kind: "model-review-confirm", identity: before.identity, step });
await run.modelReview.assertReady(); await assert.rejects(run.modelReview.assertReady("unmeshed"), /mesh/);
await run.act({ kind: "model-review-edit", identity: before.identity, edit: { kind: "swap-ports", first: "supply", second: "returnFlow" } });
assert.ok(saved); assert.equal((saved.boundaries as { where: { id: string } }[])[0].where.id, "right");
await assert.rejects(run.modelReview.confirm(before.identity, "ports"), /changed/);
const latest = review();
const swapped = await run.modelReview.preview(latest.previewIdentity);
assert.ok(swapped.faces.some(f => f.portId === "right" && f.role === "inlet"));
await assert.rejects(run.modelReview.edit(latest.identity, { kind: "port-face", portId: "supply", faceId: swapped.interfaces[0].faceIds[0] }), /opening/);
for (const step of ["domains", "ports", "interfaces"] as const) await run.modelReview.confirm(latest.identity, step);
await run.modelReview.confirm(latest.identity, "ports");
const reopened = host(); await reopened.modelReview.assertReady();
assert.equal(reopened.modelReview.view()!.steps.filter(x => x.status === "confirmed").length, 4);
appendFileSync(join(dir, file), "\n");
await assert.rejects(reopened.modelReview.assertReady(), /changed/);
console.log("PASS 61-pin native controller: 62 STEP bodies, two distinct openings swapped, coupled surfaces, partial draft, stale clicks, persisted review, replaced STEP rejected; zero solver calls.");
