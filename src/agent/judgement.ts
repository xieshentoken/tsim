/**
 * The agent's judgement as explicit, testable rules (roadmap phase 6): what the setup, the mesh
 * and the checks should be for the question in the plan. advise_setup returns these with their
 * reasons; the agent decides with the user and records the decision. Each rule reads only the
 * draft and the plan, so scripted scenarios can grade the advice (scripts/checks/judgement.ts).
 */
import type { AnalysisPlan } from "../workflow/analysis-plan.ts";
import { planEvidence } from "../workflow/analysis-plan.ts";

export interface Advice {
	id: string;
	area: "plan" | "physics" | "mesh" | "evidence";
	level: "required" | "recommended" | "consider";
	advice: string;
	why: string;
	/** A spec change that would follow the advice (for update_spec, after the user agrees). */
	change?: { path: string; value: unknown };
}

type Draft = Record<string, any>;

const FLUID_TARGETS = new Set(["pressureDropPa", "hEffWm2K", "maxSurfaceC", "avgSurfaceC", "coolantRiseK", "spreadK"]);
const TIME_WORDS = /\b(pulse|pulsed|warm[- ]?up|cool[- ]?down|transient|over time|duty[- ]cycle|start[- ]?up|time to|seconds?|minutes?|ramp)\b|瞬态|脉冲|升温过程|冷却过程|随时间/i;

export function setupFacts(d: Draft) {
	const g = d.geometry ?? {};
	const bodies: Array<{ role?: string }> = g.kind === "cad" ? g.bodies ?? [] : [];
	const boundaries: Array<{ condition?: { kind?: string } }> = d.boundaries ?? [];
	const hasFluid = !!d.fluidDomain || bodies.some((b) => b.role === "fluid") || g.kind === "plateInChannel";
	const forced = g.kind === "plateInChannel" || boundaries.some((b) => b.condition?.kind === "inlet");
	const solids = g.kind === "cad" ? bodies.filter((b) => b.role === "solid").length : g.kind === "layeredStack" ? (g.layers ?? []).length : g.kind === "lidStack" ? 3 : 1;
	return {
		kind: g.kind as string | undefined,
		hasFluid,
		forced,
		natural: hasFluid && !forced && g.kind !== "lidStack",
		solids,
		gravityOn: d.physics?.gravity?.kind === "on",
		radiation: d.physics?.radiation as string | undefined,
		flowRegime: d.physics?.flowRegime as string | undefined,
		transient: d.physics?.time?.kind === "transient",
		mesh: (d.mesh ?? {}) as { mesher?: string; resolution?: string; boundaryLayers?: boolean },
		contacts: ((d.interfaces ?? []) as Array<{ resistance?: { kind?: string } }>).filter((i) => i.resistance).length,
		probesMeasured: ((d.outputs?.probes ?? []) as Array<{ measuredC?: number }>).filter((p) => p.measuredC !== undefined).length,
		inferred: ((d.assumptions ?? []) as Array<{ path: string; source: string }>).filter((a) => a.source !== "user" && /^\/(materials|interfaces|heatSources|boundaries)\//.test(a.path)).map((a) => a.path),
	};
}

/** Advice for the draft (complete or not) under the plan. Ordered: required first. */
export function adviseSetup(draft: Draft, plan?: AnalysisPlan, extra: { boxShaped?: boolean } = {}): Advice[] {
	const f = setupFacts(draft);
	const out: Advice[] = [];
	const add = (a: Advice) => out.push(a);
	const targets = plan?.targets ?? [];
	const limits = targets.some((t) => t.max !== undefined || t.min !== undefined);

	if (!plan) add({ id: "plan-missing", area: "plan", level: "recommended", advice: "Agree an analysis plan first: the question, the target quantities with their limits or accuracy, and the evidence needed (set_analysis_plan).", why: "Without it the setup, the mesh and the checks cannot be judged against what the user needs." });

	// Physics.
	if (f.natural && !f.gravityOn) add({ id: "natural-convection-gravity", area: "physics", level: "required", advice: "Turn gravity on: the gas or liquid only moves by buoyancy here.", why: "No inlet drives the flow; without gravity the fluid stays still and only conducts, which overestimates temperatures badly.", change: { path: "/physics/gravity", value: { kind: "on", directionDown: [0, 0, -1] } } });
	if (f.natural && f.radiation === "none") add({ id: "radiation-natural-convection", area: "physics", level: "recommended", advice: "Consider radiation (physics.radiation 'fvDOM', emissivity per solid).", why: "In natural convection radiation often carries 20–50 % of the heat; leaving it out errs on the hot side." });
	if (f.forced && f.flowRegime === "laminar") add({ id: "laminar-forced", area: "physics", level: "consider", advice: "Use flowRegime 'auto' unless the user knows the flow is laminar.", why: "'auto' picks laminar or k-ω SST from the Reynolds number and reports it; a forced laminar model under-predicts heat transfer in turbulent flow." });
	if (plan && !f.transient && TIME_WORDS.test(plan.question)) add({ id: "transient-question", area: "physics", level: "recommended", advice: "The question is about time (a pulse, a warm-up, a duty cycle): use a transient run (physics.time transient, heat sources with a power profile).", why: "A steady run gives only the end state; peaks during a pulse or the time to a temperature need the transient." });
	if (f.solids >= 2 && f.contacts === 0 && draft.scale !== "microstructure" && targets.some((t) => /C$|KW$|Kmm2W$/.test(t.quantity))) add({ id: "contact-resistance", area: "physics", level: "consider", advice: "Ask how the parts are joined; a pressed or screwed joint needs a contact resistance (about 1e-5–1e-4 m²K/W), soldered or bonded ones much less.", why: "Perfect contact between every part is the most optimistic assumption for the temperatures." });

	// Mesh.
	const tight = targets.filter((t) => t.accuracy && ((t.accuracy.rel !== undefined && t.accuracy.rel <= 1) || (t.accuracy.abs !== undefined && /C$/.test(t.quantity) && t.accuracy.abs <= 0.5)));
	if (tight.length && f.mesh.resolution === "coarse") add({ id: "resolution-for-accuracy", area: "mesh", level: "recommended", advice: "Start from the medium resolution.", why: `${tight.map((t) => t.quantity).join(", ")} must be accurate to about 1 % or 0.5 K; a coarse mesh rarely is, and the mesh study would have to refine past it.`, change: { path: "/mesh/resolution", value: "medium" } });
	if (f.hasFluid && f.forced && !f.mesh.boundaryLayers && !["extruded", "extrudedHex"].includes(f.mesh.mesher ?? "") && (!plan || targets.some((t) => FLUID_TARGETS.has(t.quantity)))) add({ id: "boundary-layers", area: "mesh", level: "recommended", advice: "Grade the cells next to the coolant walls (mesh.boundaryLayers true).", why: "Wall heat transfer and pressure drop depend on the near-wall cells; uniform tetrahedra under-resolve them.", change: { path: "/mesh/boundaryLayers", value: true } });
	if (extra.boxShaped && f.mesh.mesher === "gmsh") add({ id: "hex-grid", area: "mesh", level: "recommended", advice: "Use mesher 'auto': every body is box-shaped, so the exact hexahedral grid applies.", why: "Hexahedra aligned with the faces are exact for layered conduction and need far fewer cells than tetrahedra.", change: { path: "/mesh/mesher", value: "auto" } });

	// Evidence.
	if (plan) {
		for (const need of planEvidence(plan)) {
			if (need.kind === "meshStudy") add({ id: "mesh-study", area: "evidence", level: "required", advice: "Run mesh_study on the confirmed setup before the numbers are reported.", why: need.why });
			if (need.kind === "uncertainty") add({ id: "uncertainty-study", area: "evidence", level: need.required ? "required" : "consider", advice: `Run uncertainty_study over the uncertain inputs${f.inferred.length ? ` (values not given by the user: ${f.inferred.slice(0, 6).join(", ")})` : ""}.`, why: need.why });
			if (need.kind === "validation") add({ id: "validation", area: "evidence", level: "required", advice: "Read the sensors after the run (read_sensors) with the measured values.", why: need.why });
		}
		if (f.probesMeasured && !plan.evidence.validation) add({ id: "validation-available", area: "plan", level: "recommended", advice: "Measured sensor values exist: add a validation criterion to the plan (evidence.validation.maxRmsK, e.g. the thermocouples' uncertainty).", why: "Agreement with measurements is the strongest evidence a setup is right." });
		if (limits && plan.evidence.uncertainty === "no" && f.inferred.length) add({ id: "inferred-inputs", area: "evidence", level: "consider", advice: `Inputs the user did not give (${f.inferred.slice(0, 6).join(", ")}) move the result; an uncertainty study shows by how much.`, why: "A limit passed with assumed inputs is only as safe as the assumptions." });
	}
	const rank = { required: 0, recommended: 1, consider: 2 };
	return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

export function adviceText(advice: Advice[]): string {
	if (!advice.length) return "No advice: the setup matches the plan's needs as far as these rules see.";
	return advice.map((a) => `[${a.level}] ${a.id}: ${a.advice} Why: ${a.why}${a.change ? ` (change ${a.change.path} → ${JSON.stringify(a.change.value)})` : ""}`).join("\n");
}
