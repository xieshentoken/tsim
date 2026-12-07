import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { partialReconstructionFailure } from "../src/app/main/simulation-workflow/cad-reconstruction-review.ts";
import { parseProtectionManifest } from "../src/engine/cad/reconstruction.ts";
import { verifiedExteriorGuideTrims, type ExteriorGuideTrimVerification } from "../src/engine/cad/reconstruction-exterior-types.ts";

const [file] = process.argv.slice(2);
assert.ok(file, "Provide the independently bound exterior guide protection manifest.");
const approved = JSON.parse(readFileSync(file, "utf8"));
const source = approved.sourceSha256;
const bodies = approved.bodyIndices as number[];
const manifest = parseProtectionManifest(approved, source, bodies);
const scope = manifest.exteriorGuideTrims;
assert.ok(scope && scope.rows.length === 4);
assert.ok(scope.rows.some(row => JSON.stringify(row.endpointAnchorsMm[0]) === JSON.stringify(row.endpointAnchorsMm[1])),
	"A non-degenerate closed original guide can use the same endpoint twice.");
const five = structuredClone(approved);
const first = scope.rows[0]!;
five.protection.exteriorGuideTrims.rows.push({ ...first, edgeIndex: 9999, sourceStepEdgeEntity: 99999999 });
assert.equal(parseProtectionManifest(five, source, bodies).exteriorGuideTrims?.rows.length, 5,
	"The byte-bounded scope does not impose the number of trims approved for this particular job on other projects.");
for (const edit of [
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.sourceSha256 = "0".repeat(64); },
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.rows[0].targetFaceIndex = 999_999; },
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.rows[0].targetFaceIndices = [8, 9]; },
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.rows[0].bodyIndex = 999_999; },
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.rows[1].sourceStepEdgeEntity = scope.rows[0]!.sourceStepEdgeEntity; },
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.rows[1].instancePath = ["foreign occurrence"]; },
	(copy: typeof approved) => { copy.protection.exteriorGuideTrims.rows.pop(); copy.protection.exteriorGuideTrims.rows.pop(); },
	(copy: typeof approved) => { copy.protection.occupancy = [{ bodyIndices: bodies, pointMm: [0, 0, 0],
		states: ["inside", "inside"], candidateStates: ["inside", "outside"] }]; },
]) {
	const bad = structuredClone(approved);
	edit(bad);
	assert.throws(() => parseProtectionManifest(bad, source, bodies));
}
const acknowledged: ExteriorGuideTrimVerification = { schemaVersion: 1, sourceSha256: source, rows: scope.rows.map(binding => ({
	binding, sourceToleranceMm: 1e-7, sourceResidualMm: 1e-6, nativeResidualMm: 1e-8, readbackResidualMm: 1e-8,
	preserved3dGuide: true, preservedSupports: true, preservedVertices: true, preservedTopology: true, preservedOtherTrims: true, preservedMaterial: true,
})) };
assert.ok(verifiedExteriorGuideTrims(acknowledged, scope, source));
const widened = structuredClone(acknowledged);
widened.rows[0]!.readbackResidualMm = 1e-6;
assert.equal(verifiedExteriorGuideTrims(widened, scope, source), false);
const switched = structuredClone(acknowledged);
switched.rows[0]!.binding.targetFaceIndex = switched.rows[0]!.binding.incidentFaceIndices
	.find(face => face !== switched.rows[0]!.binding.targetFaceIndex)!;
assert.equal(verifiedExteriorGuideTrims(switched, scope, source), false);

const row = scope.rows[0]!;
const report = { reconstruction: {
	stage: "native-reconstruction", operation: { protection: manifest }, source: { sha256: source }, candidatePublished: false,
	exteriorGuideTrims: { nativeAttempts: [{ bodyIndex: row.bodyIndex, ordinary: true, exact: false,
		proof: { rows: [{ edgeIndex: row.edgeIndex, targetFaceIndex: row.targetFaceIndex, sourceToleranceMm: 1e-7, nativeResidualMm: 1e-8 },
			{ edgeIndex: 999_999, targetFaceIndex: row.targetFaceIndex, sourceToleranceMm: 1e-7, nativeResidualMm: 1e-8 }] } }] },
} };
const result = partialReconstructionFailure(report, scope);
assert.equal(result?.candidatePublished, false);
assert.equal(result?.bodyChecks[0]?.nativeExact, false);
assert.equal(result?.bodyChecks[0]?.approvedExteriorTrims?.length, 1);
assert.equal(result?.bodyChecks[0]?.approvedExteriorTrims?.[0]?.targetFaceIndex, row.targetFaceIndex);
assert.equal(partialReconstructionFailure(report, undefined)?.bodyChecks[0]?.approvedExteriorTrims, undefined);
console.log("PASS original raw bindings, one-sided scope, wrong candidate rejection, and attributable partial GUI diagnostics.");
