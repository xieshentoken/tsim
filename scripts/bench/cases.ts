/**
 * Benchmark cases: complete runs (spec → case → mesh → solve → checks → numbers) with reference
 * values. Each reference names its source, because they are not equally strong:
 *
 *   analytic     an exact answer for this setup (1D conduction, an energy balance)
 *   correlation  a textbook correlation; the run's own check also judges it
 *   recorded     a verified earlier run of the same setup (regression), with date and machine
 *
 * Synthetic STEP files come from scripts/dev/synthetic_step.py (gmsh/OpenCASCADE).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LIBRARY } from "../../src/spec/library.ts";
import { fluidMaterialProperties } from "../../src/spec/fluid-properties.ts";
import type { Probe, SimulationSpec, SolidMaterial } from "../../src/spec/schema.ts";
import type { FaceCriteria } from "../../src/engine/cad/face-groups.ts";
import type { LocalEngine } from "../../src/engine/local-engine.ts";
import { Value } from "typebox/value";
import { adoptionChanges, type Lineage } from "../../src/engine/cad/simplify.ts";

export interface AfterRun {
	openfoam: LocalEngine;
	runId: string;
	spec: SimulationSpec;
	projectDir: string;
}

export interface Expectation {
	label: string;
	metric: string;
	where?: RegExp;
	unit?: string;
	value: number;
	/** Allowed difference: absolute (in the metric's unit) or relative (fraction); either passes. */
	tolerance: { abs?: number; rel?: number };
	/** The value is a bound the run must not cross, instead of a target. */
	bound?: "upper" | "lower";
	source: "analytic" | "correlation" | "recorded";
	note: string;
}

export interface BenchCase {
	id: string;
	title: string;
	/** fast: seconds to a minute here; slow: several minutes on the 2-core development VM. */
	speed: "fast" | "slow";
	needs: Array<"openfoam" | "gmsh" | "calculix">;
	/** STEP fixtures the case needs in the project's cad/ folder. */
	cad?: string[];
	spec: () => SimulationSpec;
	expect: Expectation[];
	/** The run must fail at generate_case with this message (refusal cases). */
	refuses?: RegExp;
	/** An uncertainty study (uncertainty_study): each input's contribution to a quantity against its exact value. */
	uncertainty?: { inputs: Array<{ label: string; path: string; percent: number; reason: string }>; quantity: "avgSurfaceC"; expected: Record<string, number>; combined: number; tolerance: number };
	/** An RVE study (rve_study): each direction's k must lie within the Hashin–Shtrikman bounds. */
	rve?: { matrix: SolidMaterial; filler: SolidMaterial; volumeFraction: number; diameterMm: number; sizeInDiameters: number; seed: number };
	/** Run the spec as a calibration (calibrate) of one input and check the recovered value. */
	calibration?: { name: string; path: string; min: number; max: number; budgetRuns: number; expected: number; tolerance: { rel: number }; note: string };
	/** Run the spec as a mesh-independence study (mesh_study) and check each quantity's convergence. */
	meshStudy?: { expect: Array<{ quantity: string; convergence: "monotonic" | "oscillatory" | "unchanged" | "unreliable order"; orderRange?: [number, number]; extrapolated?: { value: number; tolerance: number; source: Expectation["source"] }; note: string }> };
	/** Face groups to save before the run (save_face_group): chosen by criteria on the case's STEP file. */
	faceGroups?: Array<{ id: string; file: string; criteria: FaceCriteria; expectCount: number }>;
	/** More checks after the run; returns problems (empty: pass) and lines for the record. */
	afterRun?: (ctx: AfterRun) => Promise<{ problems: string[]; lines: string[] }>;
	/** Judge the run against analysis plans (check_acceptance) and expect each overall verdict. */
	acceptance?: Array<{ plan: Omit<import("../../src/workflow/analysis-plan.ts").AnalysisPlan, "version" | "createdAt" | "agreedWithUser">; overall: string; margin?: { quantity: string; value: number; tolerance: number }; missing?: RegExp }>;
	/** Steps before the run on the engine (model simplification): returns the spec to run. */
	prepare?: (ctx: { openfoam: LocalEngine; projectDir: string }, spec: SimulationSpec) => Promise<{ spec: SimulationSpec; problems: string[]; lines: string[] }>;
	/** Sensors read after the run (read_sensors), before the checks and metrics. */
	sensorsAfter?: Probe[];
	/** Verification checks that must pass by name (beyond "no check failed"). */
	mustPass?: string[];
	/** Run the spec as a study with these variants and goals; each variant's table value is checked. */
	study?: {
		goals: NonNullable<SimulationSpec["goals"]>;
		variants: Array<{ label: string; changes: Array<{ path: string; value: unknown }> }>;
		expect: Array<{ variant: string; quantity: "maxSurfaceC" | "avgSurfaceC"; value: number; tolerance: number; source: Expectation["source"]; note: string }>;
	};
}

/**
 * Tutorial 1's exact temperature at height z (mm): 40 °C on top, q″ = 250 kW/m² through copper
 * (2 mm, 388 W/mK), contact 5e-6 m²K/W, TIM (0.2 mm, 4.2 W/mK), contact, silicon (0.5 mm, 148 W/mK).
 */
export function timStackC(z: number): number {
	const q = 250_000;
	const R = 5e-6;
	let s = (2.7 - Math.max(z, 0.7)) / 388e3;
	if (z < 0.7) s += R + (0.7 - Math.max(z, 0.5)) / 4.2e3;
	if (z < 0.5) s += R + (0.5 - z) / 148e3;
	return 40 + q * s;
}
const round4 = (x: number) => Number(x.toFixed(4));

/** The closed-channel plate (scripts/dev/synthetic_step.py channel_plate) with water in its U channel. */
function channelPlateSpec(file: string): SimulationSpec {
	return {
		schemaVersion: "0.1",
		title: `Closed channel plate ${file.includes("vent") ? "with a vent" : ""}`.trim(),
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "al" }] },
		fluidDomain: {
			kind: "internalChannels", material: "water", description: "the U channel inside the plate", hostBody: "plate",
			ports: [{ id: "in", centerMm: [0, 12, 5], normal: [-1, 0, 0], diameterMm: 6 }, { id: "out", centerMm: [0, 28, 5], normal: [-1, 0, 0], diameterMm: 6 }],
		},
		materials: { al: lib("aluminium6063"), water: { kind: "fluid", name: "Water", preset: "water" } },
		heatSources: [],
		boundaries: [
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 20_000 } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.1 } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "coarse", maxCells: 400_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature", "pressureDrop", "coolantTemperatureRise"], probes: [] },
		assumptions: [],
	} as SimulationSpec;
}

const tutorial = (name: string): SimulationSpec => JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "tutorials", name, "spec.json"), "utf8"));
const lib = (id: string) => structuredClone(LIBRARY.find((e) => e.id === id)!.material);

/** Adopts a simplification candidate into a bench spec, as adopt_geometry_candidate does after approval. */
function adopt(spec: SimulationSpec, lineage: Lineage, opts: Parameters<typeof adoptionChanges>[2] = {}): { spec: SimulationSpec; problems: string[]; notes: string[] } {
	const draft = structuredClone(spec) as unknown as Record<string, unknown>;
	const { changes, problems, notes } = adoptionChanges(draft, lineage, opts);
	for (const c of changes) Value.Pointer.Set(draft, c.path, c.value);
	return { spec: draft as unknown as SimulationSpec, problems, notes };
}
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

const RECORDED_OCT = "OpenFOAM v2512 / CalculiX 2.21 on the arm64 development VM, 2026-10";

function cadSpec(title: string, file: string, bodies: Array<[cadName: string, id: string, material: string]>, rest: Partial<SimulationSpec>): SimulationSpec {
	return {
		schemaVersion: "0.1",
		title,
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: bodies.map(([cadName, id, material]) => ({ id, cadName, role: "solid", material })) },
		materials: {},
		heatSources: [],
		boundaries: [],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "medium", maxCells: 300_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [],
		...rest,
	};
}

export const CASES: BenchCase[] = [
	{
		id: "tim-stack",
		title: "Tutorial 1: chip, TIM, copper spreader (1D conduction, 100 W)",
		speed: "fast",
		needs: ["openfoam"],
		// Sensors both ways: two probes in the spec (written by the solver), two read after the run
		// (postProcess on the finished case). The exact 1D temperatures stand in for measurements.
		spec: () => {
			const spec = tutorial("01-tim-stack");
			spec.outputs.probes = [
				{ name: "chipMid", pointMm: [10, 10, 0.25], measuredC: round4(timStackC(0.25)), uncertaintyK: 0.05, note: "exact 1D value as the measurement" },
				{ name: "spreaderTop", pointMm: [10, 10, 2.6], measuredC: round4(timStackC(2.6)), uncertaintyK: 0.05, note: "exact 1D value as the measurement" },
			];
			return spec;
		},
		sensorsAfter: [
			{ name: "timMid", pointMm: [10, 10, 0.6], measuredC: round4(timStackC(0.6)), uncertaintyK: 0.05 },
			{ name: "timOffGrid", pointMm: [7.3, 11.1, 0.63], measuredC: round4(timStackC(0.63)), uncertaintyK: 0.05 },
		],
		expect: [
			{ label: "heated face", metric: "heatedSurfaceTemperature", where: /^average/, value: 56.538, tolerance: { abs: 0.01 }, source: "analytic", note: "40 °C + q″·(Σ t/k + 2 contact resistances), q″ = 250 kW/m²" },
			...([["chipMid", 0.25, "in the chip (probe in the spec)"], ["spreaderTop", 2.6, "in the spreader (probe in the spec)"], ["timMid", 0.6, "mid-TIM, on a mesh vertex (read after the run)"], ["timOffGrid", 0.63, "in the TIM, off the mesh lines (read after the run)"]] as const).map(
				([name, z, what]): Expectation => ({ label: `sensor ${name}`, metric: "probeTemperature", where: new RegExp(`^${name} `), value: timStackC(z), tolerance: { abs: 0.01 }, source: "analytic", note: `linear 1D profile at z = ${z} mm, ${what}` }),
			),
		],
		mustPass: ["1D thermal resistance", "Energy balance", "Sensors"],
		// The analysis plan judges the same run: without a mesh study a ±0.5 K accuracy is not shown
		// (incomplete); a plain limit passes with its margin to the exact hottest temperature.
		acceptance: [
			{ plan: { question: "Does the die stay below 70 °C, to ±0.5 K?", targets: [{ quantity: "maxTemperatureC", max: 70, accuracy: { abs: 0.5 } }], evidence: { meshStudy: "auto", uncertainty: "ifClose" } }, overall: "incomplete", missing: /mesh study/ },
			{ plan: { question: "Does the die stay below 70 °C?", targets: [{ quantity: "maxTemperatureC", max: 70 }], evidence: { meshStudy: "no", uncertainty: "no" } }, overall: "accepted", margin: { quantity: "maxTemperatureC", value: 70 - timStackC(0), tolerance: 0.01 } },
			{ plan: { question: "Does the die stay below 55 °C?", targets: [{ quantity: "maxTemperatureC", max: 55 }], evidence: { meshStudy: "no", uncertainty: "no" } }, overall: "fails" },
		],
	},
	{
		id: "tim-orthotropic",
		title: "Tutorial 1 with an orthotropic TIM on its side (in-plane 40, through-plane 4.2 W/mK, axis along x)",
		speed: "fast",
		needs: ["openfoam"],
		// Heat crosses the TIM in its plane: the exact 1D answer with k = 40. Catches ESI's coupled
		// patches taking |kappa| (they need directionalSolidThermo) and a rotation that is ignored.
		spec: () => {
			const spec = tutorial("01-tim-stack");
			spec.title = "Tutorial 1, orthotropic TIM on its side";
			(spec.materials.bnTim as { conductivity: unknown }).conductivity = { kind: "orthotropic", inPlaneWPerMK: 40, throughPlaneWPerMK: 4.2, throughPlaneAxis: [1, 0, 0] };
			return spec;
		},
		expect: [{ label: "heated face", metric: "heatedSurfaceTemperature", where: /^average/, value: 40 + 250_000 * (2e-3 / 388 + 5e-6 + 0.2e-3 / 40 + 5e-6 + 0.5e-3 / 148), tolerance: { abs: 0.01 }, source: "analytic", note: "1D series resistances with the TIM's in-plane k across the gap" }],
		mustPass: ["1D thermal resistance", "Energy balance", "Anisotropic conduction at walls"],
	},
	{
		id: "tim-orthotropic-calculix",
		title: "The same TIM in CalculiX (warpage setup, no contact resistances)",
		speed: "fast",
		needs: ["calculix"],
		spec: () => {
			const spec = tutorial("01-tim-stack");
			spec.title = "Tutorial 1, orthotropic TIM on its side, CalculiX";
			spec.interfaces = [];
			spec.assumptions = spec.assumptions.filter((a) => !a.path.startsWith("/interfaces"));
			const m = spec.materials as Record<string, { conductivity?: unknown; mechanical?: unknown }>;
			m.bnTim.conductivity = { kind: "orthotropic", inPlaneWPerMK: 40, throughPlaneWPerMK: 4.2, throughPlaneAxis: [1, 0, 0] };
			m.bnTim.mechanical = { youngsModulusGPa: 0.01, poissonRatio: 0.45, ctePpmPerK: 100 };
			m.silicon.mechanical = { youngsModulusGPa: 130, poissonRatio: 0.28, ctePpmPerK: 2.6 };
			m.copper.mechanical = { youngsModulusGPa: 117, poissonRatio: 0.34, ctePpmPerK: 17 };
			spec.mechanics = { referenceTemperatureC: 25, support: { kind: "free" } } as never;
			return spec;
		},
		expect: [{ label: "hottest point", metric: "maxTemperature", value: 40 + 250_000 * (2e-3 / 388 + 0.2e-3 / 40 + 0.5e-3 / 148), tolerance: { abs: 0.01 }, source: "analytic", note: "1D series resistances with the TIM's in-plane k (*CONDUCTIVITY, TYPE=ANISO)" }],
		mustPass: ["1D thermal resistance"],
	},
	{
		id: "face-group-slope",
		title: "Wedge block heated on its sloped top through a picked face group (STEP)",
		speed: "fast",
		needs: ["openfoam", "gmsh"],
		cad: ["wedge-heater.step", "wedge-heater-reshaped.step"],
		// The slope cannot be selected by bodyFace (not an extreme flat side): it is found by its
		// normal, saved as a face group, and must take exactly q″ × its area. Then the group must
		// survive a byte-different copy of the file and be refused on a re-shaped block.
		faceGroups: [{ id: "slope", file: "cad/wedge-heater.step", criteria: { normal: [0.2425, 0, 0.9701], maxAngleDeg: 2 }, expectCount: 1 }],
		spec: () => ({
			schemaVersion: "0.1",
			title: "Wedge heater, sloped face group",
			scale: "device",
			runtime: { distribution: "esi", version: "v2512" },
			geometry: { kind: "cad", file: "cad/wedge-heater.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "block", cadName: "*", role: "solid", material: "cu" }] },
			materials: { cu: lib("copper") },
			heatSources: [],
			boundaries: [
				{ id: "heater", where: { kind: "faceGroup", id: "slope" }, condition: { kind: "heatFlux", wPerM2: 50_000 } },
				{ id: "base", where: { kind: "bodyFace", body: "block", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 25 } },
			],
			interfaces: [],
			physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
			mesh: { mesher: "auto", resolution: "coarse", maxCells: 200_000, boundaryLayers: false },
			outputs: { metrics: ["maxTemperature"], probes: [] },
			assumptions: [],
		}) as SimulationSpec,
		expect: [],
		mustPass: ["Energy balance"],
		afterRun: async ({ openfoam, runId, spec, projectDir }) => {
			const problems: string[] = [];
			const lines: string[] = [];
			const expected = 50_000 * 20 * Math.hypot(20, 5) * 1e-6;
			const heater = openfoam.heatFlows(runId, "block").heater;
			lines.push(`heat through the face group ${heater.toFixed(5)} W, q″ × A = ${expected.toFixed(5)} W (analytic area 20 × √(20² + 5²) mm²)`);
			if (!(Math.abs(heater - expected) <= 1e-4 * expected)) problems.push(`face group heat ${heater} W vs ${expected} W`);
			// A repaired file with the same faces: same geometry, different bytes.
			const { copyFileSync, appendFileSync } = await import("node:fs");
			copyFileSync(join(projectDir, "cad", "wedge-heater.step"), join(projectDir, "cad", "wedge-heater-copy.step"));
			appendFileSync(join(projectDir, "cad", "wedge-heater-copy.step"), "\n");
			for (const [file, shouldMesh] of [["cad/wedge-heater-copy.step", true], ["cad/wedge-heater-reshaped.step", false]] as const) {
				const variant = structuredClone(spec);
				(variant.geometry as { file: string }).file = file;
				variant.title = `${spec.title} on ${file}`;
				const outcome = await openfoam.generateCase(variant).then(({ caseDir }) => openfoam.mesh(caseDir)).then((m) => (m.checkMeshPassed ? "meshed" : `checkMesh failed: ${m.problems.join("; ")}`), (e: Error) => `refused: ${e.message}`);
				lines.push(`${file}: ${outcome.slice(0, 160)}`);
				if (shouldMesh ? outcome !== "meshed" : !/refused: Face group 'slope'.*(not found|picked)/.test(outcome)) problems.push(`${file}: expected ${shouldMesh ? "a mesh" : "a refusal naming the face group"}, got ${outcome.slice(0, 200)}`);
			}
			return { problems, lines };
		},
	},
	{
		id: "channel-plate",
		title: "Closed-channel cold plate from STEP alone: the U channel's coolant extracted from its ports",
		speed: "fast",
		needs: ["openfoam", "gmsh"],
		cad: ["channel-plate.step", "channel-plate-vent.step"],
		// 60 × 40 × 10 mm aluminium, Ø6 mm U channel, water 0.1 L/min (Re ≈ 350), 2 W/cm² on the
		// bottom. The coolant must carry all of it: rise = Q / (ṁ·cp) exactly. Then the extraction:
		// the openings are found, the coolant volume is the plate's box minus its material minus the
		// two port mouths, a leak (an unplugged drilling) and a misplaced port are refused.
		spec: () => channelPlateSpec("cad/channel-plate.step"),
		expect: [(() => {
			const water = fluidMaterialProperties({ kind: "fluid", name: "Water", preset: "water" } as never, 25);
			const mdot = (0.1 / 60_000) * water.rho;
			return { label: "coolant temperature rise", metric: "coolantTemperatureRise", value: 48 / (mdot * water.cp), tolerance: { rel: 0.01 }, source: "analytic" as const, note: "energy balance: 2 W/cm² × 60 × 40 mm = 48 W into 0.1 L/min of water" };
		})()],
		mustPass: ["Energy balance", "Temperatures physically possible"],
		afterRun: async ({ openfoam, spec, runId }) => {
			const problems: string[] = [];
			const lines: string[] = [];
			const g = spec.geometry as never;
			const found = await openfoam.channelPorts(g, "plate");
			lines.push(`openings found: ${found.map((p) => `(${p.centerMm.map((v) => Number(v.toFixed(3))).join(", ")}) Ø${Number(p.diameterMm.toFixed(3))}`).join(", ")}`);
			const want = [[0, 12, 5], [0, 28, 5]];
			if (found.length !== 2 || !want.every((w) => found.some((p) => Math.hypot(...p.centerMm.map((v, k) => v - w[k])) < 1e-6 && Math.abs(p.diameterMm - 6) < 1e-6))) problems.push(`openings ${JSON.stringify(found)}`);
			// The coolant volume: the plate's box minus its material, less the two mouths before the caps.
			const host = (await openfoam.inspectGeometry("cad/channel-plate.step")).bodies[0].volumeMm3;
			const expected = 60 * 40 * 10 - host - 2 * Math.PI * 9 * 1.5;
			const { readFileSync } = await import("node:fs");
			const caseDir = openfoam.caseDirOf(runId);
			const note = (JSON.parse(readFileSync(join(caseDir, ".thermal", "case.json"), "utf8")).plan.notes as string[]).find((n) => n.startsWith("Coolant extracted")) ?? "";
			const got = Number(note.match(/region\(s\), ([\d.e+]+) mm³/)?.[1]);
			lines.push(`coolant ${got} mm³, expected ${expected.toFixed(3)} mm³ (box − material − mouths)`);
			if (!(Math.abs(got - expected) <= 1e-4 * expected)) problems.push(`coolant volume ${got} vs ${expected}`);
			const refusals: Array<[string, SimulationSpec, RegExp]> = [
				["leak (unplugged drilling)", channelPlateSpec("cad/channel-plate-vent.step"), /No closed coolant region/],
				["port 8 mm off its opening", (() => { const s = channelPlateSpec("cad/channel-plate.step"); (s.fluidDomain as { ports: Array<{ centerMm: number[] }> }).ports[1].centerMm = [0, 20, 5]; s.title += " misplaced"; return s; })(), /No closed coolant region|does not close an opening/],
			];
			for (const [label, variant, pattern] of refusals) {
				const outcome = await openfoam.generateCase(variant).then(({ caseDir }) => openfoam.mesh(caseDir)).then((m) => (m.checkMeshPassed ? "meshed" : `mesh problems: ${m.problems.join("; ")}`), (e: Error) => `refused: ${e.message}`);
				lines.push(`${label}: ${outcome.slice(0, 150)}`);
				if (!pattern.test(outcome)) problems.push(`${label}: expected a refusal matching ${pattern}, got ${outcome.slice(0, 200)}`);
			}
			return { problems, lines };
		},
	},
	{
		id: "heated-plate",
		title: "Tutorial 2: heated aluminium plate in 1 m/s air (laminar flat plate)",
		speed: "fast",
		needs: ["openfoam"],
		spec: () => tutorial("02-heated-plate"),
		expect: [
			{ label: "heated face, average", metric: "heatedSurfaceTemperature", where: /^average/, value: 41.132, tolerance: { rel: 0.01 }, source: "recorded", note: RECORDED_OCT },
		],
		mustPass: ["Laminar flat-plate correlation", "Energy balance"],
	},
	{
		id: "slab-transient",
		title: "Copper slab heated from below for 0.2 s, insulated elsewhere (transient, exact)",
		speed: "fast",
		needs: ["openfoam"],
		// 2 mm copper, 1 MW/m² into the bottom, every other face insulated. Energy: the mean rises
		// exactly as q″t/(ρ cp L). The heated face follows the slab's series solution (flux at one
		// face, the other insulated): T = T0 + q″L/k [αt/L² + 1/3 − Σ (−1)ⁿ 2/(nπ)² e^(−(nπ)²αt/L²)].
		spec: () => ({
			schemaVersion: "0.1",
			title: "Copper slab, transient heating",
			scale: "device",
			runtime: { distribution: "esi", version: "v2512" },
			geometry: { kind: "layeredStack", footprintMm: { x: 10, y: 10 }, layers: [{ id: "slab", material: "cu", thicknessMm: 2 }] },
			materials: { cu: lib("copper") },
			heatSources: [],
			boundaries: [
				{ id: "heater", where: { kind: "faceGroup", id: "bottom" }, condition: { kind: "heatFlux", wPerM2: 1e6 } },
				{ id: "top", where: { kind: "faceGroup", id: "top" }, condition: { kind: "adiabatic" } },
				{ id: "sides", where: { kind: "faceGroup", id: "sides" }, condition: { kind: "adiabatic" } },
			],
			interfaces: [],
			physics: { time: { kind: "transient", endTimeS: 0.2, writeEveryS: 0.05 }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
			mesh: { mesher: "auto", resolution: "fine", maxCells: 200_000, boundaryLayers: false },
			outputs: { metrics: ["averageTemperature", "heatedSurfaceTemperature"], probes: [] },
			assumptions: [],
		}) as SimulationSpec,
		expect: (() => {
			const cu = lib("copper");
			const k = (cu.conductivity as { wPerMK: number }).wPerMK;
			const rc = cu.densityKgPerM3 * cu.specificHeatJPerKgK;
			const [q, L, t] = [1e6, 2e-3, 0.2];
			const a = k / rc;
			let series = (a * t) / L ** 2 + 1 / 3;
			// At the heated face cos(nπ) = (−1)ⁿ.
			for (let n = 1; n < 400; n++) series -= (-1) ** n * (2 / (n * Math.PI) ** 2) * Math.exp(-((n * Math.PI) ** 2) * a * t / L ** 2);
			return [
				{ label: "slab mean", metric: "averageTemperature", where: /^slab/, value: 25 + (q * t) / (rc * L), tolerance: { abs: 0.005 }, source: "analytic" as const, note: "stored heat: T0 + q″t/(ρ cp L)" },
				{ label: "heated face", metric: "heatedSurfaceTemperature", where: /^average/, value: 25 + ((q * L) / k) * series, tolerance: { abs: 0.03 }, source: "analytic" as const, note: "series solution, flux at one face, the other insulated" },
			];
		})(),
		mustPass: ["Converged", "Energy balance"],
	},
	{
		id: "tim-pulse",
		title: "Tutorial 1 with a 50 ms, 100 W pulse in the chip (transient)",
		speed: "fast",
		needs: ["openfoam"],
		// The pulse through a Function1 table; the energy over 0.3 s must balance (5.05 J in, the
		// ramp down included) and the chip's peak must come at the end of the pulse.
		spec: () => {
			const spec = tutorial("01-tim-stack");
			spec.title = "Tutorial 1, power pulse";
			spec.boundaries = spec.boundaries.map((b) => (b.id === "chipPower" ? { ...b, condition: { kind: "adiabatic" } } : b)) as SimulationSpec["boundaries"];
			spec.heatSources = [{ id: "chipPulse", body: "chip", powerW: 100, profile: [{ timeS: 0, factor: 1 }, { timeS: 0.05, factor: 1 }, { timeS: 0.051, factor: 0 }] }];
			spec.physics.time = { kind: "transient", endTimeS: 0.3, writeEveryS: 0.05 };
			spec.outputs.metrics = ["maxTemperature", "peakTemperature"];
			return spec;
		},
		expect: [{ label: "chip peak at the end of the pulse", metric: "peakTemperature", where: /^chip at 0\.05(0|1)/, value: 48.862, tolerance: { abs: 0.1 }, source: "recorded", note: "OpenFOAM v2512 on the arm64 development VM, 2026-11-23, steps capped at a fifth of the pulse's 1 ms edge; the time must be the pulse's end" }],
		mustPass: ["Converged", "Energy balance"],
	},
	{
		id: "tim-uncertainty",
		title: "Uncertainty of tutorial 1's heated face: TIM k ±10 %, chip–TIM contact ±50 %",
		speed: "fast",
		needs: ["openfoam"],
		// 1D: the heated face is 40 °C + q″(Σ t/k + R1 + R2). Central differences: the TIM's k gives
		// q″·t·(1/0.9k − 1/1.1k)/2, the contact q″·0.5·R1; combined as the root sum of squares.
		spec: () => tutorial("01-tim-stack"),
		expect: [],
		uncertainty: {
			inputs: [
				{ label: "TIM k W/(m·K)", path: "/materials/bnTim/conductivity/wPerMK", percent: 10, reason: "laser-flash scatter" },
				{ label: "chip–TIM contact m²K/W", path: "/interfaces/0/resistance/m2KPerW", percent: 50, reason: "assumed value" },
			],
			quantity: "avgSurfaceC",
			expected: { "TIM k W/(m·K)": (250_000 * 0.2e-3 * (1 / (0.9 * 4.2) - 1 / (1.1 * 4.2))) / 2, "chip–TIM contact m²K/W": 250_000 * 0.5 * 5e-6 },
			combined: Math.hypot((250_000 * 0.2e-3 * (1 / (0.9 * 4.2) - 1 / (1.1 * 4.2))) / 2, 250_000 * 0.5 * 5e-6),
			tolerance: 0.01,
		},
	},
	{
		id: "rve-epoxy-alumina",
		title: "Effective k of epoxy with 20 vol% alumina spheres (RVE, three directions)",
		speed: "slow",
		needs: ["openfoam", "gmsh"],
		// 24 spheres of 0.25 mm in a 1 mm cube (seed 7); epoxy 0.2, alumina 30 W/(m·K). Any
		// statistically isotropic arrangement lies within the Hashin–Shtrikman bounds 0.343–4.39.
		spec: () => tutorial("01-tim-stack"),
		expect: [],
		rve: {
			matrix: { kind: "solid", name: "Epoxy", densityKgPerM3: 1200, specificHeatJPerKgK: 1100, conductivity: { kind: "isotropic", wPerMK: 0.2 }, source: { kind: "measured", method: "benchmark value" } } as SolidMaterial,
			filler: { kind: "solid", name: "Alumina", densityKgPerM3: 3950, specificHeatJPerKgK: 880, conductivity: { kind: "isotropic", wPerMK: 30 }, source: { kind: "measured", method: "benchmark value" } } as SolidMaterial,
			volumeFraction: 0.2, diameterMm: 0.25, sizeInDiameters: 4, seed: 7,
		},
	},
	{
		id: "tim-calibration",
		title: "Calibrating tutorial 1's chip–TIM contact resistance against sensors (synthetic test data)",
		speed: "fast",
		needs: ["openfoam"],
		// "Measurements" from the exact 1D profile with the chip–TIM contact at 2e-5 m²K/W (the
		// setup assumes 5e-6): two sensors in the chip see it, one in the spreader does not. The
		// sensors respond linearly to the resistance, so the parabola's minimum is exact.
		spec: () => {
			const spec = tutorial("01-tim-stack");
			spec.title = "Tutorial 1, calibration";
			const T = (z: number) => timStackC(z) + 250_000 * (2e-5 - 5e-6) * (z < 0.5 ? 1 : 0);
			spec.outputs.probes = [
				{ name: "chipBottom", pointMm: [10, 10, 0.1], measuredC: round4(T(0.1)), uncertaintyK: 0.05 },
				{ name: "chipMid", pointMm: [10, 10, 0.25], measuredC: round4(T(0.25)), uncertaintyK: 0.05 },
				{ name: "spreader", pointMm: [10, 10, 2.0], measuredC: round4(T(2.0)), uncertaintyK: 0.05 },
			];
			return spec;
		},
		expect: [],
		calibration: { name: "chip–TIM contact resistance m²K/W", path: "/interfaces/0/resistance/m2KPerW", min: 1e-6, max: 1e-4, budgetRuns: 6, expected: 2e-5, tolerance: { rel: 0.03 }, note: "the resistance the synthetic data were made with" },
	},
	{
		id: "plate-mesh-study",
		title: "Mesh-independence study of tutorial 2 (heated plate in 1 m/s air, 2D)",
		speed: "slow",
		needs: ["openfoam"],
		// Three structured 2D meshes (refinement 1/1.5, 1, 1.5): the heated face converges
		// monotonically at first-to-second order, and the extrapolated temperature stays within
		// the flat-plate correlation's band of the recorded value.
		spec: () => tutorial("02-heated-plate"),
		expect: [],
		meshStudy: {
			expect: [
				{ quantity: "avgSurfaceC", convergence: "monotonic", orderRange: [0.8, 2.5], extrapolated: { value: 41.22, tolerance: 0.05, source: "recorded" }, note: `${RECORDED_OCT.replace("2026-10", "2026-11-22")}; the correlation's band is ±5 % of the rise` },
				{ quantity: "pressureDropPa", convergence: "monotonic", orderRange: [1, 3.5], note: "laminar channel flow" },
			],
		},
	},
	{
		id: "lid-warpage",
		title: "Tutorial 3: lidded die, h = 10 W/m²K, warpage and stress (CalculiX)",
		speed: "fast",
		needs: ["calculix"],
		spec: () => tutorial("03-lid-warpage"),
		expect: [
			{ label: "junction temperature", metric: "maxTemperature", value: 73.707, tolerance: { rel: 0.005 }, source: "recorded", note: `${RECORDED_OCT}; the hand estimate gives 73.7 °C` },
			{ label: "cover warpage, peak-to-valley", metric: "warpage", where: /peak-to-valley/, value: 0.6305, tolerance: { rel: 0.03 }, source: "recorded", note: RECORDED_OCT },
		],
		mustPass: ["TIM as 1D conduction"],
	},
	{
		id: "tim-study",
		title: "Study: tutorial 1 with three TIM conductivities, goals judged, study report",
		speed: "fast",
		needs: ["openfoam"],
		spec: () => tutorial("01-tim-stack"),
		expect: [],
		study: {
			goals: { objective: { quantity: "maxSurfaceC", sense: "minimize" }, limits: [{ quantity: "maxSurfaceC", max: 55 }] },
			variants: [2, 4.2, 10].map((k) => ({ label: `TIM k ${k}`, changes: [{ path: "/materials/bnTim/conductivity/wPerMK", value: k }] })),
			// The TIM's 1D share is q″·t/k = 250 kW/m² × 0.2 mm / k; the rest of the stack stays 56.538 − 11.905 °C.
			expect: [2, 4.2, 10].map((k) => ({ variant: `TIM k ${k}`, quantity: "maxSurfaceC" as const, value: 56.538 - (250000 * 0.2e-3) / 4.2 + (250000 * 0.2e-3) / k, tolerance: 0.01, source: "analytic" as const, note: "1D series resistance with the TIM's k varied" })),
		},
	},
	{
		id: "chip-on-spreader",
		title: "STEP: chip on a copper spreader, 3D spreading, contact resistance (box grid)",
		speed: "fast",
		needs: ["openfoam", "gmsh"],
		cad: ["chip-on-spreader.step"],
		spec: () => {
			const s = cadSpec("Bench chip on spreader", "cad/chip-on-spreader.step", [["SPREADER_CU", "spreader", "copper"], ["DIE", "chip", "silicon"]], {
				heatSources: [{ id: "chipPower", body: "chip", powerW: 50 }],
				boundaries: [{ id: "coldPlate", where: { kind: "bodyFace", body: "spreader", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 40 } }],
				interfaces: [{ between: ["chip", "spreader"], resistance: { kind: "contactResistance", m2KPerW: 2e-5 } }],
				mesh: { mesher: "rectilinear", resolution: "medium", maxCells: 300_000, boundaryLayers: false },
			});
			s.materials = { copper: lib("copper"), silicon: lib("silicon") };
			return s;
		},
		// The 1D bound: the heat cannot spread less than through the die's own footprint.
		expect: [
			{ label: "hottest point, below the no-spreading 1D value", metric: "maxTemperature", value: 40 + 50 * (2e-3 / (390 * 1e-4) + 0.5e-3 / (148 * 1e-4) + 2e-5 / 1e-4), tolerance: {}, bound: "upper", source: "analytic", note: "50 W through the 10 × 10 mm footprint only (spreader, contact, die): spreading can only lower it" },
		],
		mustPass: ["Energy balance"],
	},
	{
		id: "plate-defeatured",
		title: "STEP: detailed plate simplified (holes, fillets, chamfer, logo, label removed), exact 1D conduction",
		speed: "fast",
		needs: ["openfoam", "gmsh"],
		cad: ["detailed-plate.step"],
		spec: () => {
			const s = cadSpec("Bench defeatured plate", "cad/detailed-plate.step", [["PLATE_AL", "plate", "al"], ["LABEL", "label", "al"]], {
				boundaries: [
					{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 1e6 } },
					{ id: "sink", where: { kind: "bodyFace", body: "plate", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 20 } },
				],
			});
			s.materials = { al: lib("aluminium6063") };
			return s;
		},
		// find_features → simplify_geometry → adopt: without its details the plate is exactly 40 × 30 × 4 mm.
		prepare: async ({ openfoam }, spec) => {
			const limits = { holeRadiusMm: 2, filletRadiusMm: 1.5, chamferWidthMm: 1, detailSizeMm: 6, bodySizeMm: 5 };
			const list = await openfoam.findFeatures("cad/detailed-plate.step", limits);
			const count = (k: string) => list.features.filter((f) => f.kind === k).length;
			const problems: string[] = [];
			const found = { hole: count("hole"), fillet: count("fillet"), chamfer: count("chamfer"), detail: count("detail"), smallBody: count("smallBody") };
			if (JSON.stringify(found) !== JSON.stringify({ hole: 3, fillet: 4, chamfer: 1, detail: 1, smallBody: 1 })) problems.push(`features found ${JSON.stringify(found)}, expected 3 holes, 4 fillets, 1 chamfer, 1 detail, 1 small body`);
			const { candidate, lineage } = await openfoam.simplifyGeometry("cad/detailed-plate.step", limits, list.features.map((f) => f.id));
			const r = lineage.result as import("../../src/engine/cad/simplify.ts").DefeatureResult;
			const plate = r.bodies.find((b) => b.name === "PLATE_AL")!;
			if (r.skipped.length) problems.push(`skipped: ${JSON.stringify(r.skipped)}`);
			if (!near(plate.afterVolumeMm3 ?? 0, 4800, 1e-6) || plate.faces !== 6) problems.push(`plate after: ${plate.afterVolumeMm3} mm³, ${plate.faces} faces; expected the 4800 mm³ box with 6 faces`);
			const chain = openfoam.geometryLineage(candidate);
			if (chain.length !== 1 || chain[0].source.file !== "cad/detailed-plate.step") problems.push("lineage does not lead back to the source");
			const a = adopt(spec, lineage);
			problems.push(...a.problems);
			if (a.spec.geometry.kind !== "cad" || a.spec.geometry.bodies.some((b) => b.id === "label")) problems.push("the label's body entry was not dropped");
			return { spec: a.spec, problems, lines: [lineage.summary, ...a.notes] };
		},
		expect: [
			{ label: "heated face, 1D through the plain plate", metric: "maxTemperature", value: 20 + (1e6 * 4e-3) / 209, tolerance: { abs: 0.02 }, source: "analytic", note: "T = 20 °C + q·L/k, q = 1 MW/m², L = 4 mm, k = 209 W/(m·K): exact once holes, fillets, chamfer, logo and label are gone" },
		],
		mustPass: ["Energy balance"],
	},
	{
		id: "gap-tim-fill",
		title: "STEP: 0.1 mm modelled gap between die and spreader filled with a TIM body, 1D series stack",
		speed: "fast",
		needs: ["openfoam", "gmsh"],
		cad: ["gap-stack.step"],
		spec: () => {
			const s = cadSpec("Bench gap filled with TIM", "cad/gap-stack.step", [["DIE", "die", "silicon"], ["SPREADER_CU", "spreader", "copper"]], {
				boundaries: [
					{ id: "heater", where: { kind: "bodyFace", body: "die", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 1e5 } },
					{ id: "sink", where: { kind: "bodyFace", body: "spreader", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } },
				],
			});
			s.materials = { silicon: lib("silicon"), copper: lib("copper"), tim: { kind: "solid", name: "Gap pad 4 W/mK", densityKgPerM3: 3000, specificHeatJPerKgK: 1000, conductivity: { kind: "isotropic", wPerMK: 4 }, source: { kind: "measured", method: "bench value" } } as SolidMaterial };
			return s;
		},
		// find_gaps → close_gaps (fill) → adopt with the TIM's material.
		prepare: async ({ openfoam }, spec) => {
			const problems: string[] = [];
			const { gaps } = await openfoam.findGaps("cad/gap-stack.step", 0.2);
			if (gaps.length !== 1 || !near(gaps[0].gapMm, 0.1, 1e-9) || !near(gaps[0].areaMm2, 400, 1e-6)) problems.push(`gaps: ${JSON.stringify(gaps)}; expected one 0.1 mm gap over 400 mm²`);
			const { lineage } = await openfoam.closeGaps("cad/gap-stack.step", 0.2, [{ gapId: gaps[0].id, mode: "fill", name: "TIM" }]);
			const a = adopt(spec, lineage, { materials: { TIM: "tim" } });
			problems.push(...a.problems);
			const tim = (lineage.result as import("../../src/engine/cad/simplify.ts").CloseGapsResult).bodies.find((b) => b.name === "TIM");
			if (!tim || !near(tim.afterVolumeMm3, 40, 1e-6)) problems.push(`TIM body ${JSON.stringify(tim)}; expected 40 mm³`);
			return { spec: a.spec, problems, lines: [lineage.summary] };
		},
		expect: [
			{ label: "die bottom, 1D series stack", metric: "maxTemperature", value: 25 + 1e5 * (2e-3 / 390 + 0.1e-3 / 4 + 0.5e-3 / 148), tolerance: { abs: 0.01 }, source: "analytic", note: "q = 100 kW/m² through copper 2 mm (390), the filled gap 0.1 mm (4 W/(m·K)) and silicon 0.5 mm (148)" },
		],
		mustPass: ["Energy balance"],
	},
	{
		id: "scanned-rod-stl",
		title: "STL: scanned copper rod (29 280 triangles, ±4 µm noise) imported in mm, remeshed to 1 mm, axial conduction",
		speed: "fast",
		needs: ["openfoam", "gmsh"],
		cad: ["scanned-rod.stl"],
		spec: () => {
			const s = cadSpec("Bench scanned rod", "cad/none.step", [["ROD", "rod", "copper"]], {
				boundaries: [
					{ id: "heater", where: { kind: "bodyFace", body: "rod", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 1e6 } },
					{ id: "sink", where: { kind: "bodyFace", body: "rod", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 20 } },
				],
				mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 300_000, boundaryLayers: false },
			});
			s.materials = { copper: lib("copper") };
			return s;
		},
		// inspect_stl → (the user confirms mm) → import_stl with remeshing → adopt.
		prepare: async ({ openfoam }, spec) => {
			const problems: string[] = [];
			const st = await openfoam.inspectStl("cad/scanned-rod.stl");
			if (!st.closed || st.shells !== 1 || !near(st.asUnits.mm[2], 20, 1e-6)) problems.push(`STL inspection: ${JSON.stringify({ closed: st.closed, shells: st.shells, mm: st.asUnits.mm })}`);
			const { lineage } = await openfoam.importStl("cad/scanned-rod.stl", "mm", "ROD", 1);
			const r = lineage.result as import("../../src/engine/cad/simplify.ts").StlImportResult;
			if (!(Math.abs(r.volumeChangePercent) < 1) || !((r.maxDeviationMm ?? 1) < 0.06)) problems.push(`remeshing moved the surface ${r.maxDeviationMm} mm and changed the volume ${r.volumeChangePercent} %`);
			const a = adopt({ ...spec, geometry: { ...spec.geometry, file: "cad/scanned-rod.stl" } as SimulationSpec["geometry"] }, lineage);
			problems.push(...a.problems);
			return { spec: a.spec, problems, lines: [lineage.summary] };
		},
		expect: [
			{ label: "rod mean temperature, 1D along the rod", metric: "averageTemperature", value: 20 + (1e6 * 20e-3) / (2 * 390), tolerance: { abs: 0.01 * (1e6 * 20e-3) / 390 }, source: "analytic", note: "Mean 20 °C + q·L/(2k), q = 1 MW/m², L = 20 mm, k = 390 W/(m·K), within 1 % of the rise: remeshing to 1 mm chords narrows the rod (−0.41 % volume, recorded in the lineage), which raises the rise by about 0.6 % on coarse and medium meshes alike" },
			{ label: "heated end (hottest cell of the tetrahedral mesh)", metric: "maxTemperature", value: 20 + (1e6 * 20e-3) / 390, tolerance: { rel: 0.02 }, source: "analytic", note: "T = 20 °C + q·L/k; the hottest cell value scatters on coarse tetrahedra" },
		],
		mustPass: ["Energy balance"],
	},
	{
		id: "overlap-refused",
		title: "STEP: two overlapping blocks are refused before any mesh",
		speed: "fast",
		needs: ["gmsh"],
		cad: ["overlap.step"],
		spec: () => {
			const s = cadSpec("Bench overlap", "cad/overlap.step", [["BLOCK_A", "a", "copper"], ["BLOCK_B", "b", "copper"]], {
				boundaries: [{ id: "hot", where: { kind: "bodyFace", body: "a", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 50 } }],
			});
			s.materials = { copper: lib("copper") };
			return s;
		},
		expect: [],
		refuses: /overlap/i,
	},
	{
		id: "pinfin-coldplate",
		title: "STEP: synthetic pin-fin cold plate, cover plate, water 0.1 L/min, 2 W/cm² (extruded prisms)",
		speed: "slow",
		needs: ["openfoam", "gmsh"],
		cad: ["pinfin-coldplate.step"],
		spec: () => {
			const s = cadSpec("Bench pin-fin cold plate", "cad/pinfin-coldplate.step", [["*", "plate", "al6063"]], {
				fluidDomain: { kind: "coverPlate", material: "coolant", outline: { kind: "auto", marginMm: 3 }, ports: [{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 }, { id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 }] },
				boundaries: [
					{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 2e4 } },
					{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.1 } } },
					{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
				],
				physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
				mesh: { mesher: "auto", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.4, layers: 6 },
			});
			s.materials = { al6063: { kind: "solid", name: "Aluminium 6063-T5", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "aluminium6063" } }, coolant: { kind: "fluid", name: "Water", preset: "water" } };
			return s;
		},
		expect: [
			{ label: "coolant rise = Q/(ṁ·cp)", metric: "coolantTemperatureRise", value: (2e4 * (40 * 24 - 2 * Math.PI) * 1e-6) / ((0.1 / 60000) * 997 * 4181), tolerance: { rel: 0.01 }, source: "analytic", note: "energy balance: 19.07 W into 0.1 L/min of water" },
			{ label: "heated surface, maximum", metric: "heatedSurfaceTemperature", where: /^maximum/, value: 35.972, tolerance: { rel: 0.02 }, source: "recorded", note: RECORDED_OCT },
			{ label: "pressure drop between the ports", metric: "pressureDrop", value: 256.4, tolerance: { rel: 0.05 }, source: "recorded", note: RECORDED_OCT },
		],
		mustPass: ["Energy balance", "Hand estimate (1D network)"],
	},
	{
		id: "heatsink-air",
		title: "STEP assembly: heater under a finned heat sink in 2 m/s air, 5 W (box grid with air)",
		speed: "slow",
		needs: ["openfoam", "gmsh"],
		cad: ["heatsink-air.step"],
		spec: () => {
			const s = cadSpec("Bench heat sink in air", "cad/heatsink-air.step", [["HEATSINK_AL", "sink", "al6063"], ["HEATER", "heater", "alumina"]], {
				fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 10, xMax: 10, yMin: 20, yMax: 40, zMin: 0, zMax: 20 } },
				heatSources: [{ id: "heaterPower", body: "heater", powerW: 5 }],
				boundaries: [
					{ id: "inflow", where: { kind: "domainFace", face: "yMin" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "velocity", mPerS: 2 } } },
					{ id: "outflow", where: { kind: "domainFace", face: "yMax" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
					{ id: "board", where: { kind: "domainFace", face: "zMin" }, condition: { kind: "adiabatic" } },
					{ id: "left", where: { kind: "domainFace", face: "xMin" }, condition: { kind: "symmetry" } },
					{ id: "right", where: { kind: "domainFace", face: "xMax" }, condition: { kind: "symmetry" } },
					{ id: "top", where: { kind: "domainFace", face: "zMax" }, condition: { kind: "symmetry" } },
				],
				mesh: { mesher: "auto", resolution: "medium", maxCells: 150_000, boundaryLayers: false },
			});
			s.materials = { al6063: lib("aluminium6063"), alumina: lib("alumina"), air: { kind: "fluid", name: "Air", preset: "air" } };
			return s;
		},
		expect: [
			{ label: "air rise = Q/(ṁ·cp)", metric: "coolantTemperatureRise", value: 5 / (((101325 * 28.96) / (8314.462618 * 298.15)) * 2 * 0.06 * 0.04 * 1007), tolerance: { rel: 0.01 }, source: "analytic", note: "5 W into 2 m/s air through the 60 × 40 mm inflow face (ideal gas at 25 °C)" },
			{ label: "thermal resistance, hottest point to inflow", metric: "thermalResistance", value: 6.28, tolerance: { rel: 0.05 }, source: "recorded", note: RECORDED_OCT },
		],
		mustPass: ["Energy balance"],
	},
];
