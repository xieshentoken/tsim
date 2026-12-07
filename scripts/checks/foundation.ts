/**
 * Offline checks for modules new in the 2026-11-21 source: export and package path safety,
 * temperature-dependent fluids, surface power, preflight, contact inventory, documents and the
 * memory budget. Registered by scripts/check.ts; no solver or CAD runtime needed.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import ExcelJS from "exceljs";
import { checkedSource, inside, packagePath } from "../../src/engine/export/snapshot.ts";
import { inspectPackageZip } from "../../src/agent/attachments/package-zip.ts";
import { fluidEnthalpyChange, fluidPropertiesAt, fluidPropertyValue } from "../../src/spec/fluid-properties.ts";
import { assertBodyHeatSources, surfacePowerAsFlux, surfacePowerEvidence } from "../../src/engine/surface-power.ts";
import { buildPreflight } from "../../src/engine/preflight.ts";
import { cadContacts } from "../../src/collaboration/cad-mapping.ts";
import { parseDocument } from "../../src/documents/parse.ts";
import { effectiveMemoryBudget } from "../../src/engine/resource-assessment.ts";
import { validateSpec } from "../../src/spec/validate.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

function scratch(prefix: string): string {
	return mkdtempSync(join(realpathSync(tmpdir()), prefix));
}

export function foundationChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("case export: paths stay inside their roots, package paths are relative and plain, linked sources are refused", () => {
		assert.ok(inside("/a/b", "/a/b/c.txt") && inside("/a/b", "/a/b"));
		assert.ok(!inside("/a/b", "/a/bc/d") && !inside("/a/b", "/a/b/../c") && !inside("/a/b", "/x"));
		for (const bad of ["", "/abs", "a/../b", "a//b", "./a", "a\\b", "a\0b", "a\nb"]) assert.throws(() => packagePath(bad), /Invalid export package path/, JSON.stringify(bad));
		packagePath("case/system/controlDict");
		const dir = scratch("export-");
		try {
			mkdirSync(join(dir, "project", "cad"), { recursive: true });
			writeFileSync(join(dir, "project", "cad", "part.step"), "ISO-10303-21;");
			writeFileSync(join(dir, "secret.txt"), "outside");
			symlinkSync(join(dir, "secret.txt"), join(dir, "project", "cad", "link.step"));
			assert.equal(checkedSource(join(dir, "project", "cad", "part.step"), [join(dir, "project")]), join(dir, "project", "cad", "part.step"));
			assert.throws(() => checkedSource(join(dir, "secret.txt"), [join(dir, "project")]), /outside/);
			assert.throws(() => checkedSource(join(dir, "project", "cad", "link.step"), [join(dir, "project")]), /Linked export files/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("attachment packages: ZIPs with escaping, absolute, case-colliding or duplicate paths are refused before extraction", () => {
		const ok = inspectPackageZip(Buffer.from(zipSync({ "data/k.csv": strToU8("T,k\n25,5"), "cad/part.step": strToU8("ISO") })));
		assert.deepEqual(ok.map((m) => m.name).sort(), ["cad/part.step", "data/k.csv"]);
		for (const [name, files] of [
			["parent escape", { "../evil.txt": strToU8("x") }],
			["absolute", { "/etc/evil": strToU8("x") }],
			["dot segment", { "a/./b": strToU8("x") }],
			["case collision", { "Data/k.csv": strToU8("x"), "data/K.csv": strToU8("y") }],
		] as const) {
			assert.throws(() => inspectPackageZip(Buffer.from(zipSync(files as never))), /unsafe|case-colliding|duplicate/i, name);
		}
		assert.throws(() => inspectPackageZip(Buffer.from("not a zip at all, just some bytes padding padding")), /not a complete ZIP/);
	});

	check("temperature-dependent fluids: curves evaluate as defined, never extrapolate, and enthalpy integrates cp", () => {
		assert.equal(fluidPropertyValue({ kind: "constant", value: 4181 }, 40), 4181);
		const table = { kind: "table" as const, points: [{ temperatureC: 20, value: 1.0e-3 }, { temperatureC: 60, value: 0.5e-3 }] };
		assert.ok(Math.abs(fluidPropertyValue(table, 40) - 0.75e-3) < 1e-15, "linear between points");
		assert.throws(() => fluidPropertyValue(table, 61), /outside the property table/);
		const poly = { kind: "polynomial" as const, coefficients: [1000, -0.2, -0.003], referenceTemperatureC: 20 };
		assert.ok(Math.abs(fluidPropertyValue(poly, 30) - (1000 - 2 - 0.3)) < 1e-9, "Σ aᵢ (T − T0)ⁱ");
		const exp = { kind: "expPolynomial" as const, coefficients: [Math.log(1e-3), -0.02], referenceTemperatureC: 20 };
		assert.ok(Math.abs(fluidPropertyValue(exp, 30) - 1e-3 * Math.exp(-0.2)) < 1e-15, "exp(Σ aᵢ (T − T0)ⁱ)");
		const properties = {
			temperatureRangeC: [10, 80],
			densityKgPerM3: { kind: "constant" as const, value: 1000 },
			specificHeatJPerKgK: { kind: "table" as const, points: [{ temperatureC: 10, value: 4000 }, { temperatureC: 80, value: 4140 }] },
			conductivityWPerMK: { kind: "constant" as const, value: 0.6 },
			viscosityPaS: exp,
		};
		assert.throws(() => fluidPropertiesAt(properties, 85), /outside the fluid data range/);
		// cp linear in T: ∫ cp dT from 20 to 60 = 40 × cp(40) = 40 × 4060.
		assert.ok(Math.abs(fluidEnthalpyChange(properties, 20, 60) - 40 * 4060) < 1e-6);
		assert.ok(Math.abs(fluidEnthalpyChange(properties, 60, 20) + 40 * 4060) < 1e-6, "signed");
	});

	check("surface power: a total power becomes flux over the resolved area; one condition must resolve to one solid patch", () => {
		const spec = tutorial("01-tim-stack");
		spec.boundaries = spec.boundaries.map((b) => (b.condition.kind === "heatFlux" ? { ...b, condition: { kind: "surfacePower", powerW: 100 } } : b)) as never;
		assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
		const flux = surfacePowerAsFlux(spec);
		assert.ok(flux, "a layer stack's face area is known exactly");
		const heated = flux!.boundaries.find((b) => b.condition.kind === "heatFlux")!.condition as { wPerM2: number };
		assert.ok(Math.abs(heated.wPerM2 - 100 / (20e-3 * 20e-3)) < 1e-6, `${heated.wPerM2} W/m²`);
		const plan = { regions: [{ name: "chip", kind: "solid", patches: ["bottom"] }, { name: "tim", kind: "solid", patches: [] }] } as never;
		const [e] = surfacePowerEvidence(spec, plan);
		assert.equal(e.areaSource, "parametric geometry");
		assert.ok(Math.abs(e.fluxWPerM2! - 250000) < 1e-6);
		const shared = { regions: [{ name: "chip", kind: "solid", patches: ["bottom"] }, { name: "tim", kind: "solid", patches: ["bottom"] }] } as never;
		assert.throws(() => surfacePowerEvidence(spec, shared), /exactly one solid-region patch/);
		const bad = tutorial("01-tim-stack");
		bad.heatSources = [{ id: "h", body: "chip", powerW: 5, where: { kind: "bodyFace", body: "chip", side: "zMin" } } as never];
		assert.throws(() => assertBodyHeatSources(bad), /unsupported fields: where/);
	});

	check("preflight: names the physics, turns spec errors and unknown CAD units into blocking findings, never mutates", () => {
		const spec = tutorial("01-tim-stack");
		const before = JSON.stringify(spec);
		const clean = buildPreflight({ spec, issues: [] });
		assert.equal(clean.physics, "solid conduction");
		assert.equal(clean.status, "needs-review");
		assert.equal(JSON.stringify(spec), before);
		const blocked = buildPreflight({ spec, issues: [{ level: "error", path: "/materials/bnTim", message: "missing" }] });
		assert.equal(blocked.status, "needs-changes");
		const geometry = { source: { lengthUnit: "unknown" }, bodies: [{ index: 0, cadName: "BASE", volumeMm3: -5, boundaryShellCount: 1 }], limitations: ["sampled"] } as never;
		const cad = buildPreflight({ issues: [], geometry });
		assert.ok(cad.findings.some((f) => f.code === "units" && f.severity === "error"));
		assert.ok(cad.findings.some((f) => f.code === "signed-cad-volume:0"), "non-positive signed volume is reported, not discarded");
		assert.equal(cad.physics, "undetermined");
	});

	check("contact inventory: touching boxes give one contact pair and the faces on both sides; overlapping boxes are refused", () => {
		const { pairs, faces } = cadContacts([
			{ cadName: "DIE", minMm: [0, 0, 0], maxMm: [10, 10, 0.5] },
			{ cadName: "LID", minMm: [-5, -5, 0.5], maxMm: [15, 15, 2.5] },
			{ cadName: "PIN", minMm: [30, 30, 0], maxMm: [31, 31, 1] },
		]);
		assert.deepEqual(pairs, [["DIE", "LID"]]);
		assert.deepEqual(faces, [{ cadName: "DIE", side: "zMax" }, { cadName: "LID", side: "zMin" }]);
		assert.throws(() => cadContacts([{ cadName: "A", minMm: [0, 0, 0], maxMm: [2, 2, 2] }, { cadName: "B", minMm: [1, 1, 1], maxMm: [3, 3, 3] }]), /overlap/);
	});

	check("documents: CSV and XLSX tables are read with their cells; cached formula values are reported, not recomputed", async () => {
		const dir = scratch("docs-");
		try {
			writeFileSync(join(dir, "k.csv"), "part,k (W/mK)\nDIE,148\nTIM,5.2\n");
			const csv = await parseDocument(join(dir, "k.csv"), ".csv");
			assert.match(csv.text, /DIE/);
			assert.match(csv.text, /5\.2/);
			const book = new ExcelJS.Workbook();
			const sheet = book.addWorksheet("Materials");
			sheet.addRow(["part", "k (W/mK)", "k doubled"]);
			sheet.addRow(["LID", 390, { formula: "B2*2", result: 780 }]);
			await book.xlsx.writeFile(join(dir, "m.xlsx"));
			const xlsx = await parseDocument(join(dir, "m.xlsx"), ".xlsx");
			assert.match(xlsx.text, /Materials/);
			assert.match(xlsx.text, /LID/);
			assert.match(xlsx.text, /390/);
			assert.match(xlsx.text, /780/);
			await assert.rejects(parseDocument(join(dir, "k.csv"), ".exe"), /Unsupported attachment format/);
			writeFileSync(join(dir, "empty.csv"), "");
			await assert.rejects(parseDocument(join(dir, "empty.csv"), ".csv"), /empty/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("memory budget: RAM minus reserve and a measured local model, rounded down; an unmeasured model is stated, not zeroed silently", () => {
		const mac = effectiveMemoryBudget({ totalGB: 32 });
		assert.equal(mac.reserve, 6);
		assert.equal(mac.budgetGB, 26);
		assert.ok(mac.assumptions.some((a) => /could not be measured/.test(a)));
		const withModel = effectiveMemoryBudget({ totalGB: 32, localModelGB: 18.333 });
		assert.equal(withModel.budgetGB, 7.66, "floor, never rounded up");
		assert.equal(effectiveMemoryBudget({ totalGB: 3 }).reserve, 1);
		assert.throws(() => effectiveMemoryBudget({ totalGB: 0 }), /positive/);
	});
}
