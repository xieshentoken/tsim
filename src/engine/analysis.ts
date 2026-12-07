/**
 * Turns raw monitor output into the numbers researchers ask for, and checks
 * them against physics: energy balance, temperature bounds, mesh resolution and
 * textbook references where one applies.
 */
import { join } from "node:path";
import type { FluidMaterial, LayeredStack, LidStack, PlateInChannel, SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import type { MetricValue, VerificationCheck } from "./types.ts";
import { latest, latestHeatFlows, latestMinMax, readDat } from "./results.ts";
import { LID_MESH, PLATE_MESH, STACK_MESH, meshFactor, refinedCellSizeMm, type MeshPlan } from "./templates/blockmesh.ts";
import { K, P0, type Monitors } from "./templates/case.ts";
import { patchCondition } from "./templates/patches.ts";
import { fluidProps, prandtl, solidConductivity, type FluidProps } from "./templates/materials.ts";
import { conductionRise } from "../spec/tables.ts";
import { alongZ, bodyAxis, isAnisotropic, principalAxes, zConductivity } from "../spec/anisotropy.ts";
import { fluidRangeChecks } from "./fluid-range.ts";
import { HAND_CHECK_METRICS, handCheck, type QuickResult } from "./quick.ts";
import { probeMetrics, runSensors, sensorCheck } from "./probes.ts";
import { meshStudyFor, meshStudyText } from "./mesh-study.ts";
import { peakTemperatures, transientEnergyBalance } from "./transient.ts";
import { surfacePowerAsFlux, surfacePowerEvidence } from "./surface-power.ts";

export interface CaseMeta {
	/** Confirmed versioned numerical settings, included in the solver-input identity. */
	numericalProfile?: import("./steady-cht-profile.ts").SteadyChtNumericalProfile;
	/** CAD generation requires a matching cad-source.json; absent only on legacy Cases. */
	cadSourceIdentityVersion?: 1;
	spec: SimulationSpec;
	plan: Omit<MeshPlan, "blockMeshDict">;
	monitors: Monitors;
	maxIterations: number;
	/** Solver processes (1 or absent: serial). */
	cores?: number;
	/** The fluids were solved with k-ω SST. */
	turbulent?: boolean;
	/** Hand estimate made when the case was written; the run is compared with it. */
	quick?: QuickResult;
}

const R_UNIVERSAL = 8314.462618;
const C = (k: number) => k - 273.15;
const round = (x: number, digits = 4) => Number(x.toPrecision(digits));

const conditionAt = patchCondition;

/** Fluid properties at the inlet state, with ideal-gas density at the reference pressure. */
function fluidAtInlet(spec: SimulationSpec, fluid: FluidMaterial): FluidProps & { T: number } {
	const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")?.condition;
	const T = inlet?.kind === "inlet" ? K(inlet.temperatureC) : K(spec.physics.initialTemperatureC);
	const p = fluidProps(fluid, C(T));
	return { ...p, rho: p.idealGas ? (P0 * p.molWeight) / (R_UNIVERSAL * T) : p.rho, T };
}

// ---------------------------------------------------------------- raw readings

class Readings {
	readonly caseDir: string;
	readonly meta: CaseMeta;

	constructor(caseDir: string, meta: CaseMeta) {
		this.caseDir = caseDir;
		this.meta = meta;
	}

	patchT(region: string, patch: string): number | undefined {
		return latest(readDat(this.caseDir, region, `T_${region}_${patch}`));
	}

	patchArea(region: string, patch: string): number | undefined {
		const area = readDat(this.caseDir, region, `T_${region}_${patch}`)?.header["Area"];
		return area === undefined ? undefined : Number(area);
	}

	patchP(region: string, patch: string): number | undefined {
		return latest(readDat(this.caseDir, region, `p_${region}_${patch}`));
	}

	heatFlows(region: string): Record<string, number> {
		return latestHeatFlows(readDat(this.caseDir, region, `heatFlux_${region}`));
	}

	minMax(region: string) {
		return latestMinMax(readDat(this.caseDir, region, `minMax_${region}`));
	}

	/** Hottest and coldest face on a heated patch, K. */
	patchExtremes(region: string, patch: string): { max: number; min: number } | undefined {
		const max = latest(readDat(this.caseDir, region, `Tsurf_${region}_${patch}_max`));
		const min = latest(readDat(this.caseDir, region, `Tsurf_${region}_${patch}_min`));
		return max === undefined || min === undefined ? undefined : { max, min };
	}

	/** Wall distance of the first cells in wall units, per fluid wall patch: min, max, average. */
	yPlus(region: string): Record<string, { min: number; max: number; avg: number }> {
		const t = readDat(this.caseDir, region, `yPlus_${region}`);
		const out: Record<string, { min: number; max: number; avg: number }> = {};
		if (!t) return out;
		const last = t.rows.at(-1)?.[0];
		for (const row of t.rows) if (row[0] === last) out[String(row[1])] = { min: Number(row[2]), max: Number(row[3]), avg: Number(row[4]) };
		return out;
	}

	volumeAverageT(region: string): number | undefined {
		return latest(readDat(this.caseDir, region, `Tavg_${region}`));
	}

	/** Mass flow (kg/s, positive = out of the domain) and mixed-mean temperature through a patch. */
	bulk(region: string, patch: string): { mdot: number; T: number; K: number; hFlux?: number } | undefined {
		const mdot = latest(readDat(this.caseDir, region, `bulk_${region}_${patch}_mdot`));
		const T = latest(readDat(this.caseDir, region, `bulk_${region}_${patch}_T`));
		// Mass-weighted kinetic energy ½|U|², J/kg; absent (or unreadable) in cases from before it was recorded.
		const u2 = latest(readDat(this.caseDir, region, `bulk_${region}_${patch}_K`));
		const K = u2 !== undefined && Number.isFinite(u2) ? 0.5 * u2 : 0;
		const hFlux = latest(readDat(this.caseDir, region, `bulk_${region}_${patch}_hFlux`));
		return mdot === undefined || T === undefined ? undefined : { mdot, T, K, hFlux };
	}
}

// ---------------------------------------------------------------- energy balance

interface EnergyBalance {
	inW: number;
	outW: number;
	imbalancePercent: number;
}

function energyBalance(r: Readings): EnergyBalance {
	const { spec, plan } = r.meta;
	let inW = spec.heatSources.reduce((s, h) => s + h.powerW, 0);
	let outW = 0;
	for (const region of plan.regions) {
		const flows = r.heatFlows(region.name);
		for (const patch of region.patches) {
			const q = flows[patch];
			if (q === undefined) continue;
			if (q > 0) inW += q;
			else outW -= q;
		}
		if (region.kind === "fluid") {
			// Integrate the actual solver enthalpy flux, including nonuniform Cp(T) across a patch.
			const material = spec.materials[region.material] as FluidMaterial;
			const cp = fluidProps(material).cp;
			let net = 0;
			for (const patch of region.patches) {
				const b = r.bulk(region.name, patch);
				if (!b && material.temperatureDependent && r.meta.monitors.bulk.some(m => m.region === region.name && m.patch === patch)) return { inW, outW: NaN, imbalancePercent: Infinity };
				if (b) net += (b.hFlux ?? (material.temperatureDependent ? NaN : b.mdot * cp * b.T)) + b.mdot * b.K;
			}
			if (!Number.isFinite(net)) return { inW, outW: NaN, imbalancePercent: Infinity };
			if (net > 0) outW += net;
			else inW -= net;
		}
	}
	const scale = Math.max(Math.abs(inW), Math.abs(outW), 1e-12);
	return { inW, outW, imbalancePercent: (100 * Math.abs(inW - outW)) / scale };
}

/** Heat that actually passes through the model, W (the enthalpy terms above cancel otherwise). */
function heatThroughput(r: Readings): number {
	const { spec, plan } = r.meta;
	let q = spec.heatSources.reduce((s, h) => s + h.powerW, 0);
	for (const region of plan.regions) {
		const flows = r.heatFlows(region.name);
		for (const patch of region.patches) if ((flows[patch] ?? 0) > 0) q += flows[patch];
	}
	return q;
}

// ---------------------------------------------------------------- textbook references

interface Reference {
	name: string;
	quantity: string;
	simulated: number;
	expectedLow: number;
	expectedHigh: number;
	unit: string;
	tolerancePercent: number;
	source: string;
}

/** 1D series resistance through a layered stack heated on one face and cooled on the opposite one. */
function stackReference(r: Readings, g: LayeredStack): Reference | string {
	const spec = r.meta.spec;
	if (spec.interfaces.some(i => i.resistance.kind === "faceContactResistance")) return "face contact resistance is not a one-dimensional scalar interface";
	if (spec.heatSources.length > 0) return "heat sources inside layers make the profile non-linear";
	const side = conditionAt(spec, "sides");
	if (side && side.kind !== "adiabatic" && side.kind !== "symmetry") return "the sides exchange heat, so the problem is not one-dimensional";
	const bottom = conditionAt(spec, "bottom");
	const top = conditionAt(spec, "top");
	const pair = bottom?.kind === "heatFlux" ? { heated: "bottom", hot: bottom, cold: top } : top?.kind === "heatFlux" ? { heated: "top", hot: top, cold: bottom } : undefined;
	if (!pair || pair.hot.kind !== "heatFlux") return "one face must have a heat flux";
	if (pair.cold?.kind !== "fixedTemperature" && pair.cold?.kind !== "convective") return "the opposite face must be held at a temperature or cooled convectively";

	// Walk from the cold face to the heated one: contact resistances add q·R, each layer the rise where
	// ∫k dT = q·t (Σ q·t/k for constant k; exact for k(T) tables too).
	const q = pair.hot.wPerM2;
	let resistance = 0;
	for (const itf of spec.interfaces) {
		if (itf.resistance.kind === "contactResistance") resistance += itf.resistance.m2KPerW;
		if (itf.resistance.kind === "thinLayer") resistance += (itf.resistance.thicknessUm * 1e-6) / itf.resistance.conductivityWPerMK;
	}
	let Tcold: number;
	if (pair.cold.kind === "convective") {
		resistance += 1 / pair.cold.hWPerM2K;
		Tcold = K(pair.cold.ambientTemperatureC);
	} else {
		Tcold = K(pair.cold.temperatureC);
	}
	let T = C(Tcold) + q * resistance;
	const variable = g.layers.some((l) => (spec.materials[l.material] as SolidMaterial).conductivity.kind === "isotropicTable");
	// Anisotropic layers conduct with k_zz, exactly when z is a principal axis; a tilted axis turns
	// part of the heat sideways against the insulated sides, and no 1D value is exact.
	const tilted = g.layers.filter((l) => !zConductivity((spec.materials[l.material] as SolidMaterial).conductivity).zPrincipal).map((l) => l.id);
	if (tilted.length) return `the conductivity axis of ${tilted.join(", ")} is tilted to the stack, so heat also flows sideways and no 1D value is exact`;
	const anisotropic = g.layers.filter((l) => isAnisotropic((spec.materials[l.material] as SolidMaterial).conductivity)).map((l) => l.id);
	for (const layer of pair.heated === "bottom" ? [...g.layers].reverse() : g.layers) {
		const m = spec.materials[layer.material] as SolidMaterial;
		T += conductionRise(alongZ(m.conductivity), layer.thicknessMm * 1e-3, q, T);
	}
	for (const layer of g.layers) {
		const c = (spec.materials[layer.material] as SolidMaterial).conductivity;
		resistance += (layer.thicknessMm * 1e-3) / (isAnisotropic(c) ? zConductivity(c).kz : solidConductivity(spec.materials[layer.material] as SolidMaterial));
	}
	const heatedLayer = pair.heated === "bottom" ? g.layers[0].id : g.layers.at(-1)!.id;
	const Thot = r.patchT(heatedLayer, pair.heated);
	if (Thot === undefined) return "the heated-face temperature was not recorded";
	const expected = T - C(Tcold);
	return {
		name: "1D thermal resistance",
		quantity: "temperature rise across the stack",
		simulated: Thot - Tcold,
		expectedLow: expected,
		expectedHigh: expected,
		unit: "K",
		tolerancePercent: 1,
		source: variable
			? `layer by layer from the cold face, each rising until ∫k(T) dT = q″·t (k from its table), q″ = ${round(q)} W/m²`
			: `q″ × (Σ t/k + Σ contact resistances${pair.cold.kind === "convective" ? " + 1/h" : ""}) = ${round(q)} W/m² × ${round(resistance)} m²·K/W${anisotropic.length ? ` (k through the thickness for ${anisotropic.join(", ")})` : ""}`,
	};
}

interface PlateNumbers {
	Re: number;
	Pr: number;
	h: number;
	Nu: number;
	kFluid: number;
}

function plateNumbers(r: Readings, g: PlateInChannel): PlateNumbers | string {
	const spec = r.meta.spec;
	const inlet = conditionAt(spec, "inlet");
	if (inlet?.kind !== "inlet" || inlet.flow.kind !== "velocity") return "the inlet must set a velocity";
	const fluid = fluidAtInlet(spec, spec.materials[g.fluid.material] as FluidMaterial);
	const L = g.plate.lengthMm * 1e-3;
	const interfaceName = `${g.fluid.id}_to_${g.plate.id}`;
	const Ts = r.patchT(g.fluid.id, interfaceName);
	const area = r.patchArea(g.fluid.id, interfaceName);
	const Q = r.heatFlows(g.fluid.id)[interfaceName];
	if (Ts === undefined || area === undefined || Q === undefined) return "the plate surface was not recorded";
	const h = Q / area / (Ts - fluid.T);
	const Re = (fluid.rho * inlet.flow.mPerS * L) / fluid.mu;
	return { Re, Pr: prandtl(fluid), h, Nu: (h * L) / fluid.k, kFluid: fluid.k };
}

/** Laminar flat plate: Nu = C·Re^½·Pr^⅓, C = 0.664 (isothermal) to 0.680 (uniform flux, mean ΔT). */
function plateReference(r: Readings, g: PlateInChannel): Reference | string {
	const spec = r.meta.spec;
	if (spec.physics.gravity.kind !== "off") return "gravity adds natural convection, which the correlation does not include";
	if (conditionAt(spec, "channelTop")?.kind !== "symmetry") return "the channel top must be a free-stream (symmetry) boundary";
	if (g.upstreamMm > 0 && conditionAt(spec, "floorUpstream")?.kind !== "symmetry") return "the floor before the plate must be free-slip so the boundary layer starts at the plate";
	const bottom = conditionAt(spec, "plateBottom");
	if (bottom?.kind !== "heatFlux" || bottom.wPerM2 <= 0) return "the plate must be heated with a heat flux on its bottom face";
	const n = plateNumbers(r, g);
	if (typeof n === "string") return n;
	if (n.Re > 5e5 || r.meta.turbulent) {
		if (!r.meta.turbulent) return `Re = ${round(n.Re)} is above the laminar limit and the run was laminar`;
		if (n.Re < 3e5 || n.Re > 1e7) return `Re = ${round(n.Re)} is outside the turbulent flat-plate correlation (3×10⁵–10⁷)`;
		// Between laminar-then-turbulent (transition at Re 5×10⁵) and turbulent from the leading edge:
		// SST has no transition model, so where it turns turbulent depends on the incoming turbulence.
		const full = 0.037 * n.Re ** 0.8 * Math.cbrt(n.Pr);
		const mixed = (0.037 * n.Re ** 0.8 - 871) * Math.cbrt(n.Pr);
		return {
			name: "Turbulent flat-plate correlation",
			quantity: "average Nusselt number",
			simulated: n.Nu,
			expectedLow: Math.max(mixed, 0.664 * Math.sqrt(n.Re) * Math.cbrt(n.Pr)),
			expectedHigh: full,
			unit: "",
			tolerancePercent: 10,
			source: `Nu = (0.037·Re^0.8 − 871)·Pr^⅓ (transition at 5×10⁵) to 0.037·Re^0.8·Pr^⅓ (turbulent from the leading edge), Re = ${round(n.Re)}, Pr = ${round(n.Pr, 3)}`,
		};
	}
	const delta = (5 * g.plate.lengthMm) / Math.sqrt(n.Re);
	if (delta > g.channelHeightMm / 3) return `the boundary layer (${round(delta, 2)} mm) is too thick for a ${g.channelHeightMm} mm channel`;
	const base = Math.sqrt(n.Re) * Math.cbrt(n.Pr);
	return {
		name: "Laminar flat-plate correlation",
		quantity: "average Nusselt number",
		simulated: n.Nu,
		expectedLow: 0.664 * base,
		expectedHigh: 0.68 * base,
		unit: "",
		tolerancePercent: 5,
		source: `Nu = 0.664–0.680 · Re^½ · Pr^⅓ with Re = ${round(n.Re)}, Pr = ${round(n.Pr, 3)}`,
	};
}

function referenceFor(r: Readings): Reference | string {
	if (r.meta.spec.boundaries.some(b => b.condition.kind === "surfacePower")) {
		const resolved = surfacePowerAsFlux(r.meta.spec, patch => {
			const regions = r.meta.plan.regions.filter(region => region.patches.includes(patch));
			return regions.length === 1 ? r.patchArea(regions[0].name, patch) : undefined;
		});
		if (!resolved) return "the selected surface-power area was not recorded";
		r = new Readings(r.caseDir, { ...r.meta, spec: resolved });
	}
	const g = r.meta.spec.geometry;
	if (g.kind === "layeredStack") return stackReference(r, g);
	if (g.kind === "plateInChannel") {
		const fluid = r.meta.spec.materials[g.fluid.material] as FluidMaterial;
		return fluid.temperatureDependent ? "the flat-plate reference assumes constant fluid properties; use energy balance and a variable-property benchmark" : plateReference(r, g);
	}
	if (g.kind === "lidStack") return lidReference(r, g);
	return "none is built in for CAD geometry";
}

/**
 * A lid stack's TIM from the interface faces: mean temperature on the die side and on the cover
 * side (area-weighted over the cover and insert patches), the heat entering from the die, and
 * the die-side area (m²).
 */
function timNumbers(r: Readings, g: LidStack): { deltaT: number; Q: number; area: number } | string {
	const tim = g.tim.id;
	const bottom = `${tim}_to_${g.die.id}`;
	const tops = [g.lid.id, ...(g.lid.insert ? [g.lid.insert.id] : [])].map((p) => `${tim}_to_${p}`).filter((p) => r.patchArea(tim, p) !== undefined);
	const Tb = r.patchT(tim, bottom);
	const area = r.patchArea(tim, bottom);
	const Q = r.heatFlows(tim)[bottom];
	let sum = 0;
	let top = 0;
	for (const p of tops) {
		const a = r.patchArea(tim, p)!;
		const T = r.patchT(tim, p);
		if (T === undefined) return "the cover-side temperature of the TIM was not recorded";
		sum += a * T;
		top += a;
	}
	if (Tb === undefined || !area || !Q || Q <= 0 || top === 0) return "the TIM's temperatures or heat flow were not recorded";
	return { deltaT: Tb - sum / top, Q, area };
}

/** The TIM of a lid stack as 1D conduction: (T below − T above) / heat through it × area = BLT/k. */
function lidReference(r: Readings, g: LidStack): Reference | string {
	const c = (r.meta.spec.materials[g.tim.material] as SolidMaterial).conductivity;
	if (c.kind === "isotropicTable") return "the TIM's conductivity depends on temperature";
	const kz = zConductivity(c);
	if (!kz.zPrincipal) return "the TIM's conductivity axis is tilted to the gap";
	const k = { wPerMK: kz.kz };
	const t = timNumbers(r, g);
	if (typeof t === "string") return t;
	const exp = (g.tim.gapMm / k.wPerMK) * 1000;
	return {
		name: "TIM as 1D conduction",
		quantity: "TIM resistance per area",
		simulated: (t.deltaT / t.Q) * t.area * 1e6,
		expectedLow: exp,
		expectedHigh: exp,
		unit: "K·mm²/W",
		tolerancePercent: 10,
		source: `BLT/k = ${g.tim.gapMm * 1000} µm / ${k.wPerMK} W/mK, with the ${round(t.Q, 3)} W that cross the TIM; a thin layer conducts almost one-dimensionally`,
	};
}

// ---------------------------------------------------------------- verification

export interface RunFacts {
	converged: boolean;
	/** Temperatures settled but the flow residuals stalled. */
	flowStalled?: boolean;
	/** How much the monitored temperatures still moved over the last 500 iterations, K. */
	settledWithinK?: number;
	/** Largest velocity/pressure residual; undefined or 0 without a fluid. */
	flowResidual?: number;
	iterations: number;
	maxResidual: number;
	meshOk: boolean;
	meshProblems: string[];
}

export function verify(caseDir: string, meta: CaseMeta, run: RunFacts): VerificationCheck[] {
	if (meta.spec.physics.time.kind === "transient") return verifyTransient(caseDir, meta, run);
	const r = new Readings(caseDir, meta);
	const checks: VerificationCheck[] = [];
	const check = (name: string, status: VerificationCheck["status"], detail: string) => checks.push({ name, status, detail });

	const forced = meta.spec.boundaries.some((b) => b.condition.kind === "inlet");
	if (run.converged && run.flowStalled) {
		check(
			"Converged",
			"warning",
			`Monitored temperatures changed by ${round(run.settledWithinK ?? 1e-3, 2)} K over the last 500 iterations, but flow residuals stalled at ${(run.flowResidual ?? run.maxResidual).toExponential(1)} after ${run.iterations} iterations. This measures iteration drift, not temperature accuracy. Unsteady flow is one possible cause${forced ? " (for example a port jet)" : " (for example a buoyant plume)"}; check the flow history, mesh and boundary conditions. Temperature and pressure predictions still need independent validation.`,
		);
	} else if (run.converged && run.settledWithinK !== undefined) {
		check(
			"Converged",
			"pass",
			`Results settled after ${run.iterations} iterations: the monitored temperatures oscillate by at most ${round(run.settledWithinK, 2)} K (within 0.2 % of their spread) over the last 500 and 1000 iterations without drifting; residuals ${run.maxResidual.toExponential(1)}. This measures iteration noise, not temperature accuracy.`,
		);
	} else check(
		"Converged",
		run.converged ? "pass" : "fail",
		run.converged
			? `Results stopped changing after ${run.iterations} iterations (${
					run.flowResidual && run.maxResidual > run.flowResidual
						? `flow residuals ${run.flowResidual.toExponential(1)}; energy residuals level off near ${run.maxResidual.toExponential(1)} once temperatures are fixed, which is normal`
						: `largest residual ${run.maxResidual.toExponential(1)}`
				}).`
			: `Stopped after ${run.iterations} iterations without settling (largest residual ${run.maxResidual.toExponential(1)}). Numbers may still be changing.` +
				(meta.plan.regions.some((r) => r.kind === "fluid")
						? " For fluid cases, inspect mesh quality, boundary conditions and flow histories; physical unsteadiness is one possible cause. Do not change ports or flow solely to obtain convergence without reviewing the changed physical problem."
					: ""),
	);

	check("Mesh quality", run.meshOk ? "pass" : "fail", run.meshOk ? "checkMesh found no problems." : `checkMesh problems: ${run.meshProblems.join("; ")}`);

	const e = energyBalance(r);
	// Every face held at one temperature and nothing heating: no heat flows, by design (e.g. warpage at a uniform temperature).
	const fixed = meta.spec.boundaries.map((b) => b.condition);
	const uniform = meta.spec.heatSources.length === 0 && fixed.length > 0 && fixed.every((c) => c.kind === "fixedTemperature" && c.temperatureC === (fixed[0] as { temperatureC: number }).temperatureC);
	if (uniform && Math.max(Math.abs(e.inW), Math.abs(e.outW)) < 1e-6) check("Energy balance", "notApplicable", "Every face is held at the same temperature and nothing heats the parts: no heat flows.");
	else if (e.inW === 0 && e.outW === 0) check("Energy balance", "fail", "No heat flows were recorded; the run produced no results.");
	else {
		check(
			"Energy balance",
			e.imbalancePercent < 1 ? "pass" : "fail",
			Number.isFinite(e.imbalancePercent) ? `Heat in ${round(e.inW)} W, heat out ${round(e.outW)} W (difference ${round(e.imbalancePercent, 2)} %; limit 1 %).` : "Missing or invalid enthalpy-flux monitors for temperature-dependent fluid; energy balance cannot be verified.",
		);
	}

	checks.push(...fluidRangeChecks(caseDir, meta));
	for (const load of surfacePowerEvidence(meta.spec, meta.plan)) {
		const actualW = r.heatFlows(load.region)[load.patch];
		const measuredArea = r.patchArea(load.region, load.patch);
		const validArea = measuredArea !== undefined && Number.isFinite(measuredArea) && measuredArea > 0;
		const relativeError = actualW === undefined ? Infinity : Math.abs(actualW - load.powerW) / load.powerW;
		check(`Applied surface power (${load.boundaryId})`, validArea && relativeError < 0.01 ? "pass" : "fail",
			`Requested ${round(load.powerW)} W on ${load.region}/${load.patch}. ` +
			(!validArea ? "A finite positive resolved mesh area was not recorded. " : `Resolved area ${round(measuredArea)} m²; prescribed mean flux ${round(load.powerW / measuredArea)} W/m². `) +
			(actualW === undefined ? "Applied heat flow was not recorded." : `Recorded heat entering ${round(actualW)} W; difference ${round(relativeError * 100, 3)} % (limit 1 %).`));
	}
	checks.push(temperatureBounds(r, e.imbalancePercent < 1));
	checks.push(meshStudyCheck(caseDir, meta.spec) ?? meshResolution(r));
	const rad = radiationCheck(r);
	if (rad) checks.push(rad);

	const ref = referenceFor(r);
	if (typeof ref === "string") {
		check("Textbook reference", "notApplicable", `No textbook reference applies: ${ref}.`);
	} else {
		const low = ref.expectedLow * (1 - ref.tolerancePercent / 100);
		const high = ref.expectedHigh * (1 + ref.tolerancePercent / 100);
		const ok = ref.simulated >= low && ref.simulated <= high;
		const expected = ref.expectedLow === ref.expectedHigh ? `${round(ref.expectedLow)}` : `${round(ref.expectedLow)}–${round(ref.expectedHigh)}`;
		const deviation = ref.simulated < ref.expectedLow ? (ref.simulated / ref.expectedLow - 1) * 100 : ref.simulated > ref.expectedHigh ? (ref.simulated / ref.expectedHigh - 1) * 100 : 0;
		check(
			ref.name,
			ok ? "pass" : "fail",
			`${ref.quantity}: simulated ${round(ref.simulated)} ${ref.unit}, expected ${expected} ${ref.unit}` +
				` (${deviation === 0 ? "within range" : `${deviation > 0 ? "+" : ""}${round(deviation, 2)} %`}; allowed ±${ref.tolerancePercent} %). ${ref.source}.`,
		);
	}
	const hand = handCheck(meta.quick, metrics(caseDir, meta, HAND_CHECK_METRICS));
	if (hand) checks.push(hand);
	const sensors = sensorCheck(runSensors(caseDir, meta.spec.outputs.probes ?? [], meta.plan.regions));
	if (sensors) checks.push(sensors);
	const walls = anisotropicWallCheck(meta.spec, meta.plan.regions);
	if (walls) checks.push(walls);
	return checks;
}

/**
 * Anisotropic solids in OpenFOAM: a zero-gradient (insulated) wall sets ∂T/∂n = 0, but the flux
 * n·K·∇T also has the term n·K·t ∂T/∂t, which crosses the wall when the wall's normal is not a
 * principal direction (verified 2026-11-22: a TIM tilted 30° in tutorial 1 solved as a laterally
 * infinite slab, 0.65 K below CalculiX, whose insulated faces carry no heat). PASS when every
 * principal axis lies along a model axis on a box-shaped geometry; a NOTE otherwise.
 */
export function anisotropicWallCheck(spec: SimulationSpec, regions: Array<{ name: string; kind: "solid" | "fluid"; material: string }>): VerificationCheck | undefined {
	const rows = regions
		.filter((r) => r.kind === "solid")
		.map((r) => {
			const c = (spec.materials[r.material] as SolidMaterial).conductivity;
			if (!isAnisotropic(c)) return undefined;
			const p = principalAxes(c, bodyAxis(spec, r.name))!;
			const axisAligned = [p.e1, p.e3].every((e) => e.some((x) => Math.abs(Math.abs(x) - 1) < 1e-9));
			return { region: r.name, axisAligned, k: p.k, e3: p.e3 };
		})
		.filter((x): x is NonNullable<typeof x> => !!x);
	if (!rows.length) return undefined;
	const box = spec.geometry.kind !== "cad";
	const tilted = rows.filter((r) => !r.axisAligned).map((r) => r.region);
	const name = "Anisotropic conduction at walls";
	const list = rows.map((r) => `${r.region} (k ${r.k.map((x) => Number(x.toPrecision(4))).join(" / ")} W/mK, axis ${r.e3.map((x) => Number(x.toFixed(3))).join(", ")})`).join("; ");
	if (box && !tilted.length) return { name, status: "pass", detail: `${list}: every principal axis lies along a model axis and every face is normal to one, so insulated faces carry no heat and the conductivity tensor acts exactly.` };
	const why = "OpenFOAM's insulated walls set the normal temperature gradient to zero, but on a face oblique to a principal axis the off-diagonal conductivity still carries heat through it (n·K·t ∂T/∂t), so such a face is not perfectly insulated";
	return {
		name,
		status: "warning",
		detail: box
			? `${list}. The axis of ${tilted.join(", ")} is tilted to the model's faces. ${why}: the result is closer to a laterally unbounded part than to one with insulated sides. For a TIM or sheet this is usually small; to bound it, run the same parts in CalculiX (warpage setup) or align the axis.`
			: `${list}. ${why}. Faces of ${rows.map((r) => r.region).join(", ")} that are neither parallel nor perpendicular to the through-plane axis (chamfers, curved walls, ${tilted.length ? "and every face of a body with a tilted axis" : "fillets"}) are affected; faces along the axis or across it are not.`,
	};
}

const SIGMA = 5.670374419e-8;

/**
 * Radiation leaving the parts against εσA(T⁴ − T_w⁴) per surface: exact for a convex part inside
 * black walls at T_w; the parts' surfaces that see each other (a cover's underside facing the die's
 * sides) exchange some heat among themselves, so the simulated total sits a little lower.
 */
function radiationCheck(r: Readings): VerificationCheck | undefined {
	const { spec, plan, monitors } = r.meta;
	const qs = monitors.radiation ?? [];
	if (qs.length === 0) return undefined;
	const name = "Radiation against a small part in black surroundings";
	const gas = qs[0].region;
	const walls = plan.regions.find((x) => x.name === gas)!.patches.map((p) => patchCondition(spec, p));
	const temps = new Set(walls.map((c) => (c?.kind === "fixedTemperature" ? c.temperatureC : c?.kind === "opening" ? c.ambientTemperatureC : NaN)));
	const P = spec.heatSources.reduce((a, h) => a + h.powerW, 0);
	let sim = 0;
	let exp = 0;
	for (const q of qs) {
		const Q = latest(readDat(r.caseDir, q.region, q.name));
		const T = r.patchT(q.region, q.patch);
		const A = r.patchArea(q.region, q.patch);
		const material = plan.regions.find((x) => x.name === q.solid)?.material;
		const eps = (spec.materials[material ?? ""] as SolidMaterial | undefined)?.emissivity;
		if (Q === undefined || T === undefined || A === undefined || eps === undefined) return { name, status: "notApplicable", detail: "The radiative heat flows were not recorded." };
		// qr is the net radiation onto the wall: negative where the part loses heat.
		sim -= Q;
		const Tw = [...temps][0];
		exp += eps * SIGMA * A * (T ** 4 - K(Tw) ** 4);
	}
	const share = P > 0 ? ` ${round(sim, 3)} W of the ${round(P)} W (${round((100 * sim) / P, 3)} %) leave by radiation.` : "";
	if (temps.size !== 1 || temps.has(NaN)) return { name, status: "notApplicable", detail: `The walls are not all at one temperature, so no simple reference applies.${share}` };
	const dev = (sim / exp - 1) * 100;
	return {
		name,
		status: Math.abs(dev) <= 10 ? "pass" : "warning",
		detail: `Net radiation from the parts: simulated ${round(sim)} W, εσA(T⁴ − T_w⁴) over each surface ${round(exp)} W (${dev >= 0 ? "+" : ""}${round(dev, 2)} %; allowed ±10 %: surfaces that see each other and the 64 discrete directions account for some of it).${share}`,
	};
}

/**
 * With only heating, no temperature may fall below the coldest prescribed temperature.
 * The warning threshold retains the existing numerical tolerance, but the extrema alone
 * establish neither the affected volume nor the error in any reported average or heat flow.
 */
function temperatureBounds(r: Readings, balanced: boolean): VerificationCheck {
	const { spec, plan } = r.meta;
	const name = "Temperatures physically possible";
	const cooled = spec.boundaries.some((b) => b.condition.kind === "heatFlux" && b.condition.wPerM2 < 0);
	const prescribed = spec.boundaries.flatMap((b) => {
		const c = b.condition;
		if (c.kind === "inlet" || c.kind === "fixedTemperature") return [K(c.temperatureC)];
		if (c.kind === "convective" || c.kind === "opening") return [K(c.ambientTemperatureC)];
		return [];
	});
	if (cooled || prescribed.length === 0) return { name, status: "notApplicable", detail: "No simple lower bound for this setup." };
	const coldest = Math.min(...prescribed);
	let lowest = Infinity;
	let highest = -Infinity;
	let where = "";
	for (const region of plan.regions) {
		const mm = r.minMax(region.name);
		if (!mm) continue;
		if (mm.min < lowest) {
			lowest = mm.min;
			where = mm.minAt ? `${region.name} at (${mm.minAt.map((x) => round(x * 1000, 3)).join(", ")}) mm` : `${region.name} (location not recorded)`;
		}
		highest = Math.max(highest, mm.max);
	}
	if (!Number.isFinite(lowest)) return { name, status: "fail", detail: "No temperatures were recorded; the run produced no results." };
	const span = highest - coldest;
	const allowance = 0.005 * span + 1e-3;
	if (lowest >= coldest - allowance) {
		return { name, status: "pass", detail: `Lowest temperature ${round(C(lowest), 5)} °C meets the coldest-boundary lower bound (${round(C(coldest), 5)} °C) within the numerical allowance of ${round(allowance, 3)} K.` };
	}
	const under = coldest - lowest;
	const smallUndershoot = balanced && under <= 0.1 * span;
	return {
		name,
		status: smallUndershoot ? "warning" : "fail",
		detail: `Lowest temperature ${round(C(lowest), 5)} °C (${where}) is ${round(under, 2)} K below the coldest boundary (${round(C(coldest), 5)} °C). ` +
			(smallUndershoot ? "The undershoot is within the warning threshold (10 % of the temperature span) and the global energy balance passes. This does not establish that it is localized or that heat flows and average temperatures are accurate. " : `The physical lower bound is violated${balanced ? ` by more than 10 % of the ${round(span, 2)} K temperature span` : " together with an energy imbalance"}. `) +
			"Inspect the affected cells, mesh quality and boundary conditions, then check the target quantities against mesh refinement or an independent reference before using the results.",
	};
}

/**
 * A transient run: it reached its end time, the energy over the run balances (in − out = stored,
 * transient.ts), temperatures stay physically possible, mesh and sensors as for steady runs. The
 * steady hand estimate and the 1D references do not apply to a time history.
 */
function verifyTransient(caseDir: string, meta: CaseMeta, run: RunFacts): VerificationCheck[] {
	const r = new Readings(caseDir, meta);
	const checks: VerificationCheck[] = [];
	const check = (name: string, status: VerificationCheck["status"], detail: string) => checks.push({ name, status, detail });
	const time = meta.spec.physics.time as { endTimeS: number; writeEveryS: number };
	check("Converged", run.converged ? "pass" : "fail", run.converged ? `Reached the end time ${time.endTimeS} s in ${run.iterations} time steps, each solved to its tolerance (residuals here are each step's starting value, not a convergence measure).` : `Stopped before the end time ${time.endTimeS} s, after ${run.iterations} time steps.`);
	check("Mesh quality", run.meshOk ? "pass" : "fail", run.meshOk ? "checkMesh found no problems." : `checkMesh problems: ${run.meshProblems.join("; ")}`);
	const e = transientEnergyBalance(caseDir, meta);
	if (!e) check("Energy balance", "fail", "The heat-flow and temperature histories were not recorded; the run produced no results.");
	else {
		const ok = e.imbalancePercent < (e.approximate ? 3 : 1);
		check("Energy balance", ok ? "pass" : "fail", `Over ${round(e.endTimeS)} s: heat in ${round(e.inJ)} J, out ${round(e.outJ)} J, stored in the parts${meta.plan.regions.some((x) => x.kind === "fluid") ? " and the fluid" : ""} ${round(e.storedJ)} J (in − out − stored: ${round(e.imbalancePercent, 2)} % of the largest; limit ${e.approximate ? "3 % (a fluid whose density or heat capacity varies: its stored heat is estimated at the initial temperature)" : "1 %"}).`);
	}
	checks.push(...fluidRangeChecks(caseDir, meta));
	checks.push(temperatureBounds(r, !!e && e.imbalancePercent < 1));
	checks.push(meshStudyCheck(caseDir, meta.spec) ?? meshResolution(r));
	const sensors = sensorCheck(runSensors(caseDir, meta.spec.outputs.probes ?? [], meta.plan.regions));
	if (sensors) checks.push(sensors);
	const walls = anisotropicWallCheck(meta.spec, meta.plan.regions);
	if (walls) checks.push(walls);
	check("Hand estimate (1D network)", "notApplicable", "The hand estimate is for steady operation; a transient run is checked by its energy over time.");
	return checks;
}

/**
 * The mesh error from a finished mesh-independence study of this setup (mesh-study.ts), which
 * supersedes the rules of thumb below. PASS when every target quantity's error on the setup's mesh
 * is within 5 % (of the rise above the reference, for temperatures); a NOTE otherwise.
 */
export function meshStudyCheck(caseDir: string, spec: SimulationSpec, limitPercent = 5): VerificationCheck | undefined {
	const found = meshStudyFor(join(caseDir, "..", ".."), spec);
	if (!found) return undefined;
	const { result, study } = found;
	const i = Math.max(0, result.baseLevel);
	const worst = result.quantities.reduce((m, q) => Math.max(m, q.errorsPercent[i]), 0);
	return {
		name: "Mesh resolution",
		status: worst <= limitPercent ? "pass" : "warning",
		detail: `Mesh-independence study ${study.id} (three meshes, ${result.cells.join(" / ")} cells, ratio ${result.ratio.toFixed(2)}): ${meshStudyText(result).join(" ")}${worst > limitPercent ? ` The largest error is ${worst.toPrecision(3)} %, above ${limitPercent} %: a finer mesh would change the result noticeably.` : ""}`,
	};
}

/** Enough cells across each layer, or across the thermal boundary layer for the plate. */
function meshResolution(r: Readings): VerificationCheck {
	const { spec } = r.meta;
	const name = "Mesh resolution";
	const g = spec.geometry;
	if (r.meta.turbulent) {
		// Wall functions bridge the first cell; they are exact in the viscous sublayer (y+ ≲ 5) and in
		// the log layer (30–300). In between (buffer layer) Spalding's law still holds for friction, but
		// heat transfer from the thermal wall function is less certain.
		const walls = r.meta.plan.regions
			.filter((x) => x.kind === "fluid")
			.flatMap((x) => Object.entries(r.yPlus(x.name)).filter(([p]) => r.meta.plan.patchTypes[p] !== "patch").map(([p, y]) => ({ p, ...y })));
		if (walls.length === 0) return { name, status: "notApplicable", detail: "No wall y+ was recorded." };
		const avg = walls.reduce((s, w) => s + w.avg, 0) / walls.length;
		const max = Math.max(...walls.map((w) => w.max));
		const good = avg <= 5 || (avg >= 30 && avg <= 300);
		const where = walls.map((w) => `${w.p} ${round(w.avg, 2)}`).join(", ");
		return {
			name,
			status: good && max < 1000 ? "pass" : "warning",
			detail: good
				? `First cells at y+ ≈ ${round(avg, 2)} on average (max ${round(max, 3)}): ${avg <= 5 ? "inside the viscous sublayer" : "in the log layer"}, where the wall functions are accurate. Per wall: ${where}.`
				: `First cells at y+ ≈ ${round(avg, 2)} on average (max ${round(max, 3)}), in the buffer layer between the viscous sublayer and the log layer: friction is still right (Spalding's law), heat transfer is less certain (roughly ±10 %). A finer or coarser wall layer moves it out. Per wall: ${where}.`,
		};
	}
	if (g.kind === "plateInChannel") {
		const n = plateNumbers(r, g);
		if (typeof n === "string") return { name, status: "notApplicable", detail: n };
		const deltaT = (5 * g.plate.lengthMm) / Math.sqrt(n.Re) / Math.cbrt(n.Pr);
		const nz = Math.max(4, Math.round(PLATE_MESH.fluidCellsZ * meshFactor(spec.mesh)));
		const cells = cellsWithin(deltaT, g.channelHeightMm, nz, PLATE_MESH.wallGrading);
		return {
			name,
			status: cells >= 10 ? "pass" : "fail",
			detail: `${cells} cells across the thermal boundary layer at the plate's end (${round(deltaT, 3)} mm thick); at least 10 needed.`,
		};
	}
	if (g.kind === "layeredStack") {
		const per = Math.max(4, Math.round(STACK_MESH.minCellsPerLayer * meshFactor(spec.mesh)));
		if (spec.heatSources.length > 0) return { name, status: "warning", detail: `At least ${per} cells through every layer. Internal heat generation can produce a curved temperature profile; cell count alone does not establish adequate resolution. Check the target quantities under mesh refinement.` };
		return { name, status: "pass", detail: `At least ${per} cells through every layer; enough for conduction without internal heat sources.` };
	}
	if (g.kind === "lidStack") return lidResolution(r, g);
	return {
		name,
		status: "notApplicable",
		detail: "Cell sizes for CAD geometry follow each body's thinnest dimension; only a mesh-independence study (not automated yet) proves the result is fine enough.",
	};
}

/**
 * Lid stack: cells through each part, and with air, cells across the natural-convection boundary
 * layer on the cover top: δ ≈ 5·L·Ra_L^(−1/4), L = area/perimeter (laminar; Ra from the run).
 */
function lidResolution(r: Readings, g: LidStack): VerificationCheck {
	const name = "Mesh resolution";
	const { spec } = r.meta;
	const f = meshFactor(spec.mesh);
	const h = refinedCellSizeMm(spec.mesh) ?? Math.min(g.die.xMm, g.die.yMm) / Math.max(4, Math.round(LID_MESH.acrossDie * f));
	const through = `In plane ${round(h, 3)} mm cells; at least ${Math.max(2, Math.round(LID_MESH.tim * f))} cells through the TIM`;
	const air = r.meta.plan.regions.find((x) => x.kind === "fluid");
	if (!air) return { name, status: "pass", detail: `${through}; conduction in the parts needs no more.` };
	const fluid = fluidAtInlet(spec, spec.materials[air.material] as FluidMaterial);
	const Ttop = r.patchT(air.name, `${air.name}_to_${g.lid.id}`);
	const forced = spec.boundaries.some((b) => b.condition.kind === "inlet");
	if (Ttop === undefined || forced) return { name, status: "notApplicable", detail: `${through}. No boundary-layer estimate is built in for forced air around a lid stack.` };
	const L = (g.lid.xMm * g.lid.yMm) / (2 * (g.lid.xMm + g.lid.yMm)) / 1000;
	const nu = fluid.mu / fluid.rho;
	const alpha = fluid.k / (fluid.rho * fluid.cp);
	const Ra = (9.81 * Math.abs(Ttop - fluid.T) * L ** 3) / (fluid.T * nu * alpha);
	const delta = 5 * L * Ra ** -0.25 * 1000;
	const ratio = 1 + LID_MESH.growth / f;
	// Cells within δ: geometric growth from the first air cell at the wall.
	const h0 = h * LID_MESH.firstAirCell;
	const cells = Math.floor(Math.log(1 + (delta * (ratio - 1)) / h0) / Math.log(ratio));
	return {
		name,
		status: cells >= 5 ? "pass" : "warning",
		detail: `${through}. About ${cells} air cells across the buoyant boundary layer on the cover top (≈ ${round(delta, 2)} mm, Ra ≈ ${round(Ra, 2)}); at least 5 wanted${cells >= 5 ? "" : ": a finer mesh resolves the air's heat transfer better"}.`,
	};
}

/** Cells within distance d of the wall for n cells over height H with last/first size ratio `grading`. */
function cellsWithin(d: number, H: number, n: number, grading: number): number {
	const q = Math.pow(grading, 1 / (n - 1));
	const first = (H * (q - 1)) / (Math.pow(q, n) - 1);
	return Math.min(n, Math.floor(Math.log(1 + (d * (q - 1)) / first) / Math.log(q)));
}

// ---------------------------------------------------------------- metrics

export function metrics(caseDir: string, meta: CaseMeta, wanted: string[]): MetricValue[] {
	const r = new Readings(caseDir, meta);
	const { spec, plan } = meta;
	const out: MetricValue[] = [];
	const solids = plan.regions.filter((x) => x.kind === "solid");

	const hottest = () => {
		let best: { T: number; region: string; at: [number, number, number] } | undefined;
		for (const s of solids) {
			const mm = r.minMax(s.name);
			if (mm && (!best || mm.max > best.T)) best = { T: mm.max, region: s.name, at: mm.maxAt ?? [Number.NaN, Number.NaN, Number.NaN] };
		}
		return best;
	};
	const reference = () => {
		const temps = spec.boundaries.flatMap((b) => {
			const c = b.condition;
			if (c.kind === "inlet" || c.kind === "fixedTemperature") return [{ T: K(c.temperatureC), what: `${b.id} (${c.temperatureC} °C)` }];
			if (c.kind === "convective" || c.kind === "opening") return [{ T: K(c.ambientTemperatureC), what: `ambient at ${b.id} (${c.ambientTemperatureC} °C)` }];
			return [];
		});
		return temps.sort((a, b) => a.T - b.T)[0];
	};

	for (const m of wanted) {
		switch (m) {
			case "maxTemperature": {
				const h = hottest();
				if (h) out.push({ metric: m, value: round(C(h.T), 5), unit: "°C", where: `${h.region} at (${h.at.map((x) => round(x * 1000, 3)).join(", ")}) mm` });
				break;
			}
			case "averageTemperature":
				for (const s of solids) {
					const T = r.volumeAverageT(s.name);
					if (T !== undefined) out.push({ metric: m, value: round(C(T), 5), unit: "°C", where: s.name });
				}
				break;
			case "thermalResistance": {
				const h = hottest();
				const ref = reference();
				const Q = heatThroughput(r);
				if (h && ref && Q > 0) out.push({ metric: m, value: round((h.T - ref.T) / Q), unit: "K/W", where: `hottest point to ${ref.what}, for ${round(Q)} W` });
				break;
			}
			case "heatTransferCoefficient":
			case "nusseltNumber": {
				const g = spec.geometry;
				if (g.kind !== "plateInChannel") break;
				const n = plateNumbers(r, g);
				if (typeof n === "string") break;
				if (m === "heatTransferCoefficient") out.push({ metric: m, value: round(n.h), unit: "W/(m²·K)", where: "plate surface, relative to inlet temperature" });
				else out.push({ metric: m, value: round(n.Nu), unit: "", where: `based on plate length; Re = ${round(n.Re)}` });
				break;
			}
			case "timResistance": {
				// From the interface faces: mapped onto another mesh, a 0.05 K drop is too small to keep its digits.
				const g = spec.geometry;
				if (g.kind !== "lidStack") break;
				const t = timNumbers(r, g);
				if (typeof t === "string") break;
				const P = spec.heatSources.reduce((a, h) => a + h.powerW, 0);
				out.push({ metric: m, value: round(t.deltaT / t.Q), unit: "K/W", where: `mean die-top to mean cover-bottom temperature over the heat crossing the TIM (${round(t.Q)} W of ${round(P)} W)` });
				out.push({ metric: m, value: round((t.deltaT / t.Q) * t.area * 1e6), unit: "K·mm²/W", where: `per area (× die area ${round(t.area * 1e6)} mm²)` });
				break;
			}
			case "pressureDrop": {
				for (const fluid of plan.regions.filter((x) => x.kind === "fluid")) {
					const inlet = fluid.patches.find((p) => conditionAt(spec, p)?.kind === "inlet");
					const outlet = fluid.patches.find((p) => conditionAt(spec, p)?.kind === "outlet");
					if (!inlet || !outlet) continue;
					const pin = r.patchP(fluid.name, inlet);
					const pout = r.patchP(fluid.name, outlet);
					if (pin !== undefined && pout !== undefined) out.push({ metric: m, value: round(pin - pout), unit: "Pa", where: `static pressure, area-averaged over '${inlet}' minus '${outlet}' (${fluid.name})` });
				}
				break;
			}
			case "heatedSurfaceTemperature":
			case "surfaceTemperatureSpread": {
				for (const x of meta.monitors.patchExtremes ?? []) {
					const e = r.patchExtremes(x.region, x.patch);
					const avg = r.patchT(x.region, x.patch);
					if (!e) continue;
					if (m === "surfaceTemperatureSpread") {
						out.push({ metric: m, value: round(e.max - e.min, 4), unit: "K", where: `hottest minus coldest point of '${x.patch}'` });
						continue;
					}
					out.push({ metric: m, value: round(C(e.max), 5), unit: "°C", where: `maximum on '${x.patch}'` });
					if (avg !== undefined) out.push({ metric: m, value: round(C(avg), 5), unit: "°C", where: `average on '${x.patch}'` });
					out.push({ metric: m, value: round(C(e.min), 5), unit: "°C", where: `minimum on '${x.patch}'` });
				}
				break;
			}
			case "coolantTemperatureRise": {
				for (const fluid of plan.regions.filter((x) => x.kind === "fluid")) {
					let inflow = 0;
					let inflowT = 0;
					let outflow = 0;
					let outflowT = 0;
					for (const patch of fluid.patches) {
						const b = r.bulk(fluid.name, patch);
						if (!b) continue;
						if (b.mdot < 0) (inflow -= b.mdot), (inflowT -= b.mdot * b.T);
						else (outflow += b.mdot), (outflowT += b.mdot * b.T);
					}
					if (inflow > 0 && outflow > 0) out.push({ metric: m, value: round(outflowT / outflow - inflowT / inflow, 4), unit: "K", where: `mixed-mean outlet minus inlet, ${fluid.name}` });
				}
				break;
			}
			case "peakTemperature":
				// Transient runs: each part's hottest value over the run, and when (a steady run's
				// history is over iterations, not time).
				if (spec.physics.time.kind !== "transient") break;
				for (const pk of peakTemperatures(caseDir, meta)) out.push({ metric: m, value: round(pk.peakC, 5), unit: "°C", where: `${pk.region} at ${round(pk.atS, 4)} s` });
				break;
			case "probeTemperature":
				out.push(...probeMetrics(runSensors(caseDir, spec.outputs.probes ?? [], plan.regions)));
				break;
			case "outletTemperature": {
				for (const fluid of plan.regions.filter((x) => x.kind === "fluid")) {
					const outlet = fluid.patches.find((p) => conditionAt(spec, p)?.kind === "outlet");
					const b = outlet && r.bulk(fluid.name, outlet);
					if (b) out.push({ metric: m, value: round(C(b.T), 6), unit: "°C", where: `mixed-mean at ${outlet}` });
				}
				break;
			}
		}
	}
	return out;
}

