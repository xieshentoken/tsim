/**
 * Graded-spreader designer (docs/graded-spreader.md §9): material law, request checks, outputs,
 * CalculiX comparison, the RVE interface option, and, when the runtimes are installed, the three
 * tools end to end (law → layered and insert designs → CalculiX check).
 *
 *   node scripts/test-spreader.ts                          offline parts only
 *   THERMAL_HOME=<home> node scripts/test-spreader.ts      + Python checks and tools (numeric runtime)
 *                                                          + CalculiX check (runtime/calculix)
 * THERMAL_NUMERIC_PYTHON_DIR and THERMAL_CALCULIX_ENV override the home's runtimes.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLaw, fitInterfaceConductance, hasselmanJohnson, lawAt, massFraction, PHASES, turnerCte, type LawInput } from "../src/engine/spreader/law.ts";
import { checkInput, prepareProblem, readPowerMap, type SpreaderInput } from "../src/engine/spreader/problem.ts";
import { insertsDxf, recipeCsv, roundedRect, summaryText, type SpreaderResult } from "../src/engine/spreader/outputs.ts";
import { compareVerification, findSpreaderRuntime, parseNodeTemperatures, type SpreaderRuntime } from "../src/engine/spreader/run.ts";
import { SPREADER_EXAMPLES, SpreaderStore, readSpreaderExample, type SpreaderRun } from "../src/engine/spreader/store.ts";
import { rveText, twoPhaseBounds, type RveInfo } from "../src/engine/rve.ts";
import { rveSpec } from "../src/agent/rve-tools.ts";
import { homeLayout } from "../src/platform/home.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { EnvScriptRuntime } from "../src/engine/runtime.ts";
import { spreaderTools } from "../src/agent/spreader-tools.ts";

const ok = (name: string) => console.log(`PASS ${name}`);

// ---------------------------------------------------------------- law
{
	const km = 390, kd = 1500, r = 50e-6;
	for (const phi of [0, 0.2, 0.5]) {
		assert.ok(Math.abs(hasselmanJohnson(km, kd, phi, r, 1e30) - twoPhaseBounds(km, kd, phi).maxwell) < 1e-9 * km, "α = 0 is Maxwell–Garnett");
		assert.ok(Math.abs(hasselmanJohnson(km, kd, phi, r, Infinity) - twoPhaseBounds(km, kd, phi).maxwell) < 1e-9 * km);
		assert.ok(Math.abs(hasselmanJohnson(km, kd, phi, r, 0) - km * (2 - 2 * phi) / (2 + phi)) < 1e-9, "h_c = 0: insulating spheres");
	}
	assert.equal(hasselmanJohnson(km, kd, 0, r, 5e7), km, "φ = 0 is the matrix");
	// The critical case k_d(1-α) = k_m: filler neither helps nor hurts.
	const hcrit = km / (r * (1 - km / kd));
	assert.ok(Math.abs(hasselmanJohnson(km, kd, 0.6, r, hcrit) - km) < 1e-9 * km, "critical interface: k = k_m at any φ");
	assert.ok(hasselmanJohnson(km, kd, 0.6, r, 5e7) > km && hasselmanJohnson(km, kd, 0.6, r, 5e6) < km, "good interface raises k, poor one lowers it");
	assert.equal(turnerCte(PHASES.copper, PHASES.diamond, 0), 17); assert.equal(turnerCte(PHASES.copper, PHASES.diamond, 1), 1);
	assert.ok(Math.abs(massFraction(PHASES.copper, PHASES.diamond, 0.5) - 3520 / (3520 + 8960)) < 1e-12);
	// Fit recovers the conductance from exact points, and flags extrapolation.
	const base: LawInput = { name: "t", matrix: PHASES.copper, filler: PHASES.diamond, particleDiameterUm: 100, interfaceConductanceWPerM2K: 1e7, phiMax: 0.65 };
	const truth = 3.2e7;
	const points = [0.1, 0.2, 0.3].map((phi) => ({ phi, kWPerMK: hasselmanJohnson(390, 1500, phi, 50e-6, truth), source: "synthetic" }));
	const hfit = fitInterfaceConductance({ ...base, points });
	assert.ok(Math.abs(hfit / truth - 1) < 1e-4, `fit ${hfit} vs ${truth}`);
	const law = buildLaw({ ...base, points });
	assert.ok(law.fitted && law.fit!.rmsRel < 1e-6 && law.fit!.extrapolatedAbove === 0.3);
	assert.ok(law.notes.some((n) => n.includes("extrapolated")));
	assert.ok(Math.abs(lawAt(law, 0.5) - hasselmanJohnson(390, 1500, 0.5, 50e-6, hfit)) < 0.5, "table interpolation");
	const poor = buildLaw({ ...base, interfaceConductanceWPerM2K: 1e6 });
	assert.ok(!poor.fitted && poor.notes.some((n) => n.startsWith("α ≥ 1")) && poor.notes.some((n) => n.includes("No RVE or measured points")));
	assert.throws(() => buildLaw({ ...base, phiMax: 1.2 }), /phiMax/);
	ok("law: Hasselman–Johnson limits, fit of h_c, extrapolation and poor-interface notes, CTE, recipe");
}

// ---------------------------------------------------------------- RVE interface option
{
	const spec = rveSpec("cad/rve.step", "matrix", { kind: "solid", name: "Cu", densityKgPerM3: 8960, specificHeatJPerKgK: 385, conductivity: { kind: "isotropic", wPerMK: 390 } } as never,
		{ kind: "solid", name: "D", densityKgPerM3: 3520, specificHeatJPerKgK: 509, conductivity: { kind: "isotropic", wPerMK: 1500 } } as never, "coarse", 4e7);
	assert.deepEqual(spec.interfaces, [{ between: ["matrix", "filler"], resistance: { kind: "contactResistance", m2KPerW: 1 / 4e7 } }]);
	assert.deepEqual(rveSpec("cad/rve.step", "matrix", {} as never, {} as never, "coarse").interfaces, []);
	const info: RveInfo = { file: "x", sizeMm: 0.4, diameterMm: 0.1, volumeFraction: 0.3, particles: 50, deltaTK: 1, directions: ["x"], matrix: "Cu", filler: "D", kMatrix: 390, kFiller: 1500, interfaceConductanceWPerM2K: 4e6, results: [{ axis: "x", runId: "r", heatW: 1, kWPerMK: 330 }] };
	const text = rveText(info, 390, 1500).join("\n");
	assert.match(text, /do not apply; Hasselman–Johnson/);
	assert.doesNotMatch(text, /OUTSIDE/);
	ok("rve_study: optional particle–matrix interface conductance; bounds text replaced by Hasselman–Johnson");
}

// ---------------------------------------------------------------- request checks
const law = buildLaw({ name: "diacu", matrix: PHASES.copper, filler: PHASES.diamond, particleDiameterUm: 100, interfaceConductanceWPerM2K: 5e7, phiMax: 0.65 });
const request = (over: Partial<SpreaderInput> = {}): SpreaderInput => ({
	name: "t", plate: { lengthMm: 20, widthMm: 16, thicknessMm: 1.5 },
	dies: [{ id: "a", powerW: 60, rectMm: [4, 5, 8, 9] }, { id: "b", powerW: 30, circleMm: [14.5, 8, 1.8], hotspots: [{ xMm: 14.5, yMm: 8.5, sigmaMm: 0.5, fraction: 0.3 }] }],
	cooling: [{ face: "bottom", hWPerM2K: 1.5e4, ambientC: 30 }],
	law: "diacu", process: "layers", budget: { meanPhi: 0.2 }, layers: { thicknessesMm: [0.3, 0.5, 0.7], maxStep: 0.3 },
	grades: [0, 0.3, 0.5, 0.65], resolution: "coarse", maxIterations: 25, ...over,
} as SpreaderInput);
{
	assert.deepEqual(checkInput(request(), law), []);
	const bad = checkInput(request({ dies: [{ id: "a", powerW: 5, rectMm: [18, 5, 22, 9] }], layers: { thicknessesMm: [0.5, 0.5] }, budget: { meanPhi: 0.2, fillerMassG: 1 }, cooling: [] }), law).join("\n");
	for (const m of [/leaves the 20 × 16 mm plate/, /add up to 1 mm, not the plate's 1.5 mm/, /exactly one budget/, /at least one cooled face/]) assert.match(bad, m);
	assert.match(checkInput(request({ cooling: [...request().cooling, { face: "bottom", fixedTemperatureC: 40 }] }), law).join("\n"), /overlap/);
	assert.match(checkInput(request({ process: "inserts", inserts: { groups: [["a", "b", "a"]] } }), law).join("\n"), /exactly once/);
	assert.match(checkInput(request({ process: "layeredInserts", inserts: { depth: "optimize", layersMm: [0.5] } }), law).join("\n"), /needs a fixed depth/);
	assert.match(checkInput(request({ grades: [0.9] }), law).join("\n"), /outside φ/);
	const p = prepareProblem(request({ budget: { fillerMassG: 0.3 } }), law, () => "");
	assert.ok(Math.abs((p.problem.budget as { diamondVolumeMm3: number }).diamondVolumeMm3 - 0.3 / 3520 * 1e6) < 1e-9, "mass budget → volume");
	assert.deepEqual(readPowerMap("1,2\n3,4\n", "m.csv"), { nx: 2, ny: 2, values: [1, 2, 3, 4] });
	assert.throws(() => readPowerMap("1,2\n3\n", "m.csv"), /rectangular/);
	assert.throws(() => readPowerMap("0,0", "m.csv"), /positive power density/);
	const ins = prepareProblem(request({ process: "inserts" }), law, () => "");
	assert.ok(ins.assumptions.some((a) => a.includes("Laser-weld seam")) && (ins.problem.inserts as { depth: string }).depth === "through");
	ok("request checks: footprints, layer sums, budget, cooling, grades; defaults reported as assumptions");
}

// ---------------------------------------------------------------- outputs
{
	const rr = roundedRect(0, 0, 10, 6, 1);
	assert.equal(rr.length, 8);
	assert.equal(rr.filter((p) => p[2] > 0).length, 4, "four corner arcs");
	assert.ok(Math.abs(rr[1][2] - Math.tan(Math.PI / 8)) < 1e-12);
	const des = { kind: "inserts" as const, inserts: [{ dies: ["a"], x0Mm: 2, x1Mm: 10, y0Mm: 3, y1Mm: 11, cornerRadiusMm: 1, depthMm: 1.5, through: true, areaMm2: 63.1, seamLengthMm: 30.3, phi: [0.65] }] };
	const dxf = insertsDxf(des, { lengthMm: 20, widthMm: 16 }, [{ id: "a", boxMm: [4, 5, 8, 9] }]);
	assert.equal(dxf.match(/LWPOLYLINE/g)?.length, 3);
	assert.ok(dxf.includes("INSERT_THROUGH") && dxf.trimEnd().endsWith("EOF"));
	const metrics = (t: number, v: number) => ({ objective: t - 30, dies: [{ id: "a", maxC: t, meanC: t - 2, maxSurfaceC: t + 0.5 }], maxDieC: t, maxDieSurfaceC: t + 0.5, maxTopC: t, maxC: t, diamondMm3: v, diamondG: v * 3.52e-3, meanPhi: v / 480, heatOutW: 90, heatInW: 90 });
	const result: SpreaderResult = { schemaVersion: 1, mode: "inserts", objective: "peak", referenceC: 30, budgetMm3: 96, plateMm3: 480, grid: { cells: 1000, nx: 10, ny: 10, nz: 10, minCellMm: 0.3, maxCellMm: 1, dzMm: [] }, solves: 50, seconds: 3, history: [],
		results: { base: { metrics: metrics(80, 0) }, uniform: { metrics: metrics(70, 96) }, max: { metrics: metrics(58, 312) }, design: { metrics: metrics(62, 96), design: des }, freeBound: { metrics: metrics(61.5, 96) } } };
	const text = summaryText(result, law, ["Pocket corner radius 1 mm (assumed milling tool)."]).join("\n");
	assert.match(text, /8\.00 K cooler than the same filler spread evenly/);
	assert.match(text, /Free-grading reference at this budget/);
	assert.match(text, /3\.3× the filler/);
	assert.match(text, /Assumptions:\n- Pocket corner radius/);
	const csv = recipeCsv(result.results.design as never, law)!;
	assert.match(csv.split("\n")[1], /^1,a,2\.000,10\.000,3\.000,11\.000,1\.000,1\.500,1,1\.500,0\.6500,/);
	ok("outputs: rounded-rectangle DXF with corner arcs, recipe CSV, summary against the baselines");
}

// ---------------------------------------------------------------- CalculiX comparison
{
	const dat = "\n S T E P 1\n temperatures for set NTOP and time  0.1000000E+01\n\n         1  5.0000000E+01\n         2  6.1000000E+01\n         3  4.0000000E+01\n";
	const t = parseNodeTemperatures(dat);
	assert.equal(t.get(2), 61);
	const e = { label: "design", referenceC: 25, refine: 2, cells: 8, levels: 2, quantisationMaxRelK: 0, dieNodes: { a: [1, 2] }, fvFine: { dies: [{ id: "a", maxSurfaceC: 61.2 }] }, fvDesignGrid: { dies: [{ id: "a", maxSurfaceC: 61.6 }] } };
	const c = compareVerification(e, t);
	assert.equal(c.verdict, "agrees"); assert.ok(Math.abs(c.worstK - 0.2) < 1e-9 && Math.abs(c.gridErrorK - 0.4) < 1e-9);
	assert.equal(compareVerification({ ...e, fvFine: { dies: [{ id: "a", maxSurfaceC: 63 }] } }, t).verdict, "check");
	assert.throws(() => compareVerification(e, new Map([[1, 50]])), /temperature is missing/);
	ok("CalculiX check: NODE PRINT parsing, agreement within max(0.1 K, 1 % of the rise)");
}

// ---------------------------------------------------------------- runtimes: Python suite and the tools
const home = process.env.THERMAL_HOME ? homeLayout(process.env.THERMAL_HOME) : undefined;
const numericEnv = home ? appNumericEnvironment(home, process.env) : process.env;
const site = numericEnv.THERMAL_NUMERIC_PYTHON_DIR;
const examplesDir = fileURLToPath(new URL("../examples/graded-spreader/", import.meta.url));
for (const id of SPREADER_EXAMPLES) {
	const example = readSpreaderExample(examplesDir, id);
	assert.deepEqual(checkInput(example.design, buildLaw(example.material)), []);
}
if (!site) {
	console.log("SKIP Python checks and tools: no numeric runtime (set THERMAL_HOME or THERMAL_NUMERIC_PYTHON_DIR)");
} else {
	const python = home ? join(home.runtime, "python/bin/python3") : "python3";
	execFileSync(python, ["-I", "-B", fileURLToPath(new URL("./test-spreader.py", import.meta.url))], { stdio: "inherit", env: { ...process.env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", THERMAL_NUMERIC_PYTHON_DIR: site } });
	const ccxEnv = process.env.THERMAL_CALCULIX_ENV ?? (home ? join(home.runtime, "calculix", "calculix-env.sh") : undefined);
	const runtime: SpreaderRuntime = home && !process.env.THERMAL_CALCULIX_ENV ? findSpreaderRuntime(home) : { env: { ...process.env, OPENBLAS_NUM_THREADS: "1", THERMAL_NUMERIC_PYTHON_DIR: site }, ...(ccxEnv && existsSync(ccxEnv) ? { calculix: new EnvScriptRuntime(ccxEnv, process.env) } : {}) };
	const dir = mkdtempSync(join(tmpdir(), "thermal-spreader-"));
	try {
		let confirmed = false;
		const tools = spreaderTools({ state: { projectDir: dir } as never, runtime, examplesDir,
			ui: { reviewGeometry: async () => confirmed ? { confirmed: true } : { confirmed: false, feedback: "Cancel" } } });
		const tool = (name: string) => tools.find((t) => t.name === name)!;
		const run = async (name: string, input: unknown) => (await tool(name).execute("t", input as never, undefined, undefined, undefined as never)) as { content: Array<{ text: string }>; details: Record<string, unknown> };
		const lawOut = await run("spreader_material_law", { name: "diacu", matrix: { preset: "copper" }, filler: { preset: "diamond", conductivityWPerMK: 1400 }, particleDiameterUm: 100, interfaceConductanceWPerM2K: 3e7, phiMax: 0.65,
			points: [{ phi: 0.6, kWPerMK: 620, source: "datasheet (example)" }] });
		assert.match(lawOut.content[0].text, /Fit: 1 points/);
		const store = new SpreaderStore(dir);
		assert.equal((await run("design_spreader_example", { example: "gan-welded-insert" })).details.cancelled, true);
		assert.deepEqual(store.list(), []);
		confirmed = true;
		writeFileSync(join(dir, "map.csv"), "1,1,1\n1,3,1\n1,1,1\n");
		const layered = await run("design_graded_spreader", { ...request({ name: "stack" }), dies: [{ id: "a", powerW: 60, rectMm: [4, 5, 8, 9], powerMapFile: "map.csv", cteMaxPpmK: 12 }, request().dies[1]] });
		assert.match(layered.content[0].text, /cooler than the (same filler spread evenly|uniform plate at the full budget)/);
		const layeredDir = join(dir, String(layered.details.outDir));
		for (const f of ["summary.md", "result.json", "recipe.csv", "figure-temperature.png", "figure-filler.png", "figure-history.png"]) assert.ok(existsSync(join(layeredDir, f)), f);
		const r1 = JSON.parse(readFileSync(join(layeredDir, "result.json"), "utf8")) as SpreaderResult;
		const cte = (r1.results.design as { metrics: { cteUnderDiePpmK: Record<string, number> } }).metrics.cteUnderDiePpmK;
		assert.ok(cte.a <= 12 * 1.001, `CTE limit held: ${cte.a}`);
		assert.match(store.figure((layered.details.run as SpreaderRun).id, "temperature"), /^data:image\/png;base64,iVBOR/);
		const inserts = await run("design_graded_spreader", request({ name: "ins", process: "inserts", inserts: { gapMm: 1.0, edgeMarginMm: 0.8, cornerRadiusMm: 0.8 } }));
		const insertId = (inserts.details.run as SpreaderRun).id;
		assert.ok(existsSync(store.artifact(insertId, "inserts.dxf")));
		assert.match(inserts.content[0].text, /Inserts \([12]\), laser-welded/);
		ok("tools: law (fitted to a point), layered design with a power map and CTE limit, insert design with DXF and figures");
		if (runtime.calculix) {
			const v = await run("verify_graded_spreader", { runId: insertId, refine: 2 });
			assert.match(v.content[0].text, /agree within/, v.content[0].text);
			ok(`verify_graded_spreader: ${v.content[0].text.split("\n")[0]}`);
		} else console.log("SKIP verify_graded_spreader: no CalculiX runtime (THERMAL_CALCULIX_ENV or <home>/runtime/calculix)");
		const diagnostic = await run("design_graded_spreader", request({
			name: "stack", budget: { meanPhi: 0.01 }, grades: [0.5, 0.65], maxIterations: 5, compareFree: false,
		}));
		const rejected = diagnostic.details.run as SpreaderRun;
		assert.equal(rejected.status, "diagnostic");
		assert.throws(() => store.artifact(rejected.id, "recipe.csv"), /does not belong/);
		assert.notEqual(rejected.id, (layered.details.run as SpreaderRun).id);
		assert.equal(store.list().length, 3);
		ok("same-name runs are isolated and an infeasible recipe cannot be exported");
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log("PASS test-spreader.ts");
