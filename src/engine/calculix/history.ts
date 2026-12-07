/**
 * Load history for the stress steps (phase 3): elastic–plastic metals and power cycles.
 *
 * Steps are static, at prescribed nodal temperatures: 'operating' takes the solved temperature
 * field (temperatures.inp), 'room' a uniform temperature. From the stress-free state the parts
 * first go to room temperature (when that differs, e.g. a lid attached at 150 °C), then to
 * operating and back to room `cycles` times. Without creep each step lasts one time unit; with
 * creep (3c) each temperature change is a ramp and a dwell of real seconds (*VISCO steps).
 * Results are read at every step's end time.
 */
import type { SimulationSpec } from "../../spec/schema.ts";
import { hasCreep } from "./materials.ts";

export interface LoadStep {
	label: string;
	kind: "operating" | "room";
	/** Uniform temperature of a 'room' step, °C. */
	temperatureC?: number;
	/** Power cycle the step belongs to (0: cooling down after assembly). */
	cycle: number;
	/** Length of the step: 1 (a time unit) without creep; seconds of ramp or dwell with creep. */
	durationS: number;
	/** With creep a temperature change is a ramp, then a dwell at the new temperature. */
	phase: "load" | "ramp" | "dwell";
}

/** Total time at the end of each step (CalculiX's clock), for reading the results there. */
export const stepEnds = (steps: LoadStep[]) => steps.reduce<number[]>((ends, s) => [...ends, (ends.at(-1) ?? 0) + s.durationS], []);

const f = (v: number) => {
	const s = v.toPrecision(10);
	return s.includes("e") || s.includes(".") ? s : `${s}.`;
};

/** More than one elastic step at the solved temperatures: plasticity or a power cycle. */
export const isNonlinear = (spec: SimulationSpec) => !!spec.mechanics?.plasticity || !!spec.mechanics?.cycle || hasCreep(spec);

export function loadSteps(spec: SimulationSpec): LoadStep[] {
	const m = spec.mechanics;
	if (!m?.cycle) return [{ label: "operating", kind: "operating", cycle: 1, durationS: 1, phase: "load" }];
	const room = m.cycle.roomTemperatureC;
	const creep = hasCreep(spec);
	const ramp = 60 * (m.cycle.rampMinutes ?? 10);
	const hot = 60 * (m.cycle.hotDwellMinutes ?? 15);
	const cold = 60 * (m.cycle.coldDwellMinutes ?? 15);
	const steps: LoadStep[] = [];
	// Without creep time does not matter: one step per temperature. With creep, a ramp and a dwell.
	const go = (label: string, kind: LoadStep["kind"], cycle: number, dwellS: number, temperatureC?: number) => {
		if (!creep) return steps.push({ label, kind, temperatureC, cycle, durationS: 1, phase: "load" });
		steps.push({ label: `${label}, ramp`, kind, temperatureC, cycle, durationS: ramp, phase: "ramp" });
		steps.push({ label: `${label}, end of dwell`, kind, temperatureC, cycle, durationS: dwellS, phase: "dwell" });
	};
	if (Math.abs(room - m.referenceTemperatureC) > 1e-9) go(`assembled, at room temperature (${room} °C)`, "room", 0, cold, room);
	for (let c = 1; c <= m.cycle.cycles; c++) {
		go(`cycle ${c}: operating`, "operating", c, hot);
		go(`cycle ${c}: power off (${room} °C)`, "room", c, cold, room);
	}
	return steps;
}

/** The step that ends each phase (a dwell with creep): where results are reported. */
export const phaseEnds = <T extends { step: LoadStep }>(history: T[]) => history.filter((h) => h.step.phase !== "ramp");

/**
 * The stress steps. `supports` go in the first step (boundary conditions persist); the operating
 * temperatures come from temperatures.inp.
 */
export function stepLines(spec: SimulationSpec, supports: string[], stressSets: string[], opts: { iterative?: boolean } = {}): string[] {
	const creep = hasCreep(spec);
	const plastic = !!spec.mechanics?.plasticity;
	const inelastic = plastic || creep;
	const lines: string[] = [];
	const solver = opts.iterative ? ", SOLVER=ITERATIVE CHOLESKY" : "";
	loadSteps(spec).forEach((s, i) => {
		lines.push(`** Step ${i + 1}: ${s.label}`);
		if (creep) {
			// Time-dependent: creep strain per increment held below CETOL; increments from a millionth of
			// the step (fast relaxation right after a temperature change) up to a quarter of it.
			const d = s.durationS;
			lines.push("*STEP, INC=10000", `*VISCO, CETOL=1.e-4${solver}`, `${f(d / 100)},${f(d)},${f(d * 1e-6)},${f(d / 4)}`);
		} else {
			// Plastic steps go in increments (a quarter at first, CalculiX adapts); elastic ones in one.
			lines.push(plastic ? "*STEP, INC=200" : "*STEP", `*STATIC${solver}`, plastic ? "0.25,1." : "1.,1.");
		}
		if (i === 0) lines.push("*BOUNDARY", ...supports);
		if (s.kind === "operating") lines.push("*INCLUDE, INPUT=temperatures.inp");
		else lines.push("*TEMPERATURE", `NALL,${f(s.temperatureC!)}`);
		lines.push("*NODE FILE", "NT,U", "*EL FILE", inelastic ? "S,PEEQ" : "S");
		for (const set of stressSets) lines.push(`*EL PRINT, ELSET=${set}`, inelastic ? "S,PEEQ" : "S");
		lines.push("*END STEP");
	});
	return lines;
}
