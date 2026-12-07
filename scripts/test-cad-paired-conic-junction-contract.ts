/** Exercise the versioned corner approval using the real frozen source binding. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { partialReconstructionFailure } from "../src/app/main/simulation-workflow/cad-reconstruction-review.ts";
import { parseProtectionManifest, parseReconstruction } from "../src/engine/cad/reconstruction.ts";

const scopeFile = process.argv[2];
assert.ok(scopeFile, "Supply the measured source binding for the retained guide and corner.");
const scope = JSON.parse(readFileSync(scopeFile, "utf8"));
const selected = [scope.bodyIndices[1]];
const manifest = { schemaVersion: 1, sourceSha256: scope.sourceSha256, bodyIndices: selected,
	protection: { pairedConicJunction: scope } };
const current = (value: typeof manifest = manifest) => parseProtectionManifest(value, scope.sourceSha256, selected);
assert.deepEqual(current().pairedConicJunction, scope);
assert.equal(current().pairedConicTrims, undefined);

assert.throws(() => parseProtectionManifest({ ...manifest, bodyIndices: scope.bodyIndices }, scope.sourceSha256, scope.bodyIndices));
for (const change of [
	(s: typeof scope) => s.schemaVersion = 2,
	(s: typeof scope) => s.sourceSha256 = "0".repeat(64),
	(s: typeof scope) => s.movingCorner.incidentEdges.pop(),
	(s: typeof scope) => s.movingCorner.incidentEdges[0].cornerInterval.reverse(),
	(s: typeof scope) => s.movingCorner.incidentEdges[0].guideSha256 = "",
	(s: typeof scope) => s.movingCorner.incidentEdges[1].edgeIndex = s.movingCorner.incidentEdges[0].edgeIndex,
	(s: typeof scope) => s.movingCorner.faceIndex = s.movingCorner.incidentEdges[2].faceIndices[0],
	(s: typeof scope) => s.movingCorner.approvedPointMm = s.movingCorner.originalPointMm,
]) {
	const invalid = structuredClone(manifest);
	change(invalid.protection.pairedConicJunction);
	assert.throws(() => current(invalid));
}


const positiveWorkerReceipt = process.argv[3];
if (positiveWorkerReceipt) {
	const worker = JSON.parse(readFileSync(positiveWorkerReceipt, "utf8"));
	assert.equal(worker.ok, true);
	const result = parseReconstruction(worker.result);
	const approved = result.operation.protection?.pairedConicJunction;
	const received = result.verification.pairedConicJunction;
	assert.deepEqual(approved, scope);
	assert.equal(received?.movedVertexIndex, scope.movingCorner.vertexIndex);
	assert.equal(result.verification.selected[0].sourceVerticesPreserved, false);
	assert.equal(result.verification.protectedOccurrenceCount, 2);
	const broadened = structuredClone(worker.result);
	broadened.verification.pairedConicJunction.modifiedEdgeIndices.push(999);
	assert.throws(() => parseReconstruction(broadened));
	const misplaced = structuredClone(worker.result);
	misplaced.verification.pairedConicJunction.readbackPointMm[0] += .01;
	assert.throws(() => parseReconstruction(misplaced));
	const relaxed = structuredClone(worker.result);
	relaxed.verification.toleranceIncrease = true;
	assert.throws(() => parseReconstruction(relaxed));
}


const actualBlockedReceipt = process.argv[4];
if (actualBlockedReceipt) {
	const blocked = JSON.parse(readFileSync(actualBlockedReceipt, "utf8"));
	assert.equal(blocked.ok, false);
	const operation = blocked.failure.reconstruction.operation;
	const actualScope = parseProtectionManifest({
		schemaVersion: 1, sourceSha256: operation.protection.pairedConicJunction.sourceSha256,
		bodyIndices: operation.bodyIndices, protection: operation.protection,
	}, operation.protection.pairedConicJunction.sourceSha256, operation.bodyIndices).pairedConicJunction!;
	const inspect = () => partialReconstructionFailure(blocked.failure, actualScope)!;
	const diagnosis = inspect();
	assert.equal(diagnosis.candidatePublished, false);
	assert.deepEqual(diagnosis.bodyChecks.map(body => body.bodyIndex), [76]);
	const p076 = diagnosis.bodyChecks[0];
	assert.deepEqual(p076.approvedConicGuides?.map(guide => guide.edgeIndex), [1, 9, 31]);
	assert.ok(p076.readback && p076.readback.toleranceIncreases! > 0);
	assert.ok(p076.approvedConicGuides?.every(guide => !guide.passed));
	assert.ok(p076.approvedConicGuides!.find(guide => guide.edgeIndex === 31)!.observedDeviationMm > .003);
	const stock = blocked.failure.cadReconstruction.bodies[0].stockExchange;
	stock.approvedGuideReadback.push({ ...stock.approvedGuideReadback[0], edgeIndex: 4 });
	stock.rejectedApprovedGuideIndices.push(4);
	assert.deepEqual(inspect().bodyChecks, diagnosis.bodyChecks);
}
