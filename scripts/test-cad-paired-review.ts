import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ProjectState } from "../src/agent/project-state.ts";
import { TaskCadPreprocessing, type PairedCadCandidateAdapter } from "../src/app/main/simulation-workflow/cad-preprocessing.ts";
import { readNativeJson, sha256, writeWorkflowRecord } from "../src/app/main/simulation-workflow/execution-store.ts";
import { adoptPairedCadRepair, restorePairedCadRepair } from "../src/app/main/simulation-workflow/interface-refinement.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { MeshFailureEvidence } from "../src/engine/mesh-failure.ts";

const project = await realpath(await mkdtemp(join(tmpdir(), "thermal-paired-review-")));
try {
	const state = new ProjectState(project, "v2512");
	const identity = "c".repeat(64);
	const taskId = "paired-review";
	const sourceFile = join(project, "source.step");
	await writeFile(sourceFile, "Isolated source fixture for the application workflow.");
	const sourceSha256 = sha256(await readFile(sourceFile));
	const spec = JSON.parse(await readFile("examples/cold-plate.spec.json", "utf8")) as SimulationSpec;
	spec.geometry = { kind: "cad", file: "source.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: ["housing", "cover"].map(id => ({ id, cadName: id, role: "solid", material: "copper" })) };
	spec.heatSources = [{ id: "motor", body: "housing", powerW: 42 }];
	spec.boundaries = [];
	spec.interfaces = [];
	spec.mesh.mesher = "gmsh";
	const receiptFile = `.thermal/simulation-workflow/${taskId}/local-interfaces/${identity}/${randomUUID()}/candidate/ownership-result.json`;
	const absolute = join(project, receiptFile);
	await mkdir(dirname(absolute), { recursive: true });
	const ownership = { schemaVersion: 1, contract: "two-solid-source-ownership", status: "verified", approximation: false,
		source: { sha256: sourceSha256, preserved: true }, scope: { bodyIndices: [0, 1], regionNames: ["housing", "cover"], overlapOwnerBodyIndex: 0 } };
	writeWorkflowRecord(absolute, ownership);
	spec.mesh.junctionRepairs = [{ receiptFile, receiptSha256: readNativeJson(absolute).hash }];
	state.restoreDraft(spec);
	const basis = async (key: string) => {
		assert.equal(key, identity);
		return { identity, sourceFile, sourceSha256, spec: state.spec()!, workflowSettingsSha256: state.hash() };
	};
	const failure = { sourceSha256, sourceShell: { witnesses: [{ label: "Measured overlap", pointMm: [1, 2, 3], expectedRegion: "housing",
		source: { inside: ["housing", "cover"] }, candidate: { inside: ["housing", "cover"] }, passed: false }] } } as unknown as MeshFailureEvidence;
	const selection = { receiptFile: ".thermal/paired-result.json", receiptSha256: "b".repeat(64) };
	let phase: ReturnType<PairedCadCandidateAdapter["state"]>["status"] = "running";
	let fresh = true;
	let starts = 0;
	const adapter: PairedCadCandidateAdapter = {
		start(_basis, _id, plan) {
			assert.deepEqual(plan.selections, spec.mesh.junctionRepairs);
			assert.equal(plan.overlapOwnerBodyIndex, 0);
			starts++;
		},
		state: () => ({ status: phase, canPreview: phase !== "running", message: phase, blockers: phase === "blocked" ? ["Whole pair remains unresolved."] : [],
			...(phase !== "running" && { selection }) }),
		cancel() { phase = "blocked"; },
		selection: () => selection,
		async verify() { if (!fresh) throw new Error("The native assets changed."); return selection; },
		async preview() { return { regions: [] }; },
	};
	const flow = new TaskCadPreprocessing({ project, taskId, basis,
		sources: () => ({ failures: [{ label: "Source occupancy", failure }] }), paired: adapter,
		interfaces: { start: async () => assert.fail("Local repair invoked."), propose: async () => assert.fail("Local repair staged."),
			view: () => undefined, verifiedJunction: async () => assert.fail("Wrong verification route.") },
		adopt: () => assert.fail("Local adoption invoked."),
		adoptPair: (b, result) => adoptPairedCadRepair(state, () => {}, b, result, []),
		restorePair: (b, hash) => restorePairedCadRepair(state, () => {}, b, hash) });
	const issue = (await flow.view(identity))!.issues.find(i => i.pairedRepair)!;
	assert.deepEqual(issue.pairedRepair, { ownerRegion: "housing", windows: 1 });
	await flow.prepare(identity, issue.id);
	assert.equal(starts, 0);
	await flow.generatePair(identity, issue.id);
	let candidate = (await flow.view(identity))!.candidate!;
	assert.equal(candidate.status, "running");
	await flow.cancelPair(identity, candidate.id);
	candidate = (await flow.view(identity))!.candidate!;
	assert.equal(candidate.canPreview, true);
	assert.equal(candidate.canAdopt, false);
	assert.deepEqual((await flow.exportPair(identity, candidate.id, selection.receiptSha256)).selection, selection);
	await assert.rejects(flow.exportPair(identity, candidate.id, "c".repeat(64)), /no longer available/);
	await assert.rejects(flow.review(identity, candidate.id), /unresolved/);
	assert.equal(state.spec()!.mesh.pairedReplacement, undefined);
	phase = "review";
	await flow.generatePair(identity, issue.id);
	candidate = (await flow.view(identity))!.candidate!;
	assert.equal(candidate.canAdopt, true);
	await assert.rejects(flow.adopt(identity, candidate.id, randomUUID()), /Review the current/);
	await flow.review(identity, candidate.id);
	candidate = (await flow.view(identity))!.candidate!;
	fresh = false;
	await assert.rejects(flow.adopt(identity, candidate.id, candidate.reviewId!), /assets changed/);
	fresh = true;
	const before = structuredClone(state.draft);
	state.restoreDraft({ ...state.draft, title: "Settings changed after review" });
	assert.equal((await flow.view(identity))!.candidate!.status, "stale");
	await assert.rejects(flow.exportPair(identity, candidate.id, selection.receiptSha256), /stale/);
	await assert.rejects(flow.adopt(identity, candidate.id, candidate.reviewId!), /stale/);
	state.restoreDraft(before);
	await flow.review(identity, candidate.id);
	candidate = (await flow.view(identity))!.candidate!;
	await flow.adopt(identity, candidate.id, candidate.reviewId!);
	assert.deepEqual(state.spec()!.mesh.pairedReplacement, selection);
	assert.deepEqual(state.spec()!.mesh.junctionRepairs, spec.mesh.junctionRepairs);
	assert.deepEqual(state.draft.geometry, before.geometry);
	assert.deepEqual(state.draft.heatSources, before.heatSources);
	await assert.rejects(flow.generatePair(identity, issue.id), /Restore the original/);
	await flow.restorePair(identity, candidate.id);
	assert.deepEqual(state.draft, before);
	writeWorkflowRecord(absolute, { ...ownership, source: { ...ownership.source, sha256: "a".repeat(64) } });
	assert.equal((await flow.view(identity))!.issues.some(row => row.pairedRepair), false);
	console.log("PASS joint review controls, stale and native tamper checks, atomic paired adoption, original bindings and restoration.");
} finally {
	await rm(project, { recursive: true, force: true });
}
