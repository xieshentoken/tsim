import { parseOverlapRepair } from "../src/engine/cad/overlap-repair.ts";
/** Isolated actual pcurve-candidate acceptance. No mesh or solver command is allowed. */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { homeLayout } from "../src/platform/home.ts";
const source = process.argv[2]; assert.ok(source, "Pass an isolated pcurve STEP fixture.");
const projectDir = realpathSync(mkdtempSync(join(tmpdir(), "guided-repair-native-")));
try {
	mkdirSync(join(projectDir, "cad")); copyFileSync(resolve(source), join(projectDir, "cad/source.step"));
	const home = homeLayout(resolve(import.meta.dirname, "..", ".thermal-home")); const geometry = findGeometryWorker(home); assert.ok(geometry);
	const engine = new LocalEngine({ projectDir, geometry, calibrate: false, localModelBytes: async () => 0,
		runtime: { description: "Forbidden", async run() { throw new Error("No mesh or solver allowed in candidate acceptance."); }, start() { throw new Error("No solver allowed."); } } });
	const state = new ProjectState(projectDir, "v2512"); const attachments = new AttachmentStore(projectDir, "native");
	const host = new ConversationSimulation(state, "native", attachments, engine, true, undefined, () => {});
	await host.engineerSetup.bindProject(0, "cad/source.step");
	const initial = host.engineerSetup.view();
	const model = host.store.get().model!;
	const bodies = initial!.inspection!.bodies;
	const material = { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900,
		conductivity: { kind: "isotropic", wPerMK: 205 }, source: { kind: "library", libraryId: "al" } };
	state.restoreDraft({ schemaVersion: "0.1", title: "Native repair review", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: model.projectFile, format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: bodies.map((body, i) => ({ id: `part${i}`, cadName: body.cadName, material: "al", role: "solid" })) },
		materials: { al: material }, heatSources: [], interfaces: [], boundaries: [{ id: "sink", where: { kind: "bodyExterior", body: "part0" }, condition: { kind: "fixedTemperature", temperatureC: 25 } }],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 500000, boundaryLayers: false }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] });
	console.log("Initial signed/overlap findings:", initial?.inspection?.geometryIssues, initial?.inspection?.overlapCheck);
	await host.act({ kind: "analysis-start" });
	let view = await host.view();
	const unsupported = process.argv.includes("--unsupported");
	if (process.argv.includes("--overlap") || unsupported) {
		assert.equal(view.guidedRepair?.status, "decision"); const decision = view.guidedRepair!;
		await host.act({ kind: "guided-repair-trim", identity: decision.identity, pairId: decision.pairs[0].id, retainBodyIndex: decision.pairs[0].a.index, reviewedImpact: true });
		view = await host.view();
		const candidate = view.cad?.candidate;
		if (unsupported) {
			assert.equal(view.guidedRepair?.status, "blocked"); assert.equal(candidate, undefined);
			assert.match(view.guidedRepair!.message, /current strategy cannot safely generate a candidate/);
			assert.doesNotMatch(view.guidedRepair!.message, /\/private\/tmp|BOPAlgo|ValueError/);
			assert.ok(view.guidedRepair?.diagnosticDetail);
		} else assert.equal(candidate?.schemaVersion, 2);
		if (candidate?.schemaVersion === 2) {
			assert.ok(Math.abs(candidate.removedVolumeMm3 - 50) < 1e-6);
			assert.equal(candidate.residualOverlapMm3, 0);
			const badProof = structuredClone(candidate); badProof.verification.outsideOwnership!.readback.symmetricDifferenceMm3[1] = 1;
			assert.throws(() => parseOverlapRepair(badProof), /Malformed overlap/);
			for (const proof of Object.values(candidate.verification.outsideOwnership!)) {
				assert.equal(proof.sourceEmpty, true); assert.equal(proof.candidateEmpty, true);
				assert.deepEqual(proof.symmetricDifferenceMm3, [0,0]);
			}
		}
	}
	console.log("Guided repair:", view.guidedRepair?.status, view.guidedRepair?.message);
	if (!unsupported) {
	assert.equal(view.guidedRepair?.status, "candidate"); assert.equal(view.cad?.stage, "candidate"); assert.ok(view.cad?.candidate);
	const currentSpec = state.spec();
	assert.notEqual(currentSpec?.geometry.kind === "cad" ? currentSpec.geometry.file : undefined, view.cad.candidate.outputFile, "candidate must not be adopted automatically");
	await host.act({ kind: "analysis-start" }); assert.equal(host.cad.view()?.candidate?.outputFile, view.cad.candidate.outputFile, "repeat must reuse candidate");
	await assert.rejects(host.actCad({ kind: "cad-adopt", planId: view.cad.plan.id, reviewId: "missing", reviewedSettings: true }), /no longer matches/);
	if (!host.cad.view()?.adoptionReviewId) await host.actCad({ kind: "cad-review-candidate", planId: view.cad.plan.id, specHash: state.hash(), workflowRevision: host.store.get().revision });
	const reviewed = host.cad.view()!; assert.ok(reviewed.adoptionReviewId);
	await host.actCad({ kind: "cad-adopt", planId: reviewed.plan.id, reviewId: reviewed.adoptionReviewId!, reviewedSettings: true });
	const adopted = state.spec(); assert.equal(adopted?.geometry.kind === "cad" && adopted.geometry.file, view.cad.candidate.outputFile);
	assert.equal(host.cad.view()?.stage, "adopted");
	assert.ok(["domain_review", "separation_review"].includes(host.preparation.status()!.stage));
	const review = host.modelReview.view()!;
	assert.equal(review.geometryFile, view.cad!.candidate!.outputFile);
	assert.equal(review.steps.some(step => step.status === "confirmed"), false);
	console.log("PASS genuine native automatic candidate, separate review/adoption + reject missing approval, zero runtime commands");
	} else console.log("PASS unsupported native repair: localized next action, preserved diagnostics, zero candidate/mesh/solver");
} finally { rmSync(projectDir, { recursive: true, force: true }); }
