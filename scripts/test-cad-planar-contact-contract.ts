import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseReconstruction, type ReconstructionResult } from "../src/engine/cad/reconstruction.ts";

const [candidateProof, contactProof] = process.argv.slice(2);
assert.ok(candidateProof && contactProof, "Provide a normal reconstruction receipt and the independently measured planar contact receipt.");
const candidate = parseReconstruction(JSON.parse(readFileSync(candidateProof, "utf8")).candidate);
const measured = JSON.parse(readFileSync(contactProof, "utf8")).realFreshContact.receipt as ReconstructionResult["verification"]["contacts"][number];
assert.ok(measured.planarVerification);
assert.ok(candidate.operation.bodyIndices.length >= 2);
const bodyIndices: [number, number] = [candidate.operation.bodyIndices[0]!, candidate.operation.bodyIndices[1]!];
// Exercise the serialized contract with a measured contact receipt in the
// otherwise valid small-fixture envelope. This is not an adoption test.
const withContact: ReconstructionResult = {
	...candidate,
	operation: { ...candidate.operation, protection: { ...candidate.operation.protection, contacts: [
		{ bodyIndices, axis: "x", positionMm: 58, expectedFaceCount: measured.beforeFaceCount, expectedAreaMm2: measured.beforeAreaMm2 },
	] } },
	verification: { ...candidate.verification, contacts: [{ ...measured, bodyIndices }] },
};
assert.equal(parseReconstruction(withContact).verification.contacts[0]?.planarVerification?.patches.length, measured.beforeFaceCount);
for (const change of [
	(row: typeof measured) => { delete row.planarVerification; },
	(row: typeof measured) => { row.planarVerification!.patches.pop(); },
	(row: typeof measured) => { row.planarVerification!.patches[0]!.afterAreaMm2 += 1e-6; },
	(row: typeof measured) => { row.planarVerification!.patches[0]!.commonAreaMm2 -= 1e-6; },
	(row: typeof measured) => { row.planarVerification!.patches[0]!.maxTrimDriftMm = 2e-9; },
	(row: typeof measured) => { row.planarVerification!.patches[0]!.occupancyChecks -= 2; },
	(row: typeof measured) => { row.beforeAreaMm2 += 1e-6; },
]) {
	const invalid = structuredClone(withContact);
	change(invalid.verification.contacts[0]!);
	assert.throws(() => parseReconstruction(invalid));
}
console.log("PASS typed contact receipt accepts complete independent verification and rejects changed or missing proof.");
