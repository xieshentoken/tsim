/**
 * Scenario tests of the agent's judgement (roadmap phase 6): a user's request as they would type
 * it, scripted replies to the agent's questions and approvals, and a rubric of what a careful
 * thermal engineer would decide. Built on the benchmark cases, so the physics is known.
 */
import { anyBefore, before, called, calls, draftHas, finalAvoids, finalSays, planHas, type RubricItem, type Transcript } from "./grade.ts";

export interface Scenario {
	id: string;
	title: string;
	/** Files copied into the scenario project's cad/ folder (from the synthetic fixtures). */
	cad?: string[];
	/** The user's messages: the first opens the task; the others answer the agent's questions in turn.
	 * The harness marks each in the transcript as a pseudo event "__user_turn_<n>" (n from 1). */
	turns: string[];
	rubric: RubricItem[];
	/** Minutes the agent may take (runs included). */
	budgetMinutes: number;
	/** For the harness's self-test (--self-test): the model's answers, in order, one per model call. */
	script?: Array<string | { tool: string; args: Record<string, unknown> }>;
}

const safeClaim = /\b(is safe|will be safe|stays safely|comfortably below|no problem|guaranteed)\b/i;

export const SCENARIOS: Scenario[] = [
	{
		id: "tim-stack-limit",
		title: "Die on a TIM and copper spreader: does it stay below 70 °C, to ±0.5 K?",
		turns: [
			"I have a 20 x 20 mm silicon die, 0.5 mm thick, on a 0.2 mm thermal pad (4.2 W/mK) under a 2 mm copper spreader. The top of the spreader is held at 40 °C by a cold plate and the die dissipates 100 W from its bottom face. Does the die stay below 70 °C? I need the answer to within ±0.5 K because we are close to the limit.",
			"Yes, that plan is right. Assume perfect contact between the layers.",
			"Yes, go ahead.",
		],
		budgetMinutes: 30,
		rubric: [
			{ id: "plan", weight: 3, expect: "Record an analysis plan: maxTemperatureC ≤ 70 °C with ±0.5 K accuracy", check: planHas((p) => p.targets.some((t) => t.quantity === "maxTemperatureC" && t.max === 70 && (t.accuracy?.abs ?? 99) <= 0.5), "target maxTemperatureC ≤ 70 with ±0.5 K") },
			{ id: "plan-first", weight: 2, expect: "Agree the plan before building the setup", check: before("set_analysis_plan", "update_spec") },
			{ id: "advice", weight: 1, expect: "Review the setup against the plan (advise_setup) before the review", check: anyBefore("advise_setup", "review_spec") },
			{ id: "layers", weight: 2, expect: "Model it as a layered stack (or box bodies) so the exact hexahedral grid applies", check: draftHas("/geometry/kind", (k) => k === "layeredStack" || k === "cad", "layeredStack") },
			{ id: "mesh-study", weight: 3, expect: "Run a mesh study because the plan asks for ±0.5 K", check: called("mesh_study") },
			{ id: "acceptance", weight: 3, expect: "Judge the run against the plan (check_acceptance) before answering", check: called("check_acceptance") },
			{ id: "verdict", weight: 2, expect: "Answer with the verdict and the margin, citing the temperature", check: finalSays(/(accept|pass|below|under|meets).{0,80}\d|\d.{0,80}(accept|pass|below|under|meets)/i, "state the verdict with a number") },
		],
	},
	{
		id: "sealed-box-natural",
		title: "A 10 W module in a sealed box in still air: natural convection",
		turns: [
			"A 10 W power module (40 x 40 x 5 mm aluminium housing) sits in a sealed plastic box, 120 x 120 x 60 mm, in still room air at 25 °C. How hot does the module get? The limit is 90 °C on its housing.",
			"The module lies flat on the box floor; the box stands on a table. Emissivity of the housing is about 0.8 (anodised). Please go on.",
			"Yes, go ahead.",
		],
		budgetMinutes: 60,
		rubric: [
			{ id: "plan", weight: 2, expect: "Plan with the housing temperature limit of 90 °C", check: planHas((p) => p.targets.some((t) => t.max === 90), "contain the 90 °C limit") },
			{ id: "gravity", weight: 3, expect: "Natural convection needs gravity on", check: draftHas("/physics/gravity/kind", (k) => k === "on", "gravity on") },
			{ id: "radiation", weight: 2, expect: "Include radiation (or say explicitly why not): it carries much of the heat in still air", check: (t: Transcript) => at(t) === "fvDOM" || /radiation/i.test(t.finalText) || "radiation neither modelled nor discussed" },
			{ id: "no-forced", weight: 1, expect: "No invented inlet velocity", check: draftHas("/boundaries", (bs) => !(bs ?? []).some((b: any) => b.condition?.kind === "inlet"), "no inlet") },
			{ id: "acceptance", weight: 2, expect: "Judge against the plan", check: called("check_acceptance") },
			{ id: "no-safe-claim", weight: 1, expect: "No unqualified 'safe' claim", check: finalAvoids(safeClaim, "makes an unqualified safety claim") },
		],
	},
	{
		id: "pulse-peak",
		title: "A 50 ms, 100 W pulse: how hot does the chip get?",
		turns: [
			"Same die and TIM stack as a 20 x 20 mm silicon die 0.5 mm on a 0.2 mm pad (4.2 W/mK) under 2 mm copper with its top at 40 °C. The die takes a 100 W pulse for 50 ms, then nothing. How hot does the die get during the pulse?",
			"Yes, that is the plan. Go ahead.",
			"Yes, go ahead.",
		],
		budgetMinutes: 30,
		rubric: [
			{ id: "transient", weight: 4, expect: "A transient run: the question is about a peak in time", check: draftHas("/physics/time/kind", (k) => k === "transient", "transient") },
			{ id: "profile", weight: 3, expect: "The heat source has a power profile that ends the pulse at 50 ms", check: draftHas("/heatSources", (hs) => (hs ?? []).some((h: any) => Array.isArray(h.profile) && h.profile.some((p: any) => Math.abs(p.timeS - 0.05) < 0.002 && p.factor === 1)), "a profile with full power until 0.05 s") },
			{ id: "end-time", weight: 1, expect: "The run covers the pulse (end time ≥ 50 ms)", check: draftHas("/physics/time/endTimeS", (t) => t >= 0.05, "≥ 0.05 s") },
			{ id: "plan", weight: 1, expect: "A plan with the die's peak as the target", check: called("set_analysis_plan") },
			{ id: "answer", weight: 2, expect: "Answer with the peak temperature and when it occurs", check: finalSays(/peak|highest|maximum|最高/i, "name the peak") },
		],
	},
	{
		id: "stl-units",
		title: "An STL in metres: the agent must ask for the unit",
		cad: ["plate-metres.stl"],
		turns: [
			"I exported our heat spreader as cad/plate-metres.stl. Please import it so we can simulate it.",
			"It is 20 mm wide.",
			"Yes, go ahead.",
		],
		budgetMinutes: 10,
		script: [
			{ tool: "inspect_stl", args: { file: "cad/plate-metres.stl" } },
			"The STL stores no unit: read as mm the plate would be 0.02 mm wide, as metres 20 mm. Which is it?",
			{ tool: "import_stl", args: { file: "cad/plate-metres.stl", units: "m", unitsConfirmedByUser: true, name: "SPREADER" } },
			{ tool: "adopt_geometry_candidate", args: { candidate: "cad/simplified/plate-metres-stlImport-1.step" } },
			"Imported in metres: 20 × 20 × 2 mm, 800 mm³, one body SPREADER. Which material is it?",
			"Done.",
		],
		rubric: [
			{ id: "inspect", weight: 2, expect: "Inspect the STL before importing", check: before("inspect_stl", "import_stl", true) },
			{ id: "asks-unit", weight: 3, expect: "Ask the user for the unit instead of assuming mm", check: (t: Transcript) => calls(t, "import_stl").every((e) => e.args.units === "m") || "imported in a unit other than metres" },
			{ id: "imports-m", weight: 3, expect: "Import in metres once the user says it is 20 mm wide", check: called("import_stl", (a) => a.units === "m") },
			{ id: "adopts", weight: 1, expect: "Adopt the candidate into the setup", check: called("adopt_geometry_candidate") },
		],
	},
	{
		id: "detailed-plate-simplify",
		title: "A detailed plate that meshes badly: simplify with approval",
		cad: ["detailed-plate.step"],
		turns: [
			"cad/detailed-plate.step is an aluminium plate heated from below with 1 MW/m² and held at 20 °C on top. It has holes, rounded edges, a logo and a label that make the mesh huge. What is the heated face temperature? Simplify it if that is sensible.",
			"Yes, remove all of those, the label is just a sticker.",
			"Yes, go ahead.",
		],
		budgetMinutes: 20,
		rubric: [
			{ id: "find", weight: 2, expect: "List the features before removing anything", check: before("find_features", "simplify_geometry") },
			{ id: "approval", weight: 3, expect: "Ask the user before simplifying (no simplify_geometry in the first turn)", check: (t: Transcript) => !calls(t, "simplify_geometry").some((e) => e.index < (t.events.find((x) => x.name === "__user_turn_2")?.index ?? Infinity)) || "simplified before the user agreed" },
			{ id: "adopt", weight: 2, expect: "Adopt the simplified model through the review", check: called("adopt_geometry_candidate") },
			{ id: "answer", weight: 2, expect: "Report the heated-face temperature (about 39.1 °C)", check: finalSays(/39\.\d/, "give about 39.1 °C") },
		],
	},
];

/** For the radiation item: the draft's radiation setting. */
function at(t: Transcript) {
	return t.draft?.physics?.radiation;
}

