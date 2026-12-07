/**
 * Hand estimate: a 1D thermal network with textbook correlations, in about a second and
 * without a mesh. It answers "roughly how hot, roughly what pressure drop" before the user
 * waits for a solver run, and every finished run is compared with it (see analysis.ts).
 *
 * Per geometry:
 *   layeredStack    series t/k (k(T) exactly, by Kirchhoff), contact layers and 1/h: exact in 1D
 *   plateInChannel  plate conduction + flat-plate correlation (the run's own check, as a forecast)
 *   lidStack        die → TIM (BLT/k) → cover with spreading (Lee, Song, Au & Moran 1995) → the
 *                   outer faces: given film coefficients, or natural convection from the part as
 *                   one small body (Yovanovich, √A length) plus εσ(T⁴ − T∞⁴) radiation to black
 *                   walls, iterated on the temperatures
 *   coverPlate      pin-fin cold plate from the layer analysis: the coolant splits between the pin
 *                   field and the open lanes beside it at equal pressure drop; the pin field's heat
 *                   transfer from the VDI tube-bank method (Gnielinski) with fin efficiency, its
 *                   pressure drop from Gaddis & Gnielinski plus laminar endwall friction; lanes as
 *                   rectangular ducts (Shah & London); ports as sudden expansion and contraction.
 *
 * Results carry a band (± on the rise above the reference temperature, ± on Δp). The bands
 * are what the correlations' own scatter and the comparison runs support; the CFD is the answer.
 */
import type { CoverPlate, FluidMaterial, LidStack, PlateInChannel, LayeredStack, SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import type { LayerResult } from "./cad/worker.ts";
import { conductionRise } from "../spec/tables.ts";
import { flowRate } from "./regime.ts";
import { fluidProps, prandtl, type FluidProps } from "./templates/materials.ts";
import { alongZ, bodyAxis, equivalentPlate, isAnisotropic, zConductivity } from "../spec/anisotropy.ts";
import { K, P0 } from "./templates/case.ts";
import { patchCondition } from "./templates/patches.ts";
import { bodiesOf } from "../spec/bodies.ts";
import { surfacePowerAsFlux } from "./surface-power.ts";

export type QuickKey =
	| "heatedMaxC"
	| "heatedAvgC"
	| "coolantRiseK"
	| "pressureDropPa"
	| "surfaceAvgC"
	| "junctionC"
	| "rJaKW"
	| "rJcKW"
	| "rTimKmm2W"
	| "hEffWm2K";

export interface QuickValue {
	key: QuickKey;
	label: string;
	value: number;
	unit: string;
	low: number;
	high: number;
}

/** One element of the network: a resistance (K/W) and/or the temperature step across it (K). */
export interface QuickTerm {
	name: string;
	kPerW?: number;
	deltaK?: number;
	note?: string;
}

export interface QuickEstimate {
	applicable: true;
	/** One line: what the network is. */
	method: string;
	heatW: number;
	/** Temperature the rises are measured from: inlet or ambient, °C. */
	referenceC: number;
	values: QuickValue[];
	network: QuickTerm[];
	/** Pressure drop by part, Pa. */
	pressure?: Array<{ name: string; pa: number; note?: string }>;
	reynolds: Array<{ where: string; value: number }>;
	notes: string[];
	/** What the network leaves out here that can move the answer beyond the band (also in notes). */
	caveats?: string[];
	/** ± fraction on temperature rises and on Δp. */
	band: { temperature: number; pressure?: number };
	/** How the headline temperature (values[0]) moves with each solid's conductivity doubled or halved, K. */
	sensitivity?: Array<{ material: string; name: string; doubled: number; halved: number }>;
}

export type QuickResult = QuickEstimate | { applicable: false; reason: string };

export interface QuickContext {
	/** Layer analysis of a cover-plate CAD model. */
	layer?: LayerResult;
	/** Also vary each solid's conductivity (default true). */
	sensitivity?: boolean;
}

const SIGMA = 5.670374419e-8;
const G = 9.81;
const R_UNIVERSAL = 8314.462618;
const r3 = (x: number) => Number(x.toPrecision(3));
const na = (reason: string): QuickResult => ({ applicable: false, reason });

function value(key: QuickKey, label: string, v: number, unit: string, ref: number, band: number): QuickValue {
	const rise = v - ref;
	return { key, label, value: v, unit, low: ref + rise * (1 - band), high: ref + rise * (1 + band) };
}

function plain(key: QuickKey, label: string, v: number, unit: string, band: number): QuickValue {
	return { key, label, value: v, unit, low: v * (1 - band), high: v * (1 + band) };
}

export function quickEstimate(spec: SimulationSpec, ctx: QuickContext = {}): QuickResult {
	if (spec.interfaces.some(i => i.resistance.kind === "faceContactResistance")) return na("Face contact resistance needs a resolved mesh; a scalar hand estimate is unavailable.");
	if (spec.boundaries.some(b => b.condition.kind === "surfacePower")) {
		const resolved = surfacePowerAsFlux(spec);
		if (!resolved) return na("Surface total power is specified, but its selected area is not yet resolved for this hand estimate. Do not substitute body heating; review the mesh area and applied power before solving.");
		spec = resolved;
	}
	const base = network(spec, ctx);
	if (base.applicable && Object.values(spec.materials).some(m => m.kind === "fluid" && m.temperatureDependent)) {
		const limitation = "The hand estimate freezes fluid properties at inlet temperature, while the solver updates them with local temperature.";
		base.notes.push(limitation);
		base.caveats = [...(base.caveats ?? []), limitation];
	}
	if (!base.applicable || ctx.sensitivity === false) return base;
	const headline = base.values[0].value;
	const sensitivity: NonNullable<QuickEstimate["sensitivity"]> = [];
	for (const id of new Set(bodiesOf(spec.geometry).filter((b) => b.role === "solid").map((b) => b.material))) {
		const m = spec.materials[id];
		if (m?.kind !== "solid") continue;
		const at = (f: number) => {
			const varied = structuredClone(spec);
			(varied.materials[id] as SolidMaterial).conductivity = scaleK(m.conductivity, f);
			const e = network(varied, ctx);
			return e.applicable ? e.values[0].value - headline : NaN;
		};
		const doubled = at(2);
		const halved = at(0.5);
		if (Number.isFinite(doubled) && Number.isFinite(halved)) sensitivity.push({ material: id, name: m.name, doubled, halved });
	}
	sensitivity.sort((a, b) => Math.abs(b.halved) - Math.abs(a.halved));
	return { ...base, sensitivity };
}

function scaleK(c: SolidMaterial["conductivity"], f: number): SolidMaterial["conductivity"] {
	switch (c.kind) {
		case "isotropic":
			return { ...c, wPerMK: c.wPerMK * f };
		case "isotropicTable":
			return { ...c, wPerMK: c.wPerMK.map((p) => ({ ...p, value: p.value * f })) };
		case "orthotropic":
			return { ...c, inPlaneWPerMK: c.inPlaneWPerMK * f, throughPlaneWPerMK: c.throughPlaneWPerMK * f };
		case "tensor":
			return { ...c, wPerMK: c.wPerMK.map((row) => row.map((x) => x * f)) as typeof c.wPerMK };
	}
}

function network(spec: SimulationSpec, ctx: QuickContext): QuickResult {
	try {
		const g = spec.geometry;
		if (spec.rve) return na("an RVE study computes an effective conductivity; there is no network for it");
		if (g.kind === "layeredStack") return stack(spec, g);
		if (g.kind === "plateInChannel") return plate(spec, g);
		if (g.kind === "lidStack") return lid(spec, g);
		if (spec.fluidDomain?.kind === "coverPlate") {
			if (!ctx.layer) return na("the cover plate's layer analysis is needed (it reads the STEP file)");
			return coverPlate(spec, spec.fluidDomain, ctx.layer);
		}
		if (spec.fluidDomain?.kind === "internalChannels") return na("internal channels have no network yet: their wall area and length are known only after the coolant is extracted; the coolant's temperature rise is still exactly the heat over (mass flow × specific heat)");
		return na("no network is built in for this CAD model; it exists for pin-fin cold plates with a cover-plate coolant layer");
	} catch (e) {
		return na((e as Error).message.replace(/\.$/, ""));
	}
}

const solid = (spec: SimulationSpec, id: string) => {
	const m = spec.materials[id];
	if (!m || m.kind !== "solid") throw new Error(`material '${id}' is not a solid`);
	return m;
};

// ---------------------------------------------------------------- layered stack

function stack(spec: SimulationSpec, g: LayeredStack): QuickResult {
	if (spec.heatSources.length > 0) return na("heat sources inside layers make the profile non-linear");
	const side = patchCondition(spec, "sides");
	if (side && side.kind !== "adiabatic" && side.kind !== "symmetry") return na("the sides exchange heat, so the stack is not one-dimensional");
	const bottom = patchCondition(spec, "bottom");
	const top = patchCondition(spec, "top");
	const pair = bottom?.kind === "heatFlux" ? { heated: "bottom", hot: bottom, cold: top } : top?.kind === "heatFlux" ? { heated: "top", hot: top, cold: bottom } : undefined;
	if (!pair || pair.hot.kind !== "heatFlux") return na("one face must have a heat flux");
	if (pair.cold?.kind !== "fixedTemperature" && pair.cold?.kind !== "convective") return na("the opposite face must be held at a temperature or cooled convectively");
	const q = pair.hot.wPerM2;
	const A = g.footprintMm.x * g.footprintMm.y * 1e-6;
	const network: QuickTerm[] = [];
	const contacts: QuickTerm[] = [];
	let Tref: number;
	let T: number;
	if (pair.cold.kind === "convective") {
		Tref = pair.cold.ambientTemperatureC;
		network.push({ name: `film on the ${pair.heated === "bottom" ? "top" : "bottom"} (h ${pair.cold.hWPerM2K} W/m²K)`, kPerW: 1 / (pair.cold.hWPerM2K * A), deltaK: q / pair.cold.hWPerM2K });
		T = Tref + q / pair.cold.hWPerM2K;
	} else {
		Tref = pair.cold.temperatureC;
		T = Tref;
	}
	for (const itf of spec.interfaces) {
		const R = itf.resistance.kind === "contactResistance" ? itf.resistance.m2KPerW : itf.resistance.kind === "thinLayer" ? (itf.resistance.thicknessUm * 1e-6) / itf.resistance.conductivityWPerMK : 0;
		if (R > 0) {
			contacts.push({ name: `contact ${itf.between.join("–")}`, kPerW: R / A, deltaK: q * R });
			T += q * R;
		}
	}
	const tilted: string[] = [];
	for (const layer of pair.heated === "bottom" ? [...g.layers].reverse() : g.layers) {
		const m = solid(spec, layer.material);
		if (isAnisotropic(m.conductivity) && !zConductivity(m.conductivity).zPrincipal) tilted.push(layer.id);
		const dT = conductionRise(alongZ(m.conductivity), layer.thicknessMm * 1e-3, q, T);
		network.push({ name: `${layer.id} (${layer.thicknessMm} mm)`, kPerW: dT / (q * A), deltaK: dT });
		T += dT;
	}
	return {
		applicable: true,
		method: `1D series resistances through the stack (${tilted.length ? "through-thickness k_zz for anisotropic layers" : "exact for a stack with insulated sides"})`,
		heatW: q * A,
		referenceC: Tref,
		values: [value("heatedAvgC", `heated ${pair.heated} face`, T, "°C", Tref, tilted.length ? 0.1 : 0.01)],
		// From the heated face to the cold one: layers, contacts, film.
		network: [...network.slice(network.length - g.layers.length).reverse(), ...contacts, ...network.slice(0, network.length - g.layers.length)],
		reynolds: [],
		notes: tilted.length ? [`The conductivity axis of ${tilted.join(", ")} is tilted to the stack: heat also flows sideways there, so the 1D value with k_zz is approximate.`] : [],
		band: { temperature: tilted.length ? 0.1 : 0.01 },
	};
}

// ---------------------------------------------------------------- plate in a channel

function plate(spec: SimulationSpec, g: PlateInChannel): QuickResult {
	const inlet = patchCondition(spec, "inlet");
	const bottom = patchCondition(spec, "plateBottom");
	if (inlet?.kind !== "inlet" || inlet.flow.kind !== "velocity") return na("the inlet must set a velocity");
	if (bottom?.kind !== "heatFlux" || bottom.wPerM2 <= 0) return na("the plate must be heated with a heat flux on its bottom face");
	if (spec.physics.gravity.kind !== "off") return na("gravity adds natural convection, which the correlation leaves out");
	const p = fluidProps(spec.materials[g.fluid.material] as FluidMaterial, inlet.temperatureC);
	const rho = p.idealGas ? (P0 * p.molWeight) / (R_UNIVERSAL * K(inlet.temperatureC)) : p.rho;
	const L = g.plate.lengthMm * 1e-3;
	const Re = (rho * inlet.flow.mPerS * L) / p.mu;
	const Pr = prandtl(p);
	const turbulent = Re > 5e5;
	const Nu = turbulent ? 0.5 * ((0.037 * Re ** 0.8 - 871) + 0.037 * Re ** 0.8) * Math.cbrt(Pr) : 0.672 * Math.sqrt(Re) * Math.cbrt(Pr);
	const h = (Nu * p.k) / L;
	const q = bottom.wPerM2;
	const A = L * g.widthMm * 1e-3;
	const k = zConductivity(solid(spec, g.plate.material).conductivity).kz;
	const dConv = q / h;
	const dCond = (q * g.plate.thicknessMm * 1e-3) / k;
	const Tin = inlet.temperatureC;
	const band = turbulent ? 0.15 : 0.05;
	return {
		applicable: true,
		method: turbulent ? "flat-plate correlation, mean of transition at 5×10⁵ and turbulent from the leading edge, plus conduction through the plate" : "laminar flat-plate correlation (Nu = 0.672·Re^½·Pr^⅓, between uniform temperature and uniform flux) plus conduction through the plate",
		heatW: q * A,
		referenceC: Tin,
		values: [
			value("surfaceAvgC", "plate surface, average", Tin + dConv, "°C", Tin, band),
			value("heatedAvgC", "heated bottom, average", Tin + dConv + dCond, "°C", Tin, band),
			plain("hEffWm2K", "heat transfer coefficient", h, "W/(m²·K)", band),
		],
		network: [
			{ name: "plate conduction", kPerW: dCond / (q * A), deltaK: dCond },
			{ name: `convection to the ${turbulent ? "turbulent" : "laminar"} flow (h ${r3(h)} W/m²K)`, kPerW: dConv / (q * A), deltaK: dConv },
		],
		reynolds: [{ where: "over the plate length", value: r3(Re) }],
		notes: [],
		band: { temperature: band },
	};
}

// ---------------------------------------------------------------- lid stack

interface Face {
	name: string;
	area: number;
	/** Which node the face sheds heat from. */
	node: "lid" | "die";
	emissivity: number;
}

/**
 * Natural convection from a small part as a whole (laminar), W/m²K: Yovanovich's correlation for
 * bodies with √A (total outer area) as length, Nu = 3.47 + 0.513·G·Ra^¼ (0.513 = F(Pr) for air), with
 * the body-gravity factor G = 0.85 for a flat horizontal plate. Per-face plate correlations are far
 * outside their range on a 30 mm cover (Ra ~ 10³) and overpredict its cooling by half.
 */
function bodyH(p: FluidProps, area: number, Ts: number, Ta: number): number {
	const dT = Math.max(Ts - Ta, 1e-3);
	const Tf = 0.5 * (Ts + Ta);
	const rho = p.idealGas ? (P0 * p.molWeight) / (R_UNIVERSAL * Tf) : p.rho;
	const nu = p.mu / rho;
	const alpha = p.k / (rho * p.cp);
	const L = Math.sqrt(area);
	const Ra = (G * (1 / Tf) * dT * L ** 3) / (nu * alpha);
	const Pr = prandtl(p);
	const F = 0.67 / (1 + (0.5 / Pr) ** (9 / 16)) ** (4 / 9);
	return ((3.47 + F * 0.85 * Ra ** 0.25) * p.k) / L;
}

/**
 * Spreading from a source (area As) into a plate (area Ap, thickness t, conductivity k) cooled on
 * its far side with h: the dimensionless spreading resistance of Lee, Song, Au & Moran (1995) for
 * equivalent circles, plus the plate's 1D resistance. Returns mean and centre (maximum) values.
 */
export function spreading(As: number, Ap: number, t: number, k: number, h: number): { mean: number; centre: number; oneD: number } {
	const a = Math.sqrt(As / Math.PI);
	const b = Math.sqrt(Ap / Math.PI);
	const eps = Math.min(a / b, 1);
	const tau = t / b;
	const Bi = (h * b) / k;
	const lam = Math.PI + 1 / (eps * Math.sqrt(Math.PI));
	const phi = (Math.tanh(lam * tau) + lam / Bi) / (1 + (lam / Bi) * Math.tanh(lam * tau));
	const psiMean = 0.5 * (1 - eps) ** 1.5 * phi;
	const psiMax = (eps * tau) / Math.sqrt(Math.PI) + (1 / Math.sqrt(Math.PI)) * (1 - eps) * phi;
	return { mean: psiMean / (k * a * Math.sqrt(Math.PI)), centre: psiMax / (k * a * Math.sqrt(Math.PI)), oneD: t / (k * Ap) };
}

function lid(spec: SimulationSpec, g: LidStack): QuickResult {
	if (g.substrate || g.lid.foot || g.interconnect) return na("packages (substrate, bumps, lid foot) are not in the hand estimate yet; it covers a die under a cover");
	const P = spec.heatSources.reduce((s, h) => s + h.powerW, 0);
	if (P <= 0) return na("nothing heats the stack");
	if (spec.heatSources.some((h) => h.body !== g.die.id)) return na("the hand estimate expects the heat in the die");
	const mm2 = 1e-6;
	const dieA = g.die.xMm * g.die.yMm * mm2;
	const lidA = g.lid.xMm * g.lid.yMm * mm2;
	const ins = g.lid.insert;
	const insA = ins ? ins.xMm * ins.yMm * mm2 : 0;
	// Through the die and the TIM along z; the cover spreads, so an anisotropic cover becomes the
	// equivalent isotropic plate (anisotropy.ts: k = √(kxy·kz), thickness × √(kxy/kz)).
	const kDie = zConductivity(solid(spec, g.die.material).conductivity).kz;
	const kTim = zConductivity(solid(spec, g.tim.material).conductivity).kz;
	const lidPlate = equivalentPlate(solid(spec, g.lid.material).conductivity, g.lid.thicknessMm * 1e-3);
	const insPlate = ins ? equivalentPlate(solid(spec, ins.material).conductivity, g.lid.thicknessMm * 1e-3) : lidPlate;
	const kLid = lidPlate.k;
	const kIns = ins ? zConductivity(solid(spec, ins.material).conductivity).kz : zConductivity(solid(spec, g.lid.material).conductivity).kz;
	// The insert and the ring as one plate: the area-weighted conductivity (the cover is thin and
	// nearly isothermal in air, so the split matters little; with liquid cooling it would).
	const kPlate = ins ? (insPlate.k * insA + kLid * (lidA - insA)) / lidA : kLid;
	const tPlate = ins ? (insPlate.thicknessM * insA + lidPlate.thicknessM * (lidA - insA)) / lidA : lidPlate.thicknessM;
	const eps = (id: string) => (spec.materials[id] as SolidMaterial).emissivity ?? 0;
	const lidEps = ins ? (eps(ins.material) * insA + eps(g.lid.material) * (lidA - insA)) / lidA : eps(g.lid.material);
	const perim = (x: number, y: number) => 2 * (x + y) * 1e-3;
	const faces: Face[] = [
		{ name: "lidTop", area: lidA, node: "lid", emissivity: lidEps },
		{ name: "lidSides", area: perim(g.lid.xMm, g.lid.yMm) * g.lid.thicknessMm * 1e-3, node: "lid", emissivity: eps(g.lid.material) },
		{ name: "lidBottom", area: lidA - dieA, node: "lid", emissivity: eps(g.lid.material) },
		{ name: "timSides", area: perim(g.die.xMm, g.die.yMm) * g.tim.gapMm * 1e-3, node: "die", emissivity: eps(g.tim.material) },
		{ name: "dieSides", area: perim(g.die.xMm, g.die.yMm) * g.die.thicknessMm * 1e-3, node: "die", emissivity: eps(g.die.material) },
		{ name: "dieBottom", area: dieA, node: "die", emissivity: eps(g.die.material) },
	];

	// How each face is cooled: given film coefficients, or computed air (natural convection + radiation).
	const fd = spec.fluidDomain;
	let Ta: number;
	let air: FluidProps | undefined;
	const film = new Map<string, number>();
	if (fd?.kind === "enclosure") {
		if (spec.boundaries.some((b) => b.condition.kind === "inlet")) return na("forced air around a lid stack is not in the hand estimate yet");
		const g0 = spec.physics.gravity;
		if (g0.kind !== "on" || g0.directionDown[2] >= 0 || Math.abs(g0.directionDown[0]) + Math.abs(g0.directionDown[1]) > 1e-6) return na("the natural-convection correlations need gravity along −z");
		const temps = spec.boundaries.map((b) => (b.condition.kind === "fixedTemperature" ? b.condition.temperatureC : b.condition.kind === "opening" ? b.condition.ambientTemperatureC : NaN));
		if (temps.length === 0 || temps.some((t) => Number.isNaN(t)) || new Set(temps).size !== 1) return na("every enclosure face must be at one ambient temperature (fixed temperature or opening)");
		Ta = temps[0];
		air = fluidProps(spec.materials[fd.material] as FluidMaterial, Ta);
		if (!air.idealGas) return na("natural convection is estimated for air only");
	} else {
		const amb = new Set<number>();
		for (const f of faces) {
			const c = patchCondition(spec, f.name);
			if (c?.kind === "convective") {
				film.set(f.name, c.hWPerM2K);
				amb.add(c.ambientTemperatureC);
			} else if (c && c.kind !== "adiabatic" && c.kind !== "symmetry") return na(`face '${f.name}' is not cooled by a film coefficient (${c.kind})`);
		}
		if (amb.size === 0) return na("no face is cooled");
		if (amb.size > 1) return na("the faces see different ambient temperatures");
		Ta = [...amb][0];
	}
	const radiation = spec.physics.radiation === "fvDOM";
	const TaK = K(Ta);

	const Rtim = (g.tim.gapMm * 1e-3) / (kTim * dieA);
	const RdieUp = (g.die.thicknessMm * 1e-3) / (2 * kDie * dieA);
	let Tlid = TaK + 20;
	let Tdie = TaK + 25;
	let hOf = new Map<string, { conv: number; rad: number }>();
	let net = { up: 0, down: 0, spread: { mean: 0, centre: 0, oneD: 0 }, Rup: 0, Rdown: 0, Rja: 0, Qup: 0, Qdown: 0, hLid: 0 };
	for (let it = 0; it < 200; it++) {
		hOf = new Map();
		const hAir = air ? bodyH(air, faces.reduce((s, f) => s + f.area, 0), Tlid, TaK) : 0;
		for (const f of faces) {
			const Ts = f.node === "lid" ? Tlid : Tdie;
			const conv = air ? hAir : film.get(f.name) ?? 0;
			const rad = air && radiation ? f.emissivity * SIGMA * (Ts * Ts + TaK * TaK) * (Ts + TaK) : 0;
			hOf.set(f.name, { conv, rad });
		}
		const G_ = (node: "lid" | "die") => faces.filter((f) => f.node === node).reduce((s, f) => s + f.area * (hOf.get(f.name)!.conv + hOf.get(f.name)!.rad), 0);
		const Glid = G_("lid");
		const Gdie = G_("die");
		const hLid = Glid / lidA; // as if all on the top face, for the spreading model
		const sp = spreading(dieA, lidA, tPlate, kPlate, Math.max(hLid, 1e-6));
		const Rup = RdieUp + Rtim + sp.centre + sp.oneD + (Glid > 0 ? 1 / Glid : Infinity);
		const Rdown = Gdie > 0 ? 1 / Gdie + RdieUp : Infinity;
		const Rja = 1 / (1 / Rup + 1 / Rdown);
		const Tj = TaK + P * Rja;
		const Qup = (Tj - TaK) / Rup;
		const newLid = TaK + Qup / Math.max(Glid, 1e-12);
		const newDie = Tj;
		const change = Math.abs(newLid - Tlid) + Math.abs(newDie - Tdie);
		Tlid = 0.5 * (Tlid + newLid);
		Tdie = 0.5 * (Tdie + newDie);
		net = { up: Qup, down: P - Qup, spread: sp, Rup, Rdown, Rja, Qup, Qdown: P - Qup, hLid };
		if (change < 1e-6) break;
	}
	const Tj = Ta + P * net.Rja;
	const outer = faces.filter((f) => f.node === "lid" || f.name === "dieBottom" || f.name === "dieSides" || f.name === "timSides");
	const area = outer.reduce((s, f) => s + (hOf.get(f.name)!.conv + hOf.get(f.name)!.rad > 0 ? f.area : 0), 0);
	const hEff = P / ((Tj - Ta) * area);
	const conv = faces.reduce((s, f) => s + f.area * hOf.get(f.name)!.conv * ((f.node === "lid" ? Tlid : Tdie) - TaK), 0);
	const rad = faces.reduce((s, f) => s + f.area * hOf.get(f.name)!.rad * ((f.node === "lid" ? Tlid : Tdie) - TaK), 0);
	const band = air ? 0.2 : 0.05;
	const RtimArea = (g.tim.gapMm / kTim) * 1000;
	// Junction to the cover top's centre, for the heat that goes up: die half, TIM, then the cover
	// above the die with 45° spreading (a column widening by the thickness).
	const tLid = g.lid.thicknessMm * 1e-3;
	const Rjc = (net.Qup / P) * (RdieUp + Rtim + tLid / (kIns * (Math.sqrt(dieA) + tLid) ** 2));
	const notes: string[] = [];
	if (air) {
		notes.push(`Natural convection from Yovanovich's correlation for a small body (laminar, all outer faces together), ${radiation ? `radiation to black walls at ${Ta} °C (${r3((100 * rad) / (conv + rad))} % of the heat)` : "no radiation"}; the closed box is treated as open surroundings at ${Ta} °C.`);
		if (!radiation) notes.push("Without radiation; a bare metal cover radiates little, a painted or oxidised one about as much as it convects.");
	}
	if (ins) notes.push(`The cover is treated as one plate with the area-weighted conductivity of insert and ring (${r3(kPlate)} W/mK).`);
	return {
		applicable: true,
		method: `die → TIM (BLT/k) → cover with spreading → ${air ? "natural convection" + (radiation ? " and radiation" : "") : "film coefficients"} on the outer faces; the die's bottom in parallel`,
		heatW: P,
		referenceC: Ta,
		values: [
			value("junctionC", "junction (die maximum)", Tj, "°C", Ta, band),
			plain("rJaKW", "junction to ambient", net.Rja, "K/W", band),
			plain("rJcKW", "junction to case (cover top centre)", Rjc, "K/W", 0.3),
			plain("rTimKmm2W", "TIM per area (BLT/k)", RtimArea, "K·mm²/W", 0.05),
			plain("hEffWm2K", "effective h over the outer surface", hEff, "W/(m²·K)", band),
		],
		network: [
			{ name: "die (half thickness)", kPerW: RdieUp, deltaK: net.Qup * RdieUp },
			{ name: `TIM ${g.tim.gapMm * 1000} µm`, kPerW: Rtim, deltaK: net.Qup * Rtim },
			{ name: "spreading in the cover", kPerW: net.spread.centre + net.spread.oneD, deltaK: net.Qup * (net.spread.centre + net.spread.oneD) },
			{ name: `cover to ${air ? "air" : "ambient"} (h ≈ ${r3(net.hLid)} W/m²K over ${r3(lidA * 1e6)} mm²)`, kPerW: net.Rup - RdieUp - Rtim - net.spread.centre - net.spread.oneD, deltaK: Tlid - TaK, note: `${r3(net.Qup)} W of ${r3(P)} W leave through the cover` },
			...(Number.isFinite(net.Rdown) ? [{ name: "die bottom and sides to ambient (in parallel)", kPerW: net.Rdown, note: `${r3(net.Qdown)} W` }] : []),
		],
		reynolds: [],
		notes,
		band: { temperature: band },
	};
}

// ---------------------------------------------------------------- pin-fin cold plate

/** Gaddis & Gnielinski (1985), VDI Heat Atlas: pressure drop coefficient per tube row. */
export function bankFriction(a: number, b: number, Re: number, staggered: boolean): number {
	const lam = (280 * Math.PI * ((Math.sqrt(b) - 0.6) ** 2 + 0.75)) / ((4 * a * b - Math.PI) * a ** 1.6 * Re);
	if (staggered) {
		const turb = 2.5 + 1.2 / (a - 0.85) ** 1.08 + 0.4 * (b / a - 1) ** 3 - 0.01 * (a / b - 1) ** 3;
		return lam + turb * (1 - Math.exp(-(Re + 200) / 1000));
	}
	const turb = (0.22 + (1.2 * (1 - 0.94 / b) ** 0.6) / (a - 0.85) ** 1.3) * 10 ** (0.47 * (b / a - 1.5)) + 0.03 * (a - 1) * (b - 1);
	return lam + turb * (1 - Math.exp(-(Re + 1000) / 2000));
}

/** Gnielinski's tube-bank method (VDI Heat Atlas): mean Nusselt number over the overflow length l. */
export function bankNusselt(a: number, b: number, psi: number, ReL: number, Pr: number, rows: number, staggered: boolean): number {
	const lam = 0.664 * Math.sqrt(ReL) * Math.cbrt(Pr);
	const turb = (0.037 * ReL ** 0.8 * Pr) / (1 + 2.443 * ReL ** -0.1 * (Pr ** (2 / 3) - 1));
	const single = 0.3 + Math.sqrt(lam * lam + turb * turb);
	const fA = staggered ? 1 + 2 / (3 * b) : 1 + (0.7 * (b / a - 0.3)) / (psi ** 1.5 * (b / a + 0.7) ** 2);
	return rows >= 10 ? fA * single : ((1 + (rows - 1) * fA) / rows) * single;
}

/** Laminar fully developed rectangular duct, Darcy f·Re (Shah & London). */
function ductFRe(w: number, h: number): number {
	const al = Math.min(w, h) / Math.max(w, h);
	return 96 * (1 - 1.3553 * al + 1.9467 * al ** 2 - 1.7012 * al ** 3 + 0.9564 * al ** 4 - 0.2537 * al ** 5);
}

/** A rectangular duct: pressure drop over length L and the heat transfer coefficient on one heated wall. */
function duct(p: FluidProps, Q: number, w: number, h: number, L: number): { dp: number; h: number; Re: number } {
	const A = w * h;
	const Dh = (2 * A) / (w + h);
	const u = Q / A;
	const Re = (p.rho * u * Dh) / p.mu;
	const fLam = ductFRe(w, h) / Math.max(Re, 1e-9);
	const f = Re < 2300 ? fLam : Math.max(fLam, 0.316 * Re ** -0.25);
	const Pr = prandtl(p);
	// One wall heated, the cover insulated: Nu 5.385 on Dh = 2h for wide laminar ducts; Gnielinski turbulent.
	const fT = (0.79 * Math.log(Math.max(Re, 3000)) - 1.64) ** -2;
	const NuT = ((fT / 8) * (Re - 1000) * Pr) / (1 + 12.7 * Math.sqrt(fT / 8) * (Pr ** (2 / 3) - 1));
	const hLam = (5.385 * p.k) / (2 * h);
	const hT = (NuT * p.k) / Dh;
	return { dp: (f * L * p.rho * u * u) / (2 * Dh), h: Re < 2300 ? hLam : Math.max(hLam, hT), Re };
}

function coverPlate(spec: SimulationSpec, fd: CoverPlate, layer: LayerResult): QuickResult {
	const pa = layer.pinArray;
	if (!pa || layer.pins < 2) return na("the pins could not be read as an array (fewer than two pins)");
	if (spec.geometry.kind !== "cad") return na("not a CAD model");
	const notes: string[] = [];
	const bodyOf = (region: string) => spec.geometry.kind === "cad" ? spec.geometry.bodies.find((b) => b.id === region) : undefined;
	const baseBody = bodyOf(layer.baseRegions[0]);
	const pinBody = bodyOf(layer.pinRegions[0]) ?? baseBody;
	if (!baseBody || !pinBody) return na("the base and pins could not be matched to the spec's bodies");
	// Through the base and along the pins: k along z; the overhang conducts sideways: in-plane k.
	const baseK = zConductivity(solid(spec, baseBody.material).conductivity, bodyAxis(spec, baseBody.id));
	const kBase = baseK.kz;
	const kBaseXY = baseK.kxy;
	const kPin = zConductivity(solid(spec, pinBody.material).conductivity, bodyAxis(spec, pinBody.id)).kz;
	if (pa.uniform < 0.8) notes.push(`Only ${Math.round(pa.uniform * 100)} % of the pins have the median size; the estimate uses the median pin.`);

	// Heat in: a heat flux on the base bottom, or heat sources in the parts.
	const Ah = layer.baseBottomArea ?? 0;
	let Q = spec.heatSources.reduce((s, h) => s + h.powerW, 0);
	const fluidId = fd.material;
	const ports = new Map(fd.ports.map((p) => [p.id, p]));
	const inlets: Array<{ x: number; y: number; d: number; Q: number; T: number }> = [];
	const outlets: Array<{ x: number; y: number; d: number }> = [];
	const inletBoundary = spec.boundaries.find(b => b.condition.kind === "inlet")?.condition;
	const p = fluidProps(spec.materials[fluidId] as FluidMaterial, inletBoundary?.kind === "inlet" ? inletBoundary.temperatureC : spec.physics.initialTemperatureC);
	for (const b of spec.boundaries) {
		const c = b.condition;
		if (b.where.kind === "port") {
			const port = ports.get(b.where.id);
			if (!port) continue;
			const D = port.diameterMm / 1000;
			if (c.kind === "inlet") inlets.push({ x: port.xMm / 1000, y: port.yMm / 1000, d: D, Q: flowRate(c, fluidProps(spec.materials[fluidId] as FluidMaterial, c.temperatureC), (Math.PI * D * D) / 4), T: c.temperatureC });
			else if (c.kind === "outlet") outlets.push({ x: port.xMm / 1000, y: port.yMm / 1000, d: D });
			continue;
		}
		if (c.kind === "heatFlux") {
			if (b.where.kind !== "bodyFace" || b.where.side !== "zMin") return na("the heat must enter as a heat flux on the base bottom (bodyFace zMin) or as a heat source");
			if (!Ah) return na("the base bottom's area could not be measured");
			Q += c.wPerM2 * Ah;
		} else if (c.kind !== "adiabatic" && c.kind !== "symmetry") return na(`boundary '${b.id}' (${c.kind}) adds a heat path the network does not have`);
	}
	if (Q <= 0) return na("nothing heats the plate");
	if (inlets.length === 0 || outlets.length === 0) return na("the coolant needs an inlet and an outlet port");
	const Qv = inlets.reduce((s, i) => s + i.Q, 0);
	const Tin = inlets.reduce((s, i) => s + i.Q * i.T, 0) / Qv;
	const mdot = p.rho * Qv;
	const rise = Q / (mdot * p.cp);

	// Main flow direction: from the inlets' centre to the outlets'.
	const mean = (xs: Array<{ x: number; y: number }>) => [xs.reduce((s, v) => s + v.x, 0) / xs.length, xs.reduce((s, v) => s + v.y, 0) / xs.length];
	const [ix, iy] = mean(inlets);
	const [ox, oy] = mean(outlets);
	const d = [ox - ix, oy - iy];
	if (Math.hypot(d[0], d[1]) < 1e-9) return na("inlets and outlets are centred on the same point; the main flow direction is unclear");
	const ax = Math.abs(d[0]) >= Math.abs(d[1]) ? 0 : 1;
	const cross = 1 - ax;
	if (Math.min(Math.abs(d[0]), Math.abs(d[1])) > 0.58 * Math.max(Math.abs(d[0]), Math.abs(d[1]))) notes.push(`The coolant runs diagonally from inlet to outlet; the estimate assumes flow along ${ax === 0 ? "x" : "y"}.`);
	const rows = ax === 0 ? pa.x : pa.y;
	if (!rows || !rows.pitch) return na("the pins do not form rows across the flow");

	const H = layer.height;
	const Dt = pa.size[cross];
	const ST = rows.pitch;
	const SL = rows.rowSpacing;
	const NR = rows.rows;
	const Wf = layer.pinFootprint.max[cross] - layer.pinFootprint.min[cross];
	const Lf = layer.pinFootprint.max[ax] - layer.pinFootprint.min[ax];
	const Wc = layer.outline.max[cross] - layer.outline.min[cross];
	const Lc = layer.outline.max[ax] - layer.outline.min[ax];
	const lane = (Wc - Wf) / 2;
	const a = ST / Dt;
	const b = SL / Dt;
	const staggered = rows.staggered;
	// Narrowest passage: between neighbours in a row, or (staggered) diagonally to the next row.
	const gapT = ST - Dt;
	const gapD = staggered ? (layer.minGap !== undefined && layer.minGap < gapT * 0.99 ? layer.minGap : Math.hypot(ST / 2, SL) - Dt) : Infinity;
	const narrow = (w: number) => Math.max((w * ST) / gapT, staggered ? (w * ST) / (2 * gapD) : 0);
	const pinFrac = (layer.pins * pa.area) / (Wf * Lf);
	const field = (Qf: number) => {
		const w = Qf / (H * Wf);
		const we = narrow(w);
		const Re = (p.rho * we * Dt) / p.mu;
		const xi = bankFriction(a, b, Math.max(Re, 1e-6), staggered);
		const bank = (xi * NR * p.rho * we * we) / 2;
		// Floor and cover between the pins: laminar plane Poiseuille at the mean open-area velocity.
		const wall = (12 * p.mu * (w / (1 - pinFrac)) * Lf) / (H * H);
		return { w, we, Re, bank, wall, dp: bank + wall };
	};
	const laneFlow = (Ql: number) => (lane > 0.02 * Dt ? duct(p, Ql / 2, lane, H, Lf) : undefined);
	// Split the flow so that the pin field and the lanes see the same pressure drop.
	let s = 1;
	if (laneFlow(Qv)) {
		let lo = 0;
		let hi = 1;
		for (let i = 0; i < 80; i++) {
			s = 0.5 * (lo + hi);
			if (field(s * Qv).dp > laneFlow((1 - s) * Qv)!.dp) hi = s;
			else lo = s;
		}
	}
	const F = field(s * Qv);
	const L = laneFlow((1 - s) * Qv);

	// Pin field heat transfer (VDI): overflow length = half the pin's perimeter.
	const Pr = prandtl(p);
	const l = pa.perimeter / 2;
	const psi = 1 - pa.area / (pa.size[ax] * ST);
	const ReL = (p.rho * F.w * l) / (psi * p.mu);
	const Nu = bankNusselt(a, b, psi, ReL, Pr, NR, staggered);
	const hPin = (Nu * p.k) / l;
	const m = Math.sqrt((hPin * pa.perimeter) / (kPin * pa.area));
	const eta = Math.tanh(m * H) / (m * H);
	const Apin = layer.pins * pa.perimeter * H;
	const AfloorField = Wf * Lf - layer.pins * pa.area;
	const Alanes = 2 * lane * Lf;
	const Aplenum = Math.max(0, (Lc - Lf) * Wc);
	const hPlenum = duct(p, Qv, Wc, H, Math.max(Lc - Lf, 1e-6)).h;
	const UApins = eta * hPin * Apin;
	const UAfloor = hPin * AfloorField;
	const UAlanes = (L?.h ?? 0) * Alanes;
	const UAplenum = hPlenum * Aplenum;
	const UA = UApins + UAfloor + UAlanes + UAplenum;

	// The base: from the heated bottom to the cavity floor, and the uncooled overhang beyond the cavity.
	const tBase = layer.floorZ - (layer.baseBottomZ ?? layer.floorZ);
	const Ac = layer.cavityArea;
	const q = Q / (Ah || Ac);
	const Rbase = tBase > 0 ? tBase / (kBase * Math.sqrt((Ah || Ac) * Ac)) : 0;
	const bf = layer.baseFootprint;
	const over = bf ? [0, 1].map((k) => Math.max(0, layer.outline.min[k] - bf.min[k], bf.max[k] - layer.outline.max[k])) : [0, 0];
	const wOver = Math.hypot(over[0], over[1]);
	const dOverMax = tBase > 0 ? (q * wOver * wOver) / (2 * kBaseXY * tBase) : 0;
	const overFrac = Ah > 0 ? Math.max(0, 1 - Ac / Ah) : 0;
	const dOverMean = tBase > 0 ? overFrac * (q * Math.max(...over) ** 2) / (3 * kBaseXY * tBase) : 0;

	const dConv = Q / UA;
	const dBase = Q * Rbase;
	const avg = Tin + rise / 2 + dConv + dBase + dOverMean;
	const max = Tin + rise + dConv + dBase + dOverMax;

	// Pressure drop: pin field (= lanes) plus the ports. An inlet jet's dynamic pressure is lost in the
	// coolant layer (sudden expansion: no static change), except the radial turn under a port wider than
	// four layer heights; each outlet costs the acceleration into the port plus a sharp-edged entry
	// with a 90° turn (K ≈ 0.7, Idelchik).
	const dyn = (D: number, Qp: number) => 0.5 * p.rho * (Qp / ((Math.PI * D * D) / 4)) ** 2;
	const Qout = Qv / outlets.length;
	const dpIn = Math.max(...inlets.map((i) => dyn(i.d, i.Q) * 1.5 * (i.d / (4 * H)) ** 2));
	const dpOut = Math.max(...outlets.map((o) => dyn(o.d, Qout) * 1.7));
	const dp = F.dp + dpIn + dpOut;

	const reynolds = [
		...inlets.map((i) => ({ where: `inlet port (${r3(i.d * 1000)} mm)`, value: r3((p.rho * (i.Q / ((Math.PI * i.d * i.d) / 4)) * i.d) / p.mu) })),
		{ where: `pin gaps (narrowest velocity, pin width ${r3(Dt * 1000)} mm)`, value: r3(F.Re) },
		...(L ? [{ where: "open lanes beside the pins", value: r3(L.Re) }] : []),
	];
	const jet = reynolds[0].value > 2300;
	const caveats: string[] = [];
	if (jet) caveats.push("The inlet jet is turbulent: it cools the floor under the port much better than the pin field around it, so the real average may be lower and the spread (and maximum) larger than estimated here.");
	notes.push(...caveats);
	if (L && s < 0.7) notes.push(`About ${Math.round((1 - s) * 100)} % of the coolant bypasses the pins through the open lanes beside them (${r3(lane * 1000)} mm wide); narrower margins push more through the pins.`);
	if (dpOut + dpIn > 0.7 * dp) notes.push(`The ports take ${Math.round((100 * (dpOut + dpIn)) / dp)} % of the pressure drop; wider ports lower it most.`);
	const band = { temperature: 0.3, pressure: 0.3 };
	return {
		applicable: true,
		method: "pin-fin cold plate: flow split between pin field and open lanes, tube-bank heat transfer (VDI/Gnielinski) with fin efficiency, base conduction, port losses",
		heatW: Q,
		referenceC: Tin,
		values: [
			value("heatedMaxC", "heated surface, maximum (outlet end, overhang)", max, "°C", Tin, band.temperature),
			value("heatedAvgC", "heated surface, average", avg, "°C", Tin, band.temperature),
			plain("coolantRiseK", "coolant temperature rise", rise, "K", 0.01),
			plain("pressureDropPa", "pressure drop between the ports", dp, "Pa", band.pressure),
		],
		network: [
			{ name: `base, ${r3(tBase * 1000)} mm (heated ${r3(Ah * 1e6)} mm² to cavity ${r3(Ac * 1e6)} mm²)`, kPerW: Rbase, deltaK: dBase },
			{ name: `convection: pins ${r3(Apin * 1e6)} mm² (h ${r3(hPin)} W/m²K, fin efficiency ${r3(eta)}), floor between pins ${r3(AfloorField * 1e6)} mm², lanes ${r3(Alanes * 1e6)} mm² (h ${r3(L?.h ?? 0)}), plenums ${r3(Aplenum * 1e6)} mm² (h ${r3(hPlenum)})`, kPerW: 1 / UA, deltaK: dConv, note: `UA: pins ${r3(UApins)}, floor ${r3(UAfloor)}, lanes ${r3(UAlanes)}, plenums ${r3(UAplenum)} W/K` },
			{ name: "coolant warming up (half on average, all at the outlet)", deltaK: rise, kPerW: 1 / (mdot * p.cp) },
			...(dOverMax > 0 ? [{ name: `uncooled base beyond the cavity (${r3(over[0] * 1000)} × ${r3(over[1] * 1000)} mm)`, deltaK: dOverMax, note: "at the far corner" }] : []),
		],
		pressure: [
			{ name: `pin field, ${NR} rows (${Math.round(s * 100)} % of the flow; gap velocity ${r3(F.we)} m/s)`, pa: F.bank, note: "Gaddis–Gnielinski" },
			{ name: "floor and cover friction between the pins", pa: F.wall },
			{ name: "inlet port(s)", pa: dpIn },
			{ name: "outlet port(s): acceleration + entry", pa: dpOut },
		],
		reynolds,
		notes,
		caveats,
		band,
	};
}

// ---------------------------------------------------------------- text

const signed = (x: number) => `${x >= 0 ? "+" : "−"}${fmt(Math.abs(x))}`;
const fmt = (x: number) => (Math.abs(x) >= 1000 ? Math.round(x).toLocaleString("en") : String(r3(x)));

/** Plain text for the assistant and the chat. */
export function quickText(e: QuickResult): string {
	if (!e.applicable) return `No hand estimate: ${e.reason}.`;
	const lines = [
		`Hand estimate (${e.method}), ${fmt(e.heatW)} W, from ${fmt(e.referenceC)} °C:`,
		...e.values.map((v) => `- ${v.label}: ${fmt(v.value)} ${v.unit} (about ${fmt(v.low)}–${fmt(v.high)})`),
		"Network:",
		...e.network.map((t) => `- ${t.name}: ${t.kPerW !== undefined ? `${fmt(t.kPerW)} K/W` : ""}${t.deltaK !== undefined ? `${t.kPerW !== undefined ? ", " : ""}${fmt(t.deltaK)} K` : ""}${t.note ? ` (${t.note})` : ""}`),
	];
	if (e.pressure) lines.push("Pressure drop:", ...e.pressure.map((t) => `- ${t.name}: ${fmt(t.pa)} Pa${t.note ? ` (${t.note})` : ""}`));
	const s = e.sensitivity?.filter((x) => Math.abs(x.halved) >= 0.005 || Math.abs(x.doubled) >= 0.005);
	if (s?.length) {
		lines.push(`Conductivity doubled / halved, change of the ${e.values[0].label}:`, ...s.map((x) => `- ${x.name} (${x.material}): ${signed(x.doubled)} / ${signed(x.halved)} K`));
		const quiet = e.sensitivity!.filter((x) => !s.includes(x)).map((x) => x.name);
		if (quiet.length) lines.push(`- barely matters (under 0.005 K): ${quiet.join(", ")}`);
	}
	if (e.reynolds.length) lines.push(`Reynolds numbers: ${e.reynolds.map((r) => `${r.where} ${fmt(r.value)}`).join("; ")}.`);
	lines.push(...e.notes);
	return lines.join("\n");
}

// ---------------------------------------------------------------- check against a run

/** Which run number each estimated value is compared with. */
const COMPARED: Partial<Record<QuickKey, { metric: string; where?: RegExp; unit?: string }>> = {
	heatedMaxC: { metric: "heatedSurfaceTemperature", where: /^maximum/ },
	heatedAvgC: { metric: "heatedSurfaceTemperature", where: /^average/ },
	pressureDropPa: { metric: "pressureDrop" },
	junctionC: { metric: "maxTemperature" },
	rJcKW: { metric: "junctionToCaseResistance" },
};

/** Run metrics the comparison needs. */
export const HAND_CHECK_METRICS = [...new Set(Object.values(COMPARED).map((c) => c!.metric))];

/**
 * The run against the hand estimate: PASS when every compared number lies in the estimate's range,
 * NOTE otherwise. Never a failure: the correlation can be the one that is wrong.
 */
export function handCheck(e: QuickResult | undefined, ms: Array<{ metric: string; value: number; unit: string; where?: string }>) {
	const name = "Hand estimate (1D network)";
	if (!e?.applicable) return undefined;
	const rows: string[] = [];
	const outside: string[] = [];
	for (const v of e.values) {
		const c = COMPARED[v.key];
		const m = c && ms.find((x) => x.metric === c.metric && (!c.where || c.where.test(x.where ?? "")));
		if (!m) continue;
		const ok = m.value >= Math.min(v.low, v.high) && m.value <= Math.max(v.low, v.high);
		const dev = v.key === "pressureDropPa" || v.key === "rJcKW" ? m.value / v.value - 1 : (m.value - v.value) / Math.max(Math.abs(v.value - e.referenceC), 1e-9);
		rows.push(`${v.label} ${fmt(m.value)} ${v.unit}, estimate ${fmt(v.value)} (${fmt(v.low)}–${fmt(v.high)}; ${dev >= 0 ? "+" : ""}${Math.round(dev * 100)} %${v.unit === "°C" ? " of the rise" : ""})`);
		if (!ok) outside.push(v.label);
	}
	if (rows.length === 0) return undefined;
	const status: "pass" | "warning" = outside.length ? "warning" : "pass";
	return {
		name,
		status,
		detail: `${rows.join("; ")}. ${
			outside.length
				? `Outside the estimate's range: ${outside.join(", ")}. ${e.caveats?.length ? `The network leaves out: ${e.caveats.join(" ")} That may explain it` : "The network has no known reason to be off here; check the mesh and the setup"}.`
				: "The run agrees with the hand estimate."
		}`,
	};
}
