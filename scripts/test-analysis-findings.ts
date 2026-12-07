import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { investigateAnalysis } from "../src/app/main/simulation-workflow/analysis-findings.ts";
import type { AnalysisBasis } from "../src/app/shared/analysis-workflow.ts";
import type { GeometryReport, SimulationEngine } from "../src/engine/types.ts";

const projectDir = realpathSync(mkdtempSync(join(tmpdir(), "thermal-analysis-findings-")));
const sourceFile = "models/example.step";
const absoluteSource = join(projectDir, sourceFile);
const step = "ISO-10303-21;\nEND-ISO-10303-21;\n";
const sourceSha256 = createHash("sha256").update(step).digest("hex");
const basis: AnalysisBasis = { sourceFile, sourceSha256, draftRevision: 8, specHash: "draft-8" };
const clear: GeometryReport = {
	format: "step", lengthUnit: "mm", bodies: [], families: [], bodyCount: 2, overlaps: [], geometryIssues: [],
	overlapCheck: { complete: true, testedPairs: 1, candidatePairs: 1 }, mesher: "gmsh", notes: [],
};
let current = { ...basis };
const inputs = (inspectGeometry: SimulationEngine["inspectGeometry"], problems: string[] = []) => ({
	projectDir, readBasis: () => current, engine: { inspectGeometry }, setupProblems: () => problems,
});

try {
	mkdirSync(join(projectDir, "models"));
	writeFileSync(absoluteSource, step);
	const issue = { code: "non-positive-signed-volume", bodyIndex: 7, tag: 19, cadName: "Fins", volumeMm3: -2.5, severity: "error" } as const;
	const overlap = { a: "Fins", b: "Fins", volumeMm3: 1.02 };
	const report: GeometryReport = {
		...clear, lengthUnit: "unknown", geometryIssues: [issue], overlaps: [overlap, { ...overlap, volumeMm3: 0.4 }],
		overlapCheck: {
			complete: false, testedPairs: 2, candidatePairs: 4, reason: "boolean intersection failed",
			failedPair: { aIndex: 2, bIndex: 7, aTag: 5, bTag: 19, aName: "Plate", bName: "Fins" },
		},
	};
	const controller = new AbortController();
	const result = await investigateAnalysis(inputs(async (file, opts) => {
		assert.equal(file, sourceFile);
		assert.equal(opts?.signal, controller.signal);
		return report;
	}, ["Assign a material to Fins."]), basis, controller.signal);
	assert.equal(result.geometryBlocked, true);
	assert.equal(result.setupBlocked, true);
	const finding = (id: string) => {
		const row = result.findings.find(item => item.id === id);
		assert.ok(row, id);
		assert.ok(row.nextAction && row.acceptance, id);
		return row;
	};
	assert.equal(finding("geometry-volume-7-19").evidence?.volumeMm3, -2.5);
	assert.deepEqual(finding("geometry-volume-7-19").evidence?.entities, [{ cadName: "Fins", bodyIndex: 7, tag: 19 }]);
	assert.equal(finding("geometry-overlap-coverage").evidence?.testedPairs, 2);
	assert.equal(finding("geometry-overlap-coverage").evidence?.candidatePairs, 4);
	assert.equal(finding("geometry-overlap-coverage").evidence?.detail, "boolean intersection failed");
	assert.deepEqual(finding("geometry-overlap-coverage").evidence?.entities, [
		{ cadName: "Plate", bodyIndex: 2, tag: 5 }, { cadName: "Fins", bodyIndex: 7, tag: 19 },
	]);
	assert.deepEqual(finding("geometry-overlap-1").evidence?.entities, [{ cadName: "Fins" }, { cadName: "Fins" }]);
	assert.equal(finding("geometry-overlap-2").evidence?.volumeMm3, 0.4);
	assert.match(finding("geometry-overlap-2").nextAction, /Confirm both CAD body instances and the intended owner/);
	assert.equal(finding("geometry-unconfirmed-unit").severity, "warning");
	assert.equal(finding("geometry-contacts-unverified").evidence?.relationship, "contacts_unverified");
	assert.equal(finding("setup-1").message, "Assign a material to Fins.");

	const clean = await investigateAnalysis(inputs(async () => clear), basis);
	assert.equal(clean.geometryBlocked, false);
	assert.equal(clean.setupBlocked, false);
	assert.equal(clean.findings.find(item => item.id === "geometry-inventory")?.evidence?.overlapCheckComplete, true);
	const legacy = await investigateAnalysis(inputs(async () => ({ ...clear, overlapCheck: undefined })), basis);
	assert.equal(legacy.geometryBlocked, true);

	const count = 52;
	const capped = await investigateAnalysis(inputs(async () => ({
		...clear,
		geometryIssues: Array.from({ length: count }, (_, index) => ({ ...issue, bodyIndex: index })),
		overlaps: Array.from({ length: count }, () => ({ ...overlap, a: "😀".repeat(501) })),
	}), Array<string>(count).fill("😀".repeat(501))), basis);
	assert.ok(capped.geometryBlocked && capped.setupBlocked);
	for (const [prefix, tail] of [["geometry-volume-", "geometry-more-invalid-bodies"], ["geometry-overlap-", "geometry-more-overlaps"], ["setup-", "setup-more-problems"]]) {
		const shown = capped.findings.filter(item => item.id.startsWith(prefix) && item.id !== tail);
		const omitted = capped.findings.find(item => item.id === tail)?.evidence?.undisplayedCount;
		assert.ok(typeof omitted === "number" && omitted > 0);
		assert.equal(shown.length + omitted, count);
		assert.ok(shown.every(item => Array.from(item.message).length <= 500));
	}

	const failed = await investigateAnalysis(inputs(async () => { throw new Error("Test worker failure"); }, ["Draft incomplete"]), basis);
	assert.equal(failed.geometryBlocked, true);
	assert.equal(failed.setupBlocked, true);
	assert.equal(failed.findings[0]?.evidence?.detail, "Test worker failure");

	await assert.rejects(investigateAnalysis(inputs(async () => {
		current = { ...basis, draftRevision: 9, specHash: "draft-9" };
		return clear;
	}), basis), /draft changed/);
	current = { ...basis };
	await assert.rejects(investigateAnalysis(inputs(async () => {
		writeFileSync(absoluteSource, "Changed STEP contents");
		return clear;
	}), basis), /STEP changed during analysis/);
	await assert.rejects(investigateAnalysis(inputs(async () => {
		assert.fail("must verify the source hash before accessing the worker");
	}), basis), /STEP hash changed before analysis/);
	writeFileSync(absoluteSource, step);

	const linked = { ...basis, sourceFile: "models/link.step" };
	symlinkSync(absoluteSource, join(projectDir, linked.sourceFile));
	current = linked;
	await assert.rejects(investigateAnalysis(inputs(async () => { assert.fail("must reject linked source"); }), linked), /Symbolic links are not accepted/);
	current = { ...basis };
	await assert.rejects(investigateAnalysis(inputs(async () => {
		controller.abort(new Error("Cancelled analysis"));
		return clear;
	}), basis, controller.signal), /Stopped while reading|Cancelled analysis/);
	console.log("PASS analysis findings: source and draft binding, geometry evidence and limitations, setup blockers, output bounds, worker failure and cancellation");
} finally {
	rmSync(projectDir, { recursive: true, force: true });
}
