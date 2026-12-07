/** Validate the application approval contract against a real scoped worker fixture receipt. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { partialReconstructionFailure } from "../src/app/main/simulation-workflow/cad-reconstruction-review.ts";
import { parseProtectionManifest, parseReconstruction } from "../src/engine/cad/reconstruction.ts";

const path = process.argv[2];
assert.ok(path, "Supply the receipt from cad-paired-conic-scope-check.py.");
const receipt = JSON.parse(readFileSync(path, "utf8"));
const manifest = receipt.protection;
const source = parseProtectionManifest(manifest, manifest.sourceSha256, manifest.bodyIndices);
assert.equal(source.pairedConicTrims?.facePairs.length, 2);
assert.equal(parseReconstruction(receipt.approvedResult).verification.pairedConicTrims?.boundaryPairs.length, 1);

const missing = structuredClone(manifest);
delete missing.protection.pairedConicTrims.boundaryPairs[0][1].guideSha256;
assert.throws(() => parseProtectionManifest(missing, manifest.sourceSha256, manifest.bodyIndices));
const different = structuredClone(manifest);
different.bodyIndices.push(2);
assert.throws(() => parseProtectionManifest(different, manifest.sourceSha256, different.bodyIndices));
const stale = structuredClone(manifest);
stale.protection.pairedConicTrims.sourceSha256 = "1".repeat(64);
assert.throws(() => parseProtectionManifest(stale, manifest.sourceSha256, manifest.bodyIndices));
const exceeded = structuredClone(receipt.approvedResult);
exceeded.verification.selected[0].modifiedEdgeCount += 1;
assert.throws(() => parseReconstruction(exceeded));


const c40 = process.argv[3];
if (c40) {
	const worker = JSON.parse(readFileSync(c40, "utf8"));
	assert.equal(worker.ok, false);
	const failure = worker.failure;
	const scopeAttachment = failure.reconstruction.operation.protection;
	const request = scopeAttachment.pairedConicTrims;
	const actual = parseProtectionManifest({ schemaVersion: 1, sourceSha256: request.sourceSha256,
		bodyIndices: [49, 76], protection: scopeAttachment }, request.sourceSha256, [49, 76]).pairedConicTrims!;
	const summarize = (item: typeof failure) => partialReconstructionFailure(item, actual)!;
	const measured = summarize(failure);
	assert.equal(measured.candidatePublished, false);
	assert.deepEqual(measured.bodyChecks.map(body => [body.bodyIndex,
		body.approvedConicGuides?.map(edge => [edge.edgeIndex, edge.passed])]),
		[[49, [[16, true], [17, true]]], [76, [[31, false], [32, true]]]]);
	const p076 = measured.bodyChecks.find(body => body.bodyIndex === 76)!;
	const e31 = p076.approvedConicGuides![0];
	assert.ok(Math.abs(e31.originalToleranceMm - .000442143655688685) < 1e-14);
	assert.ok(Math.abs(e31.observedDeviationMm - .0004824593734145439) < 1e-14);
	assert.ok(e31.receiverToleranceMm > e31.originalToleranceMm);
	assert.ok(p076.readback!.failedEdges! > p076.approvedConicGuides!.filter(edge => !edge.passed).length);

	const amended = structuredClone(failure);
	const stock = amended.cadReconstruction.bodies.find((body: { bodyIndex: number }) => body.bodyIndex === 76).stockExchange;
	assert.ok(stock.passes[0].toleranceIncreases.some((row: { index: number }) => row.index === 1));
	stock.approvedGuideReadback.push({ ...stock.approvedGuideReadback[0], edgeIndex: 1 });
	stock.rejectedApprovedGuideIndices.push(1);
	assert.deepEqual(summarize(amended).bodyChecks, measured.bodyChecks);
	stock.approvedGuideReadback[0].residualsMm.length = 1;
	assert.deepEqual(summarize(amended).bodyChecks.find(body => body.bodyIndex === 76)?.approvedConicGuides?.map(edge => edge.edgeIndex), [32]);
	delete stock.approvedGuideReadback;
	delete stock.rejectedApprovedGuideIndices;
	assert.equal(summarize(amended).bodyChecks.find(body => body.bodyIndex === 76)?.approvedConicGuides, undefined);
	assert.equal(summarize(amended).candidatePublished, false);

	const staleRequest = structuredClone(actual);
	staleRequest.sourceSha256 = "1".repeat(64);
	const staleReadback = partialReconstructionFailure(failure, staleRequest)!;
	assert.ok(staleReadback.bodyChecks.every(body => body.approvedConicGuides === undefined));
	assert.equal(staleReadback.candidatePublished, undefined);
}
