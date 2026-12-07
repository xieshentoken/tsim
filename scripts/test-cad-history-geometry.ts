import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { geometryHistory } from "../src/app/main/simulation-workflow/cad-history-geometry.ts";
import { writeLineage, type Lineage } from "../src/engine/cad/simplify.ts";
import { PROBE_LIMITS } from "../src/engine/cad/diagnostics.ts";

const project = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cad-history-")));
const manager = SessionManager.inMemory(project);
const other = SessionManager.inMemory(project);
const task = manager.getSessionId();
const source = { sha256: "a".repeat(64), sizeBytes: 42, lengthUnit: "mm", coordinateUnit: "mm" };
const file = "cad/shared.step";
const rows = () => geometryHistory(project, task, manager);
function save(path: string, data: unknown) {
	mkdirSync(join(project, dirname(path)), { recursive: true });
	const bytes = JSON.stringify(data);
	writeFileSync(join(project, path), bytes);
	return createHash("sha256").update(bytes).digest("hex");
}
function receipt(toolName: string, details: JsonValue, owner = manager, isError = false) {
	owner.appendMessage({ role: "toolResult", toolCallId: randomUUID(), toolName, content: [], isError, details, timestamp: Date.now() });
}
function nativeCall(args: JsonObject, details: JsonValue) {
	const id = randomUUID();
	manager.appendMessage({ role: "assistant", api: "openai-completions", provider: "local", model: "fixture", timestamp: Date.now(),
		content: [{ type: "toolCall", id, name: "prepare_conformal_mesh", arguments: args }], stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
	manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "prepare_conformal_mesh", content: [], details, timestamp: Date.now(), isError: false });
}
function identity(directory: string) {
	const evidenceId = randomUUID();
	return { file, evidenceId, evidenceFile: `.thermal/geometry/${directory}/${evidenceId}.json` };
}

try {
	const probe = { ...identity("evidence"), schemaVersion: 1, source, measuredAt: new Date().toISOString(), durationMs: 40,
		totals: { bodies: 2, volumeMm3: 10 }, bodies: [], sections: [], limits: { ...PROBE_LIMITS, bodiesTruncated: true }, limitations: [] };
	save(probe.evidenceFile, probe);
	receipt("preflight_model", { geometry: probe });
	receipt("probe_geometry", probe);
	assert.deepEqual(rows().map(row => row.id), [probe.evidenceId]);
	assert.equal(rows()[0]?.stepEffect, "unchanged");
	assert.equal(geometryHistory(project, other.getSessionId(), other).length, 0);
	assert.equal(geometryHistory(project, other.getSessionId(), manager).length, 0);

	const plate = { bodyIndex: 0, cadName: "plate", instancePath: ["plate"], bottomFaceIndex: 4, bottomZMm: 0 };
	const bounds = { min: [0, 0], max: [1, 1] };
	const corner = (coordinateMm: number) => ({ instancePath: ["pin"], tipFaceIndex: 8, coordinateMm });
	const envelope = { ...identity("feature-evidence"), schemaVersion: 1, source, plate, pinBoundsMm: bounds, expandedBoundsMm: bounds,
		pinCount: 1, floorZMm: 1, tipZMm: 2, marginMm: 0, widthMm: 1, depthMm: 1, areaMm2: 1,
		witness: { xMin: corner(0), yMin: corner(0), xMax: corner(1), yMax: corner(1) } };
	save(envelope.evidenceFile, envelope);
	receipt("measure_feature_envelope", envelope);
	const patch = { ...identity("feature-evidence"), schemaVersion: 1, source, plate, boundsMm: bounds, areaMm2: 1, nominalAreaMm2: 1,
		eligible: true, envelopeEvidenceId: envelope.evidenceId };
	const sha = save(patch.evidenceFile, patch);
	receipt("preview_surface_patch", { ...patch, where: { kind: "cadPatch", evidenceId: patch.evidenceId, evidenceSha256: sha } });
	assert.equal(rows().find(row => row.id === patch.evidenceId)?.evidence?.sha256, sha);
	assert.match(rows().find(row => row.id === envelope.evidenceId)!.detail, /1 × 1 mm/);

	const foreign = { ...probe, ...identity("evidence"), file: `.thermal/attachments/${other.getSessionId()}/secret.step` };
	save(foreign.evidenceFile, foreign);
	receipt("probe_geometry", foreign);
	const notHere = { ...probe, ...identity("evidence") };
	save(notHere.evidenceFile, notHere);
	receipt("probe_geometry", notHere, manager, true);
	receipt("probe_geometry", notHere, other);
	receipt("get_spec", notHere);
	assert.equal(rows().length, 3);
	assert.equal(geometryHistory(project, other.getSessionId(), other)[0]?.id, notHere.evidenceId);

	save(probe.evidenceFile, { ...probe, totals: { bodies: 99, volumeMm3: 500 } });
	assert.ok(!rows().some(row => row.id === probe.evidenceId), "Replaced native evidence must invalidate the cached row");
	rmSync(join(project, probe.evidenceFile));
	symlinkSync(join(project, notHere.evidenceFile), join(project, probe.evidenceFile));
	assert.ok(!rows().some(row => row.id === probe.evidenceId));

	const split = { schemaVersion: 1, source, operation: { kind: "axisPlaneSplit", axis: "z", positionMm: 1, coordinateUnit: "mm", bodyIndices: [0] },
		before: { bodies: 1, volumeMm3: 10 }, after: { bodies: 2, volumeMm3: 10 }, volumeRelativeDifference: 0, changedBodyIndices: [0],
		pieces: [0, 1].map(z => ({ sourceBodyIndex: 0, volumeMm3: 5, minMm: [0, 0, z], maxMm: [1, 1, z + 1] })),
		requiresRemapping: ["materials", "boundaries", "interfaces", "heatSources"], limitations: [], previewId: randomUUID(),
		previewedAt: new Date().toISOString(), appliedAt: new Date().toISOString(), outputSha256: "c".repeat(64) };
	const outputFile = "cad/split.step", metadataFile = outputFile + ".revision.json";
	save(metadataFile, { ...split, sourceFile: "shared.step", outputFile: "split.step", metadataFile: "split.step.revision.json",
		pathBase: "revision metadata directory", specApplied: false, outputUnits: "mm" });
	receipt("create_geometry_revision", { ...split, outputFile, metadataFile });
	const row = rows().find(entry => entry.kind === "revision");
	assert.equal(row?.stepEffect, "candidate");
	assert.equal(row?.modelFile, outputFile);
	assert.equal(row?.modelSha256, split.outputSha256);
	assert.ok(row?.evidence?.facts?.some(fact => fact.label === "Source file" && fact.value === file));
	assert.ok(row?.evidence?.facts?.some(fact => fact.label === "Source SHA-256" && fact.value === source.sha256));

	const outputSha256 = createHash("sha256").update("candidate").digest("hex");
	const original = "original model";
	const sourceHash = createHash("sha256").update(original).digest("hex");
	mkdirSync(join(project, "cad/simplified"), { recursive: true });
	const candidates: Array<{ tool: string; kind: Lineage["kind"]; result: Lineage["result"]; operation: Lineage["operation"] }> = [
		{ tool: "simplify_geometry", kind: "defeature", operation: { limits: { holeRadiusMm: 1 }, featureIds: ["hole1"] },
			result: { removed: ["hole1"], skipped: [], removedBodies: [], bodies: [{ name: "plate", beforeVolumeMm3: 32, afterVolumeMm3: 34, faces: 6 }],
				features: [], seconds: 1, outputSha256 } },
		{ tool: "close_gaps", kind: "closeGaps", operation: { maxGapMm: 1, closures: [{ gapId: "gap1", mode: "extendA" }] },
			result: { closed: [{ id: "gap1", bodyA: "plate", bodyB: "chip", gapMm: 0.1, areaMm2: 1, normal: [0, 0, 1],
				centerMm: [2, 2, 3], mode: "extendA" }], bodies: [], addedBodies: [], outputSha256 } },
		{ tool: "import_stl", kind: "stlImport", operation: { units: "mm", name: "chip" },
			result: { format: "ascii", triangles: 12, facesBuilt: 6, units: "mm", scaleToMm: 1, boxMm: { min: [0, 0, 0], max: [1, 1, 1] },
				volumeMm3: 1, stlVolumeMm3: 1, volumeChangePercent: 0, seconds: 1, body: "chip", outputSha256 } },
	];
	for (const { tool, kind, result, operation } of candidates) {
		const originalFile = kind === "stlImport" ? "cad/input.stl" : file;
		writeFileSync(join(project, originalFile), original);
		const candidate = `cad/simplified/test-${kind}-1.step`;
		writeFileSync(join(project, candidate), "candidate");
		const lineage: Lineage = { schemaVersion: 1, kind, createdAt: new Date().toISOString(), operation, result,
			source: { file: originalFile, sha256: sourceHash, ...(kind === "stlImport" && { units: "mm" as const }) },
			output: { file: candidate, sha256: outputSha256 }, summary: `Saved ${kind} candidate` };
		const lineageFile = writeLineage(project, lineage);
		receipt(tool, JSON.parse(JSON.stringify({ candidate, lineage })));
		const matching = rows().filter(entry => entry.modelFile === candidate);
		assert.equal(matching.length, 1);
		assert.equal(matching[0]?.stepEffect, "candidate");
		assert.equal(matching[0]?.modelSha256, outputSha256);
		assert.ok(matching[0]?.evidence?.facts?.some(fact => fact.label === "Source file" && fact.value === originalFile));
		assert.equal(geometryHistory(project, other.getSessionId(), other).filter(entry => entry.modelFile === candidate).length, 0);
		save(lineageFile, { ...lineage, source: { ...lineage.source, sha256: "e".repeat(64) } });
		assert.ok(!rows().some(entry => entry.modelFile === candidate));
	}
	receipt("import_stl", { feedback: "Units were not confirmed." });
	assert.equal(rows().filter(entry => entry.kind === "revision").length, 1);
	const coverage = { complete: true, reasons: [] };
	const validity = { ...identity("evidence"), source, schemaVersion: 1, analysisVersion: 1, lengthUnit: "mm",
		reference: "xde-occurrence-face-edge-1-based", coverageScope: "selected-bodies", coverage, assemblyBodyCount: 2, kernelVersion: "fixture",
		bodies: [{ name: "solid", bodyIndex: 1, instancePath: ["solid"], identity: "geometry", signedVolumeMm3: 1, standard: true, exact: true,
			nativeStatusCodesAvailable: true, faceCount: 6, edgeCount: 12, failedFacesObserved: 0, relationsScanned: 24, coverage,
			policy: { status: "valid", reason: "Standard and exact checks passed." }, faces: [] }] };
	save(validity.evidenceFile, validity);
	const validityArgs = { action: "diagnose_validity", file, validity: { sourceSha256: source.sha256, bodyIndices: [1] } };
	nativeCall(validityArgs, { ...validity, stage: "cad-validity-detail", clear: true, status: "inspected" });
	assert.match(rows().find(row => row.id === validity.evidenceId)!.detail, /1\/1 passed standard and exact/);
	const fake = { ...validity, ...identity("evidence") };
	save(fake.evidenceFile, fake);
	nativeCall({ ...validityArgs, validity: { ...validityArgs.validity, bodyIndices: [0] } }, { ...fake, clear: true });
	assert.ok(!rows().some(row => row.id === fake.evidenceId), "Receipt and requested bodies must match");
	const boundsMm = { min: [0, 0, 0], max: [1, 1, 1] };
	const overlap = { ...identity("evidence"), source, schemaVersion: 1, bodyIndices: [0, 1], boundsMm, occurrences: [0, 1].map(bodyIndex =>
		({ bodyIndex, cadName: "body" + bodyIndex, instancePath: ["part" + bodyIndex], identity: "geometry", standard: true, exact: true })),
		status: "measured", measurement: { wholePairCovered: true, volumeMm3: 0, components: [] }, repairEligible: false, blockers: [] };
	save(overlap.evidenceFile, overlap);
	nativeCall({ action: "measure_overlap", overlap: { sourceSha256: source.sha256, bodyIndices: [0, 1], boundsMm } }, overlap);
	assert.match(rows().find(row => row.id === overlap.evidenceId)!.detail, /0 mm³ measured/);
	const { measurement, ...pair } = overlap;
	const blockedPair = { ...pair, ...identity("evidence"), status: "blocked",
		blockers: [{ phase: "local-overlap-pair-common", reason: "Native Boolean could not complete.", alerts: [{ code: "BOPAlgo_AlertSelfInterferingShape", entities: [] }] }] };
	save(blockedPair.evidenceFile, blockedPair);
	nativeCall({ action: "measure_overlap", overlap: { sourceSha256: source.sha256, bodyIndices: [0, 1], boundsMm } }, blockedPair);
	const blockedRow = rows().find(row => row.id === blockedPair.evidenceId);
	assert.match(blockedRow!.detail, /blocked · volume unavailable/);
	assert.ok(blockedRow?.evidence?.facts?.some(fact => fact.value.includes("BOPAlgo_AlertSelfInterferingShape")));
	const boundary = { ...identity("evidence"), source, schemaVersion: 1, bodyIndex: 0, cadName: "plate", instancePath: ["plate"],
		identity: "geometry", standard: true, exact: true, edges: [{ edgeIndex: 3, toleranceMm: 0.001, boundsMm, endpointsMm: [],
			incidentFaces: [{ faceIndex: 1, surfaceKind: "plane", exact: true, seam: false, complete: true, statuses: [], wires: [] }],
			pairedTrimTrialSupported: false }] };
	save(boundary.evidenceFile, boundary);
	nativeCall({ action: "measure_boundary", file, boundary: { sourceSha256: source.sha256, bodyIndex: 0, edgeIndices: [3] } }, boundary);
	assert.ok(rows().find(row => row.id === boundary.evidenceId)?.evidence?.facts?.some(fact => fact.label === "E3" && fact.value.includes("F1")));
	save(boundary.evidenceFile, { ...boundary, cadName: "other" });
	assert.ok(!rows().some(row => row.id === boundary.evidenceId));
	console.log("ok  CAD history binds geometry receipts and partition candidates to the originating session, validates native evidence and preserves historical sources");
} finally { rmSync(project, { recursive: true, force: true }); }
