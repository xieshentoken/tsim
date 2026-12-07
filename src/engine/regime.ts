/**
 * Laminar or turbulent? 'auto' decides from the Reynolds number and says why;
 * turbulent flow is solved with the k-ω SST model.
 *
 * Plate in a channel: Re over the plate length, turbulent from 5×10⁵.
 * Cover-plate pin fins: Re in the narrowest gaps between pins, with the
 * coolant squeezed through the shorter side of the cavity (the fastest case);
 * staggered pin arrays stay laminar-dominated up to Re ≈ 1000 (Žukauskas).
 * The jet from a port is pipe flow, turbulent above Re ≈ 2300; it decides the
 * flow near the port and much of the pressure drop, so it also selects SST.
 * SST has no transition model: in laminar parts of the same coolant (slow flow
 * between pins) it keeps the turbulent viscosity small; on the synthetic plate
 * at 0.1 L/min, SST moved surface temperatures by 0.1–0.2 % against laminar.
 * Lid stack in air: forced air, Re over the cover length (turbulent from 5×10⁵); still air,
 * natural convection, laminar while Ra over the cover stays below 10⁹.
 */
import type { Condition, FluidMaterial, SimulationSpec } from "../spec/schema.ts";
import type { LayerResult } from "./cad/worker.ts";
import { hasFluidRegion } from "./solver.ts";
import { fluidProps, type FluidProps } from "./templates/materials.ts";

/** Turbulence entering through the inlets: mean velocity (m/s) and length scale (m) for k and ω. */
export interface InletTurbulence {
	velocity: number;
	lengthScale: number;
}

export interface RegimeReport {
	regime: "laminar" | "turbulent" | "unchecked";
	/** Solve with k-ω SST: 'turbulent' in the spec, or 'auto' with a turbulent Reynolds number. */
	turbulenceModel: boolean;
	inlet?: InletTurbulence;
	reynolds: Array<{ where: string; value: number }>;
	notes: string[];
	/** Set when the run must not go ahead (unused since SST: kept for callers). */
	refusal?: string;
}

const round = (x: number) => Number(x.toPrecision(3));

/** Volumetric flow (m³/s) of an inlet, given an opening area for velocity inlets. */
export function flowRate(c: Extract<Condition, { kind: "inlet" }>, p: FluidProps, areaM2: number): number {
	switch (c.flow.kind) {
		case "volumetric":
			return c.flow.litersPerMin / 60000;
		case "mass":
			return c.flow.kgPerS / p.rho;
		case "velocity":
			return c.flow.mPerS * areaM2;
	}
}

export function flowRegime(spec: SimulationSpec, layer?: LayerResult): RegimeReport {
	const report: RegimeReport = { regime: "unchecked", turbulenceModel: false, reynolds: [], notes: [] };
	const g = spec.geometry;
	const fd = spec.fluidDomain;
	const inletState = spec.boundaries.find(b => b.condition.kind === "inlet")?.condition;
	const referenceC = inletState?.kind === "inlet" ? inletState.temperatureC : spec.physics.initialTemperatureC;
	let portTurbulent = false;
	if (Object.values(spec.materials).some(m => m.kind === "fluid" && m.temperatureDependent)) report.notes.push(`Flow-regime estimates use inlet properties at ${referenceC} °C; the solver updates fluid properties with local temperature.`);
	if (!hasFluidRegion(spec)) return report;

	if (g.kind === "lidStack" && fd?.kind === "enclosure") {
		const p = fluidProps(spec.materials[fd.material] as FluidMaterial, referenceC);
		const L = Math.max(g.lid.xMm, g.lid.yMm) / 1000;
		const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")?.condition;
		if (inlet?.kind === "inlet") {
			if (inlet.flow.kind === "velocity") {
				const Re = (p.rho * inlet.flow.mPerS * L) / p.mu;
				report.reynolds.push({ where: "over the cover", value: round(Re) });
				report.regime = Re < 5e5 ? "laminar" : "turbulent";
				report.inlet = { velocity: inlet.flow.mPerS, lengthScale: 0.07 * L };
			}
		} else {
			// Natural convection. The temperature rise is not known yet: a typical h of 7 W/m²K over the parts.
			const area = (2 * g.lid.xMm * g.lid.yMm + 2 * (g.lid.xMm + g.lid.yMm) * g.lid.thicknessMm) * 1e-6;
			const P = spec.heatSources.reduce((s, h) => s + h.powerW, 0);
			const dT = P / (7 * area);
			const T = 298.15;
			const Ra = (9.81 * dT * L ** 3 * p.rho * p.rho * p.cp) / (T * p.mu * p.k);
			report.regime = Ra < 1e9 ? "laminar" : "turbulent";
			report.notes.push(`Natural convection: with a rise of roughly ${round(dT)} K the Rayleigh number over the cover is about ${round(Ra)}, ${Ra < 1e9 ? "laminar (turbulence starts near 10⁹)" : "turbulent"}.`);
			if (report.regime === "laminar" && spec.physics.flowRegime === "auto") return report;
		}
	}

	if (g.kind === "plateInChannel") {
		const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")?.condition;
		if (inlet?.kind === "inlet" && inlet.flow.kind === "velocity") {
			const p = fluidProps(spec.materials[g.fluid.material] as FluidMaterial, inlet.temperatureC);
			const Re = (p.rho * inlet.flow.mPerS * g.plate.lengthMm * 1e-3) / p.mu;
			report.reynolds.push({ where: "over the plate length", value: round(Re) });
			report.regime = Re < 5e5 ? "laminar" : "turbulent";
			// Eddies at the inlet scale with the channel: 7 % of its hydraulic diameter (two heights for a half channel).
			report.inlet = { velocity: inlet.flow.mPerS, lengthScale: 0.07 * 4 * g.channelHeightMm * 1e-3 };
		}
	} else if (fd?.kind === "internalChannels") {
		// Drilled or brazed channels: pipe flow at the port diameter (the channels usually match it).
		let fastest: InletTurbulence | undefined;
		let any = false;
		for (const b of spec.boundaries) {
			if (b.where.kind !== "port" || b.condition.kind !== "inlet") continue;
			const port = fd.ports.find((x) => x.id === (b.where as { id: string }).id);
			if (!port) continue;
			const D = port.diameterMm / 1000;
			const A = (Math.PI * D * D) / 4;
			const props = fluidProps(spec.materials[fd.material] as FluidMaterial, b.condition.temperatureC);
			const V = flowRate(b.condition, props, A) / A;
			const Re = (props.rho * V * D) / props.mu;
			any = true;
			report.reynolds.push({ where: `in port '${port.id}' (${port.diameterMm} mm, pipe flow)`, value: round(Re) });
			if (!fastest || V > fastest.velocity) fastest = { velocity: V, lengthScale: 0.07 * D };
			if (Re > 2300) portTurbulent = true;
			else if (Re > 1800) report.notes.push(`Pipe flow at '${port.id}' (Re ≈ ${round(Re)}) is near transition; bends and junctions in the channels can trip it.`);
		}
		report.inlet = fastest;
		if (any) report.regime = portTurbulent ? "turbulent" : "laminar";
	} else if (fd?.kind === "coverPlate" && layer) {
		const p = fluidProps(spec.materials[fd.material] as FluidMaterial, referenceC);
		let total = 0;
		let fastest: InletTurbulence | undefined;
		for (const b of spec.boundaries) {
			if (b.where.kind !== "port" || b.condition.kind !== "inlet") continue;
			const port = fd.ports.find((x) => x.id === (b.where as { id: string }).id);
			if (!port) continue;
			const D = port.diameterMm / 1000;
			const A = (Math.PI * D * D) / 4;
			const inletProps = fluidProps(spec.materials[fd.material] as FluidMaterial, b.condition.temperatureC);
			const Q = flowRate(b.condition, inletProps, A);
			total += Q;
			const V = Q / A;
			const Re = (inletProps.rho * V * D) / inletProps.mu;
			report.reynolds.push({ where: `in port '${port.id}' (${port.diameterMm} mm)`, value: round(Re) });
			if (!fastest || V > fastest.velocity) fastest = { velocity: V, lengthScale: 0.07 * D };
			if (Re > 2300) {
				portTurbulent = true;
				report.notes.push(`The coolant enters through '${port.id}' as a turbulent jet (Re ≈ ${round(Re)}).`);
			} else if (Re > 1500) {
				report.notes.push(`The jet from '${port.id}' (Re ≈ ${round(Re)}) is close to becoming unsteady; if a laminar run does not settle, use a wider port or a lower flow.`);
			}
		}
		report.inlet = fastest;
		const w = Math.min(layer.outline.max[0] - layer.outline.min[0], layer.outline.max[1] - layer.outline.min[1]);
		const open = 1 - layer.pinArea / layer.cavityArea;
		const gap = layer.minGap ?? layer.height;
		if (total > 0) {
			const u = total / (layer.height * w * open);
			const Re = (p.rho * u * gap) / p.mu;
			report.reynolds.push({ where: `between the pins (gap ${round(gap * 1000)} mm)`, value: round(Re) });
			report.regime = Re < 1000 && !portTurbulent ? "laminar" : "turbulent";
		}
	}

	const forced = spec.physics.flowRegime;
	const listed = report.reynolds.map((r) => `Re ≈ ${r.value} ${r.where}`).join("; ");
	if (forced === "turbulent") {
		report.turbulenceModel = true;
		report.notes.push(`Turbulent flow (k-ω SST), as set in the spec${listed ? `: ${listed}` : ""}.`);
		if (report.regime === "laminar") report.notes.push("The Reynolds numbers point to laminar flow; SST without a transition model may over-predict mixing there.");
	} else if (forced === "laminar") {
		report.notes.push(`Laminar flow, as set in the spec${listed ? `: ${listed}` : ""}.`);
		if (report.regime === "turbulent") report.notes.push("The Reynolds numbers point to turbulence; laminar results under-predict mixing, heat transfer near the jets and the pressure drop. Set flowRegime to 'auto' or 'turbulent' to use k-ω SST.");
	} else if (report.regime === "turbulent") {
		report.turbulenceModel = true;
		report.notes.push(`Turbulent flow, solved with the k-ω SST model: ${listed}.`);
		if (portTurbulent && layer) {
			report.notes.push("Between the pins the flow is slower and near-laminar. SST has no transition model, but there its eddy viscosity stays small: on a test plate, solving a laminar flow with SST changed surface temperatures by 0.1–0.2 % and the pressure drop not at all.");
		}
	} else if (report.regime === "laminar") {
		report.notes.push(`Laminar flow: ${listed}.`);
	} else {
		report.notes.push("The flow regime could not be checked for this geometry; it is solved as laminar. Check that the Reynolds number is low (slow flow, narrow passages), or set flowRegime to 'turbulent'.");
	}
	return report;
}
