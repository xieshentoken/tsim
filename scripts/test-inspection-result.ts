/** The real worker/cache result boundary and simulation gate; no CAD/model/solver calls. */
import assert from "node:assert/strict";
import { parseInspectResult } from "../src/engine/cad/inspection-result.ts";
import { mapBodies } from "../src/engine/cad/plan.ts";
import type { CadGeometry } from "../src/spec/schema.ts";

interface Payload {
	lengthUnit: unknown;
	bodies: Array<Record<string, unknown>>;
	overlaps: Array<Record<string, unknown>>;
	geometryIssues: Array<Record<string, unknown>>;
	overlapCheck: Record<string, unknown>;
}
function valid(): Payload {
	return { lengthUnit: "mm", bodies: [
		{ index: 0, cadName: "A", volumeMm3: 8, minMm: [0, 0, 0], maxMm: [2, 2, 2], thinnestMm: 2, boxShaped: true, surfaceMm2: 24 },
		{ index: 1, cadName: "B", volumeMm3: 8, minMm: [1, 1, 1], maxMm: [3, 3, 3], thinnestMm: 2, boxShaped: true, surfaceMm2: 24 },
	], overlaps: [{ a: "A", b: "B", volumeMm3: 1 }], geometryIssues: [], overlapCheck: { complete: true, testedPairs: 1, candidatePairs: 1 } };
}
function invalidVolume(volumeMm3 = 0): Payload {
	const payload = valid(); payload.bodies[1].volumeMm3 = volumeMm3;
	payload.geometryIssues = [{ code: "non-positive-signed-volume", bodyIndex: 1, tag: 143, cadName: "B", volumeMm3, severity: "error" }];
	payload.overlaps = []; payload.overlapCheck = { complete: false, testedPairs: 0, reason: "Non-positive signed body volume; overlap checks were not run." };
	return payload;
}
function rejects(change: (payload: Payload) => void, make = valid): void {
	const payload = make(); change(payload); assert.throws(() => parseInspectResult(payload), /Malformed CAD inspection output/);
}

const payload = valid(), parsed = parseInspectResult(payload);
assert.equal(parsed.bodies.length, 2); assert.equal(parsed.overlapCheck?.complete, true);
assert.deepEqual(parsed.geometryIssues, []); assert.deepEqual(parsed.overlaps, [{ a: "A", b: "B", volumeMm3: 1 }]);
(payload.bodies[0].minMm as number[])[0] = 999;
payload.overlaps[0].volumeMm3 = 999; payload.overlapCheck.complete = false;
assert.deepEqual(parsed.bodies[0].minMm, [0, 0, 0]); assert.equal(parsed.overlaps[0].volumeMm3, 1); assert.equal(parsed.overlapCheck?.complete, true);
console.log("ok complete inventory/status parses and the returned evidence is independent of later payload mutation");

for (const raw of [null, [], "text", 1, {}, { ...valid(), geometryIssues: undefined }, { ...valid(), overlapCheck: undefined }]) assert.throws(() => parseInspectResult(raw), /Malformed/);
rejects(p => { p.lengthUnit = "km"; });
rejects(p => { p.bodies = []; });
rejects(p => { p.bodies = new Array(2); });
rejects(p => { p.bodies[1].index = 0; });
rejects(p => { p.bodies[1].index = 2; });
rejects(p => { p.bodies[0].cadName = ""; });
rejects(p => { p.bodies[0].volumeMm3 = NaN; });
rejects(p => { p.bodies[0].volumeMm3 = Infinity; });
rejects(p => { p.bodies[0].minMm = [0, 0]; });
rejects(p => { p.bodies[0].maxMm = [2, Infinity, 2]; });
rejects(p => { p.bodies[0].minMm = [3, 0, 0]; });
rejects(p => { p.bodies[0].thinnestMm = -1; });
rejects(p => { p.bodies[0].thinnestMm = 1; });
rejects(p => { p.bodies[0].boxShaped = "yes"; });
rejects(p => { p.bodies[0].surfaceMm2 = -1; });
console.log("ok explicit real-output status, contiguous body identity and finite/sensible geometry fields are required");

for (const volume of [0, -6.162975822039155e-24]) {
	const result = parseInspectResult(invalidVolume(volume));
	assert.equal(result.bodies.length, 2); assert.equal(result.bodies[1].index, 1);
	assert.equal(result.bodies[1].volumeMm3, volume); assert.equal(result.geometryIssues?.[0].volumeMm3, volume);
	assert.equal(result.overlapCheck?.complete, false); assert.equal(result.overlaps.length, 0);
}
rejects(p => { p.bodies[1].volumeMm3 = 0; });
rejects(p => { p.geometryIssues = []; }, invalidVolume);
rejects(p => { p.geometryIssues = new Array(1); }, invalidVolume);
rejects(p => { p.geometryIssues[0].bodyIndex = 0; }, invalidVolume);
rejects(p => { p.geometryIssues[0].cadName = "A"; }, invalidVolume);
rejects(p => { p.geometryIssues[0].volumeMm3 = -1; }, invalidVolume);
rejects(p => { p.geometryIssues[0].tag = 0; }, invalidVolume);
rejects(p => { p.geometryIssues[0].tag = 1.5; }, invalidVolume);
rejects(p => { p.geometryIssues[0].code = "silently-repaired"; }, invalidVolume);
rejects(p => { p.geometryIssues[0].severity = "warning"; }, invalidVolume);
rejects(p => { p.geometryIssues.push({ ...p.geometryIssues[0] }); }, invalidVolume);
rejects(p => { p.overlapCheck.complete = true; }, invalidVolume);
const tiny = valid(); tiny.bodies[1].volumeMm3 = 6.162975822039155e-24; tiny.overlaps = [];
assert.equal(parseInspectResult(tiny).bodies[1].volumeMm3, tiny.bodies[1].volumeMm3);
console.log("ok zero/negative raw volume is retained with an exact matching issue; no abs, deletion or near-zero positive cutoff is introduced");

rejects(p => { p.overlapCheck.testedPairs = -1; });
rejects(p => { p.overlapCheck.testedPairs = 0.5; });
rejects(p => { p.overlapCheck.testedPairs = 2; });
rejects(p => { p.overlapCheck.candidatePairs = 0; });
rejects(p => { p.overlapCheck.complete = true; p.overlapCheck.testedPairs = 0; p.overlaps = []; });
rejects(p => { p.overlapCheck.complete = false; });
rejects(p => { p.overlapCheck.complete = false; p.overlapCheck.reason = " "; });
rejects(p => { p.overlaps[0].b = "foreign-body"; });
rejects(p => { p.overlaps = new Array(1); });
rejects(p => { p.overlaps[0].volumeMm3 = 0; });
rejects(p => { p.overlaps[0].volumeMm3 = Infinity; });
rejects(p => { p.overlaps[0].b = "A"; });
rejects(p => { p.overlaps.push({ a: "B", b: "A", volumeMm3: 1 }); });
const unknown = valid(); unknown.overlapCheck = { complete: false, testedPairs: 0, candidatePairs: 1, reason: "Measurement did not complete." }; unknown.overlaps = [];
assert.equal(parseInspectResult(unknown).overlapCheck?.complete, false);
const failedPair = { aIndex: 0, bIndex: 1, aTag: 10, bTag: 22, aName: "A", bName: "B" };
unknown.overlapCheck.failedPair = failedPair;
assert.deepEqual(parseInspectResult(unknown).overlapCheck?.failedPair, failedPair);
assert.throws(() => parseInspectResult({ ...unknown, overlapCheck: { ...unknown.overlapCheck, failedPair: { ...failedPair, bName: "wrong" } } }), /failed overlap pair identity/);
assert.throws(() => parseInspectResult({ ...valid(), overlapCheck: { ...valid().overlapCheck, failedPair } }), /failed overlap pair identity/);
console.log("ok empty overlaps never supply missing completeness; invalid pair references/counts and contradictory completeness are rejected");

const duplicate = valid(); duplicate.bodies[1].cadName = "A"; duplicate.overlaps[0].b = "A";
const duplicateParsed = parseInspectResult(duplicate);
assert.equal(duplicateParsed.bodies[1].index, 1); assert.equal(duplicateParsed.bodies[1].cadName, "A");
const duplicateBad = invalidVolume(); duplicateBad.bodies[1].cadName = "A"; duplicateBad.geometryIssues[0].cadName = "A";
assert.equal(parseInspectResult(duplicateBad).geometryIssues?.[0].bodyIndex, 1);
console.log("ok legacy duplicate CAD labels remain supported and geometry issues retain index-based body identity");

const geometry: CadGeometry = { kind: "cad", file: "fixture.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [] };
assert.throws(() => mapBodies(geometry, parseInspectResult(invalidVolume())), /Non-positive signed CAD volume/);
assert.throws(() => mapBodies(geometry, parseInspectResult(unknown)), /overlap checking is incomplete/);
const clean = valid(); clean.bodies[1].minMm = [3, 3, 3]; clean.bodies[1].maxMm = [5, 5, 5]; clean.overlaps = []; clean.overlapCheck = { complete: true, testedPairs: 0, candidatePairs: 0 };
const mapped = mapBodies({ ...geometry, bodies: [{ id: "all", cadName: "*", role: "solid", material: "copper" }] }, parseInspectResult(clean));
assert.equal(mapped.length, 1); assert.deepEqual(mapped[0].indices, [0, 1]); assert.equal(mapped[0].cad.volumeMm3, 16);
assert.throws(() => mapBodies({ ...geometry, bodies: [{ id: "ignored", cadName: "*", role: "ignore", material: "copper" }] }, parseInspectResult(invalidVolume())), /Non-positive signed CAD volume/);
console.log("ok real mapBodies blocks invalid/incomplete evidence before body assignment or volume aggregation, including ignore patterns; complete valid evidence still maps");
