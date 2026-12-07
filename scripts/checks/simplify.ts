/**
 * Offline checks for model simplification (phase 5): adopting a candidate into a spec (bodies that
 * go and come, references that block, materials of gap fillers, STL geometry), the lineage chain
 * back to the original model, tamper detection, candidate paths, limits and the STL unit question.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptionChanges, bodyReferences, candidatePath, geometryLineage, inspectGeometryLineage, sha256Of, validateLimits, verifyCandidate, writeLineage, type Lineage } from "../../src/engine/cad/simplify.ts";
import { stlUnitsText } from "../../src/agent/simplify-tools.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

const draft = () => ({
	geometry: { kind: "cad", file: "cad/plate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "PLATE_AL", role: "solid", material: "al" }, { id: "label", cadName: "LABEL", role: "solid", material: "al" }] },
	materials: { al: {}, tim: {} },
	heatSources: [],
	boundaries: [{ id: "hot", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 50 } }],
	interfaces: [],
	assumptions: [],
});

const defeature = (output = "cad/simplified/plate-defeature-1.step"): Lineage => ({
	schemaVersion: 1, kind: "defeature", createdAt: "2026-11-23T00:00:00Z", source: { file: "cad/plate.step", sha256: "a".repeat(64) }, output: { file: output, sha256: "b".repeat(64) },
	operation: {}, summary: "Simplified cad/plate.step.",
	result: { removed: ["hole-1", "smallBody-2"], skipped: [], removedBodies: ["LABEL"], features: [], outputSha256: "b".repeat(64), seconds: 1,
		bodies: [{ name: "PLATE_AL", beforeVolumeMm3: 4700, afterVolumeMm3: 4800, faces: 6 }, { name: "LABEL", beforeVolumeMm3: 1.8, removed: true, faces: 0 }] },
});

export function simplifyChecks(check: Check): void {
	check("simplify: adopting a defeatured candidate swaps the file, drops the removed body's entry and records the approval", () => {
		const d = draft();
		const { changes, problems, notes } = adoptionChanges(d, defeature());
		assert.deepEqual(problems, []);
		assert.equal(changes.find((c) => c.path === "/geometry/file")?.value, "cad/simplified/plate-defeature-1.step");
		assert.match(changes.find((c) => c.path === "/geometry/file")!.rationale, /Approved by the user; lineage cad\/simplified\/plate-defeature-1\.step\.lineage\.json/);
		assert.deepEqual((changes.find((c) => c.path === "/geometry/bodies")?.value as Array<{ id: string }>).map((b) => b.id), ["plate"]);
		assert.match(notes.join(" "), /'label' \(LABEL\) is dropped/);
	});

	check("simplify: a removed body still used by a boundary or interface blocks adoption; another source file too", () => {
		const d = draft();
		d.interfaces = [{ between: ["plate", "label"], resistance: { kind: "contactResistance", m2KPerW: 1e-5 } }] as never;
		assert.deepEqual(bodyReferences(d, "label"), ["/interfaces/0/between/1"]);
		const { problems } = adoptionChanges(d, defeature());
		assert.match(problems.join(" "), /'label' disappears .* \/interfaces\/0\/between\/1/);
		const other = { ...draft(), geometry: { ...draft().geometry, file: "cad/other.step" } };
		assert.match(adoptionChanges(other, defeature()).problems.join(" "), /made from cad\/plate\.step, but the setup uses cad\/other\.step/);
	});

	check("simplify: a gap filler becomes the first body entry and needs a material in the setup", () => {
		const gaps: Lineage = { ...defeature("cad/simplified/plate-closeGaps-1.step"), kind: "closeGaps", result: { closed: [], addedBodies: ["TIM"], outputSha256: "b".repeat(64), bodies: [{ name: "PLATE_AL", beforeVolumeMm3: 1, afterVolumeMm3: 1 }, { name: "LABEL", beforeVolumeMm3: 1, afterVolumeMm3: 1 }, { name: "TIM", beforeVolumeMm3: 0, afterVolumeMm3: 40 }] } };
		assert.match(adoptionChanges(draft(), gaps).problems.join(" "), /material of the new body 'TIM'/);
		assert.match(adoptionChanges(draft(), gaps, { materials: { TIM: "nope" } }).problems.join(" "), /'nope' for 'TIM' is not in the setup/);
		const ok = adoptionChanges(draft(), gaps, { materials: { TIM: "tim" } });
		assert.deepEqual(ok.problems, []);
		const bodies = ok.changes.find((c) => c.path === "/geometry/bodies")!.value as Array<{ id: string; cadName: string; material: string }>;
		assert.deepEqual(bodies[0], { id: "tim", cadName: "TIM", role: "solid", material: "tim" });
		// A catch-all entry would otherwise take the filler: first match wins.
		const star = { ...draft(), geometry: { ...draft().geometry, bodies: [{ id: "all", cadName: "*", role: "solid", material: "al" }] } };
		assert.equal((adoptionChanges(star, gaps, { materials: { TIM: "tim" } }).changes.find((c) => c.path === "/geometry/bodies")!.value as Array<{ id: string }>)[0].id, "tim");
	});

	check("simplify: an imported STL sets confirmed-unit STEP geometry; face groups on the old file are flagged", () => {
		const stl: Lineage = { ...defeature("cad/simplified/rod-stlImport-1.step"), kind: "stlImport", source: { file: "cad/rod.stl", sha256: "c".repeat(64), units: "mm" },
			result: { format: "ascii", triangles: 10, facesBuilt: 3, units: "mm", scaleToMm: 1, boxMm: { min: [0, 0, 0], max: [1, 1, 1] }, volumeMm3: 1, stlVolumeMm3: 1, volumeChangePercent: 0, outputSha256: "b".repeat(64), seconds: 1, body: "ROD" } };
		const empty = { materials: { cu: {} }, assumptions: [] };
		const r = adoptionChanges(empty, stl, { material: "cu" });
		assert.deepEqual(r.problems, []);
		assert.deepEqual(r.changes[0].value, { kind: "cad", file: "cad/simplified/rod-stlImport-1.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "rod", cadName: "ROD", role: "solid", material: "cu" }] });
		const withGroups = { ...draft(), geometry: { ...draft().geometry, faceGroups: [{ id: "heater" }] } };
		assert.match(adoptionChanges(withGroups, defeature()).notes.join(" "), /Face groups heater were picked on cad\/plate\.step; pick them again/);
	});

	check("simplify: lineage files chain back to the original; a changed candidate is refused; candidate names never collide", () => {
		const dir = mkdtempSync(join(tmpdir(), "simplify-"));
		try {
			mkdirSync(join(dir, "cad", "simplified"), { recursive: true });
			writeFileSync(join(dir, "cad", "plate.step"), "original");
			const first = candidatePath(dir, "cad/plate.step", "defeature");
			assert.equal(first, "cad/simplified/plate-defeature-1.step");
			writeFileSync(join(dir, first), "simplified once");
			writeLineage(dir, { ...defeature(first), source: { file: "cad/plate.step", sha256: sha256Of(join(dir, "cad/plate.step")) },
				output: { file: first, sha256: sha256Of(join(dir, first)) } });
			const second = candidatePath(dir, first, "closeGaps");
			assert.equal(second, "cad/simplified/plate-closeGaps-1.step");
			writeFileSync(join(dir, second), "gaps closed");
			writeLineage(dir, { ...defeature(second), kind: "closeGaps", source: { file: first, sha256: sha256Of(join(dir, first)) }, parent: `${first}.lineage.json`, output: { file: second, sha256: sha256Of(join(dir, second)) } });
			assert.equal(candidatePath(dir, "cad/plate.step", "defeature"), "cad/simplified/plate-defeature-2.step");
			assert.deepEqual(geometryLineage(dir, second).map((l) => [l.kind, l.source.file]), [["closeGaps", first], ["defeature", "cad/plate.step"]]);
			assert.equal(verifyCandidate(dir, second).kind, "closeGaps");
			writeFileSync(join(dir, second), "edited by hand");
			assert.throws(() => verifyCandidate(dir, second), /changed after it was written/);
			assert.throws(() => verifyCandidate(dir, "cad/plate.step"), /no lineage file/);
			assert.throws(() => writeLineage(dir, { ...defeature(first), output: { file: first, sha256: "x" } }), /EEXIST/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("simplify: limits must be given and positive; the STL text asks for the unit and shows every reading", () => {
		assert.throws(() => validateLimits({}), /at least one limit/);
		assert.throws(() => validateLimits({ holeRadiusMm: -1 }), /positive/);
		validateLimits({ filletRadiusMm: 0.5 });
		const t = stlUnitsText({ format: "binary", triangles: 12, vertices: 8, degenerate: 0, rawBox: { min: [0, 0, 0], max: [0.02, 0.02, 0.002], size: [0.02, 0.02, 0.002] }, openEdges: 0, nonManifoldEdges: 0, inconsistentEdges: 0, signedVolume: 8e-7, shells: 1, closed: true,
			asUnits: { mm: [0.02, 0.02, 0.002], m: [20, 20, 2], cm: [0.2, 0.2, 0.02], um: [2e-5, 2e-5, 2e-6], in: [0.508, 0.508, 0.0508] } });
		assert.match(t, /as m: 20 × 20 × 2 mm/);
		assert.match(t, /Ask the user which unit/);
		assert.match(stlUnitsText({ ...JSON.parse("{}"), format: "ascii", triangles: 1, degenerate: 0, closed: false, shells: 1, openEdges: 3, nonManifoldEdges: 0, inconsistentEdges: 0, asUnits: { mm: [1, 1, 1] } }), /NOT importable: 3 open/);
	});
}
