/**
 * Offline checks for mapping tables (phase 2, part 5): export, parsing with units in the headers,
 * the import's spec changes and its refusals, exact material resolution, and the tools.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materialResolver, mappingTools } from "../../src/agent/mapping-tools.ts";
import { ProjectState } from "../../src/agent/project-state.ts";
import { mappingChanges, mappingCsv, MappingTableError, parseMappingTable, type MappingBody } from "../../src/spec/mapping-table.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";
import { validateSpec } from "../../src/spec/validate.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

const body = (index: number, cadName: string, size: [number, number, number]): MappingBody => ({ index, cadName, minMm: [0, 0, 0], maxMm: size, volumeMm3: size[0] * size[1] * size[2] });
const plate: MappingBody[] = [body(0, "BASE", [40, 24, 2]), ...Array.from({ length: 12 }, (_, i) => body(i + 1, `pin_${i + 1}`, [2, 1, 2])), body(13, "SCREW", [3, 3, 8])];

function cadSpec(tutorial: (n: string) => SimulationSpec): SimulationSpec {
	const t = tutorial("01-tim-stack");
	return {
		...t,
		geometry: { kind: "cad", file: "cad/plate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "base", cadName: "BASE", role: "solid", material: "copper" }, { id: "pins", cadName: "pin_*", role: "solid", material: "copper" }, { id: "screw", cadName: "SCREW", role: "ignore", material: "copper" }] },
		materials: { copper: t.materials.copper },
		heatSources: [{ id: "baseHeat", body: "base", powerW: 12 }],
		boundaries: [{ id: "cooled", where: { kind: "bodyFace", body: "base", side: "zMax" }, condition: { kind: "convective", hWPerM2K: 500, ambientTemperatureC: 25 } }],
		interfaces: [],
		assumptions: [],
	} as unknown as SimulationSpec;
}

export function mappingChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("mapping export: one row per CAD body with part, role, material values and the part's power on its first row", () => {
		const csv = mappingCsv(cadSpec(tutorial), [...plate, body(14, "LABEL", [5, 5, 0.1])]);
		const lines = csv.trim().split("\n");
		assert.equal(lines.length, 16);
		assert.equal(lines[0], "bodyIndex,cadName,size [mm],volume [mm3],part,role,material,materialName,k [W/(m·K)],density [kg/m3],cp [J/(kg·K)],power [W],note");
		assert.match(lines[1], /^0,BASE,40 x 24 x 2,1920,base,solid,copper,Copper C110,388,8940,385,12,$/);
		assert.match(lines[2], /^1,pin_1,2 x 1 x 2,4,pins,solid,copper,/);
		assert.match(lines[15], /^14,LABEL,.*,not in the setup$/);
	});

	check("mapping import: units from the headers (g/cm3, kJ/(kg·K), mW), semicolons, spreadsheet text; columns without units refused", () => {
		const t = parseMappingTable("cadName;part;material;k [W/(m·K)];density [g/cm3];cp [kJ/(kg·K)];power [mW]\nBASE;base;AlX;130;2,67;0,89;12000\n");
		assert.deepEqual(t.rows[0], { line: 2, cadName: "BASE", part: "base", material: "AlX", kWPerMK: 130, densityKgPerM3: 2670, specificHeatJPerKgK: 890, powerW: 12 });
		assert.throws(() => parseMappingTable("cadName,power\nBASE,12\n"), (e: Error) => e instanceof MappingTableError && /does not state its unit/.test(e.message));
		assert.throws(() => parseMappingTable("cadName,power [furlong]\nBASE,12\n"), /unit 'furlong'/);
		assert.throws(() => parseMappingTable("name,x\n1,2\n"), /No header row with a CAD name column/);
		const xlsx = ['[Sheet "Parts"; visibility: visible]', 'Row 1: A1: {"value":"CAD name"} | B1: {"value":"Material"}', 'Row 2: A2: {"value":"BASE"} | B2: {"value":"copper"}'].join("\n");
		assert.deepEqual(parseMappingTable(xlsx).rows, [{ line: 2, cadName: "BASE", material: "copper" }]);
	});

	check("mapping import: rows of one part merge under a pattern covering exactly their bodies; materials, heat and the spec validate", () => {
		const spec = cadSpec(tutorial);
		const rows = parseMappingTable(["cadName,part,role,material,k [W/(m·K)],density [kg/m3],cp [J/(kg·K)],power [W]", "BASE,base,solid,aluminium6063,,,,20", ...Array.from({ length: 12 }, (_, i) => `pin_${i + 1},pins,solid,Pin alloy,150,2700,900,`), "SCREW,screw,ignore,,,,,"].join("\n")).rows;
		const r = mappingChanges(spec, plate, rows, materialResolver(spec), "plate.csv");
		assert.deepEqual(r.problems, []);
		const bodies = r.changes.find((c) => c.path === "/geometry/bodies")!.value as Array<{ id: string; cadName: string; material: string; role: string }>;
		assert.deepEqual(bodies.map((b) => [b.id, b.cadName, b.role, b.material]), [["base", "BASE", "solid", "aluminium6063"], ["pins", "pin_*", "solid", "pin_alloy"], ["screw", "SCREW", "ignore", "aluminium6063"]]);
		assert.deepEqual(r.changes.find((c) => c.path === "/heatSources")!.value, [{ id: "baseHeat", body: "base", powerW: 20 }]);
		const alloy = r.changes.find((c) => c.path === "/materials/pin_alloy")!.value as { source: { kind: string; method: string } };
		assert.match(alloy.source.method, /plate\.csv, row 3/);
		const next = structuredClone(spec) as unknown as Record<string, unknown>;
		for (const c of r.changes) {
			const [, a, b] = c.path.split("/");
			if (b) (next[a] as Record<string, unknown>)[b] = c.value;
			else next[a] = c.value;
		}
		assert.deepEqual(validateSpec(next as unknown as SimulationSpec).filter((i) => i.level === "error"), []);
	});

	check("mapping import refuses: unknown names, uncovered bodies, unresolvable or ambiguous materials, unmergeable parts, conflicting powers, stale references", () => {
		const spec = cadSpec(tutorial);
		const run = (lines: string[]) => mappingChanges(spec, plate, parseMappingTable(lines.join("\n")).rows, materialResolver(spec), "t").problems.join(" | ");
		const head = "cadName,part,material,power [W]";
		assert.match(run([head, "BASE,base,copper,", "pin_*,pins,copper,", "SCREW,screw,copper,", "GHOST,ghost,copper,"]), /no body of the model is called 'GHOST'/);
		assert.match(run([head, "BASE,base,copper,"]), /No row covers 13 bodies: pin_1/);
		assert.match(run([head, "BASE,base,unobtainium,", "pin_*,pins,copper,", "SCREW,screw,copper,"]), /'unobtainium' is not in the libraries/);
		// Two pins of the same part and the screw: no single pattern covers exactly them.
		assert.match(run([head, "BASE,base,copper,", "pin_1,odd,copper,", "SCREW,odd,copper,", "pin_*,pins,copper,"]), /no single '\*' pattern covers exactly its bodies/);
		assert.match(run([head, "BASE,base,copper,5", "pin_*,base,copper,7", "SCREW,screw,copper,"]), /different powers|no single/);
		assert.match(run([head, "BASE,plate,copper,", "pin_*,pins,copper,", "SCREW,screw,copper,"]), /boundary 'cooled' \(body 'base'\)/);
		// Exact names only: 'cu' is an alias of copper, 'copp' is nothing.
		const resolver = materialResolver({ materials: {} });
		assert.equal((resolver.resolve("cu") as { key: string }).key, "copper");
		assert.equal(resolver.resolve("copp"), undefined);
		assert.equal((resolver.resolve("Water") as { key: string }).key, "water");
	});

	check("mapping tools: export writes a CSV into exports/, import previews and applies only without problems", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mapping-"));
		try {
			const state = new ProjectState(dir, "v2512");
			const spec = cadSpec(tutorial) as unknown as Record<string, unknown>;
			state.applyChanges(Object.entries(spec).filter(([k]) => !["runtime", "schemaVersion", "assumptions"].includes(k)).map(([k, v]) => ({ path: `/${k}`, value: v, source: "user" as const, rationale: "test" })));
			const engine = { inspectGeometry: async () => ({ bodies: plate.map((b) => ({ cadName: b.cadName, minMm: b.minMm, maxMm: b.maxMm, volumeMm3: b.volumeMm3 })) }) };
			const [exp, imp] = mappingTools({ engine: engine as never, state });
			const run = (tool: typeof exp, input: object) => tool.execute("t", input as never, undefined as never, undefined as never, undefined as never).then((r) => (r.content[0] as { text: string }).text);
			assert.match(await run(exp, {}), /Wrote 14 rows to exports\/mapping-/);
			const written = readFileSync(join(dir, "exports", readdirSync(join(dir, "exports"))[0]), "utf8");
			assert.ok(written.startsWith("﻿bodyIndex,cadName"));
			const bad = await run(imp, { table: "cadName,part,material\nBASE,base,copper\n", apply: true });
			assert.match(bad, /Not applied/);
			assert.equal((state.draft.geometry as { bodies: unknown[] }).bodies.length, 3);
			const good = "cadName,part,material,power [W]\nBASE,base,aluminium6063,30\npin_*,pins,aluminium6063,\nSCREW,screw,copper,\n";
			assert.match(await run(imp, { table: good }), /Preview only/);
			assert.equal((state.draft.heatSources as Array<{ powerW: number }>)[0].powerW, 12);
			assert.match(await run(imp, { table: good, apply: true }), /Applied to the setup/);
			assert.equal((state.draft.heatSources as Array<{ powerW: number }>)[0].powerW, 30);
			assert.equal((state.draft.geometry as { bodies: Array<{ material: string }> }).bodies[0].material, "aluminium6063");
			await assert.rejects(run(imp, {}), /exactly one/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
