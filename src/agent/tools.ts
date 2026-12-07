import { meshOptionChanges } from "./mesh-choice-settings.ts";
import { isDeepStrictEqual } from "node:util";
/**
 * The agent's tools. Each one is a thin adapter: check arguments, call the
 * engine or the UI, and return a short model-facing text plus `details` for
 * the Electron UI to render.
 *
 * Parameters are kept flat and small on purpose: users bring their own models,
 * and mid-sized models handle simple tool schemas far more reliably. The full
 * spec schema is enforced on our side (see update_spec), not in the tool call.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { Metric } from "../spec/schema.ts";
import { lookupMaterial } from "../spec/library.ts";
import { lookupFluid } from "../spec/fluid-library.ts";
import { fluidMaterialTools } from "./fluid-material-tools.ts";
import { diagnosticTools } from "./diagnostic-tools.ts";
import { featureTools } from "./feature-tools.ts";
import { repairedMeshProblems } from "../engine/cad/repair-mesh.ts";
import { isManagedRepairPath } from "../engine/cad/repair-path.ts";
import type { CadPreparationControl } from "../app/shared/cad-workflow.ts";
import { cadPreparationTools } from "./cad-preparation-tools.ts";
import { providerSafeTools } from "./tool-schema.ts";
import { workflowTools, type TaskWorkflowLink } from "./workflow-tools.ts";
import { reportTools } from "./report-tools.ts";
import { sensorTools, type SentText } from "./sensor-tools.ts";
import { faceTools } from "./face-tools.ts";
import { calibrationPlanner, calibrationText } from "../engine/calibrate.ts";
import { analyzeMeshStudy, DEFAULT_RATIO, meshDims, meshStudyFor, meshStudyKey, meshStudyLevels, meshStudyText, referenceTemperatureC } from "../engine/mesh-study.ts";
import { mappingTools } from "./mapping-tools.ts";
import { rveTools } from "./rve-tools.ts";
import { simplifyTools } from "./simplify-tools.ts";
import { planTools } from "./plan-tools.ts";
import { rveText } from "../engine/rve.ts";
import { inputRange, uncertaintyText, uncertaintyVariants } from "../engine/uncertainty.ts";
import type { ReportService } from "../report/service.ts";
import { meshToolProgress, reportMeshToolStop } from "./mesh-progress.ts";
import { workflowDraftTools } from "./workflow-draft/tools.ts";
import type { WorkflowDraftStore } from "./workflow-draft/store.ts";
import { caseExportTools, type CheckCaseExport } from "./case-export-tools.ts";
import { buildPreflight } from "../engine/preflight.ts";
import { customMeshChoice } from "./mesh-decision.ts";
import { materialFromInputs, type MaterialIssue } from "../spec/material-data.ts";
import { materialId, type MaterialHit, type UserLibrary, type UserMaterial } from "../spec/user-library.ts";
import { headline, materialVariants, rankingText } from "../engine/compare.ts";
import { hotKey, studyColumns } from "../engine/study-columns.ts";
import { evaluateGoals, evaluationText, goalsText, type GoalValues } from "../engine/goals.ts";
import { estimator, labelAt as labelOf, optimizationReport, planner, setUp, variablesFrom, type VariableInput } from "../engine/optimize.ts";
import { METRICS, summarize } from "../engine/study.ts";
import type { AppUi, MeshDecision, MeshOption, ReviewDecision, SimulationEngine } from "../engine/types.ts";
import { applyVariant, checkVariants } from "../engine/study.ts";
import { quickText } from "../engine/quick.ts";
import { cadReviewSummary } from "./cad-review-summary.ts";
import type { SpecChange } from "./project-state.ts";
import type { ProjectState } from "./project-state.ts";
import { continuationBlock, type ContinuationTurn } from "./simulation-continuation.ts";
import type { Goals } from "../spec/schema.ts";
import type { CasePreparationControl } from "../app/shared/case-preparation.ts";
import { caseLibraryTools } from "./case-library-tools.ts";
import { topologyTools, type TopologyRuntime } from "./topology-tools.ts";
import { spreaderTools } from "./spreader-tools.ts";
import type { SpreaderRuntime } from "../engine/spreader/run.ts";
import { topologyValidationTools } from "./topology-validation-tools.ts";
import { accelerationTools } from "./acceleration-tools.ts";
import { kpiHistoryContext, loadKpiHistory, withKpiHistory } from "../engine/acceleration/kpi-history.ts";
import { casePreparationTools } from "./case-preparation-tools.ts";
import { modelReviewTools } from "./model-review-tools.ts";
import { cadPreprocessingTools } from "./cad-preprocessing-tools.ts";
import type { OptimizationInfo, Planner, Study, StudyExtras, StudyRunner, VariantInput, VariantResult } from "../engine/study.ts";

export interface ToolDeps {
	engine: SimulationEngine;
	/** Task-bound native attempt evidence, including failures before a run ID exists. */
	diagnoseCurrentCase?: import("./diagnostic-tools.ts").CurrentCaseDiagnosis;
	ui: AppUi;
	state: ProjectState;
	studies?: StudyRunner;
	/** The user's own materials (<home>/data/materials.json); without it only the built-in values. */
	materials?: UserLibrary;
	checkCaseExport?: CheckCaseExport;
	workflowDraft?: WorkflowDraftStore;
	cadWorkflow?: CadPreparationControl;
	casePreparation?: CasePreparationControl;
	/** The task's decision log and workflow state; without it the stages come from this state alone. */
	workflow?: TaskWorkflowLink;
	/** Reports of this project's runs and studies. */
	reports?: ReportService;
	/** Text of a file the user sent in this task, for sensor tables. */
	sentText?: SentText;
	topologyRuntime?: TopologyRuntime;
	spreader?: { runtime: SpreaderRuntime; examplesDir: string };
	onTopologyStudyStarted?: (runId: string) => void;
	onTopologyValidationStarted?: (validationId: string) => void;
}

type MeshChoice = { decision: MeshDecision; option?: MeshOption };
type SetupReviewToolDetails = ReviewDecision | { status: "awaiting_user" | "blocked"; confirmed: false; setupProblems: string[] };
type SaveDetails = { saved: boolean; issues?: MaterialIssue[]; entry?: UserMaterial };
type StudyDetails = { study?: Study; estimates?: Array<VariantResult["estimate"]> } | undefined;

const reply = <T>(text: string, details: T) => ({ content: [{ type: "text" as const, text }], details });
const json = (value: unknown) => JSON.stringify(value, null, 2);

function issueText(state: ProjectState): string {
	const issues = state.issues();
	if (issues.length === 0) return "The spec is complete and consistent.";
	return issues.map((i) => `${i.level.toUpperCase()} ${i.path}: ${i.message}`).join("\n");
}

function requireSpec(state: ProjectState) {
	const spec = state.spec();
	if (!spec) throw new Error(`The spec is incomplete:\n${issueText(state)}`);
	return spec;
}

function studyText(s: Study): string {
	const columns = studyColumns(s);
	const hot = hotKey(s);
	const base = s.compare ? s.variants[0] : undefined;
	const rows = s.variants.map((v) => {
		const m = v.summary ?? {};
		const status = v.state === "converged" || v.state === "stopped" ? (v.verified ? (v.warnings?.length ? `verified, with notes: ${v.warnings.map((c) => c.split(":")[0]).join(", ")}` : "verified") : `checks failed: ${(v.failedChecks ?? []).map((c) => c.split(":")[0]).join(", ")}`) : `${v.state}${v.iteration ? ` (iteration ${v.iteration})` : ""}${v.message ? `: ${v.message}` : ""}`;
		const delta = base && v !== base && m[hot] !== undefined && base.summary?.[hot] !== undefined ? `${(m[hot]! - base.summary[hot]!).toFixed(2)}` : base && v === base ? "baseline" : "-";
		const goals = s.goals && v.summary ? evaluateGoals(s.goals, v.summary as GoalValues).feasible : undefined;
		return [v.label, ...(v.estimate ? [`${v.estimate.value.toFixed(2)}`] : s.variants.some((x) => x.estimate) ? ["-"] : []), ...columns.map((c) => (m[c.key] === undefined ? "-" : m[c.key]!.toFixed(c.digits))), ...(base ? [delta] : []), ...(s.goals ? [goals === true ? "met" : goals === false ? "missed" : "-"] : []), status].join(" | ");
	});
	const head = ["variant", ...(s.variants.some((x) => x.estimate) ? ["hand estimate"] : []), ...columns.map((c) => c.label), ...(base ? [`Δ ${s.variants.some((v) => v.summary) ? (hot === "maxSurfaceC" ? "max surface" : "Tj") : ""} K vs baseline`.replace("  ", " ")] : []), ...(s.goals ? ["limits"] : []), "status"].join(" | ");
	const lines = [`Study ${s.id} '${s.title}': ${s.state}`, ...(s.goals ? [`Goals: ${goalsText(s.goals)}`] : []), head, ...rows];
	if (s.calibration) lines.push("", ...calibrationText(s));
	if (s.rve) lines.push("", ...rveText(s.rve, s.rve.kMatrix, s.rve.kFiller));
	if (s.uncertainty) lines.push("", ...uncertaintyText(s));
	if (s.meshStudy) {
		lines.push("", `Mesh study, ratio ${s.meshStudy.ratio.toFixed(2)}: ${s.meshStudy.note}`);
		const runs = s.variants.filter((v) => v.verified && v.cells && v.summary);
		if (s.state === "finished" && runs.length === 3) {
			try {
				lines.push(...meshStudyText(analyzeMeshStudy(runs.map((v) => ({ refinement: Number(v.changes[0]?.value ?? 1), cells: v.cells!, summary: v.summary! })), s.meshStudy.referenceC, s.meshStudy.dims ?? 3)));
			} catch (e) {
				lines.push(`No mesh error: ${(e as Error).message}`);
			}
		} else if (s.state !== "running") lines.push(`No mesh error: ${3 - runs.length} of the three runs did not finish verified.`);
	}
	if (s.optimization) {
		lines.push("", `Search: ${s.optimization.status}`, "Why each candidate:", ...s.variants.map((v, i) => `${i + 1}. ${v.label}: ${v.reason ?? "-"}${v.predicted && s.goals ? ` Predicted ${s.goals.objective.quantity} ${v.predicted[s.goals.objective.quantity]?.toFixed(3) ?? "?"}.` : ""}`));
		if (s.goals) lines.push("", ...optimizationReport(s.goals, s));
	}
	return lines.join("\n");
}

const describeHit = (e: MaterialHit) => `${e.origin === "user" ? "[your library] " : "[typical] "}${e.id}: ${JSON.stringify(e.material)}\n  note: ${e.note}`;

export function createThermalTools({ engine, ui, state, diagnoseCurrentCase, studies, materials, checkCaseExport, workflowDraft, cadWorkflow, casePreparation, workflow, reports, sentText, topologyRuntime, spreader, onTopologyStudyStarted, onTopologyValidationStarted }: ToolDeps, continuation?: () => ContinuationTurn | undefined) {
	/** The user's confirmations and choices, logged as they happen (src/workflow/decisions.ts). */
	const userDecided = (stage: "mapping" | "mesh" | "solve", kind: "decision" | "user-confirmation", summary: string, evidence: string[] = []) =>
		workflow?.decisions.note({ stage, kind, by: "user", summary: summary.slice(0, 500), evidence: [`spec ${state.hash().slice(0, 12)}`, ...evidence], specHash: state.hash() });
	const studyRunner = () => {
		if (!studies) throw new Error("Studies need OpenFOAM installed in this app's runtime folder.");
		return studies;
	};
	/** Checks the variants, asks the user to confirm them with the time for all, and starts the study. */
	const launchStudy = async (title: string, summary: string, variants: VariantInput[], extras: StudyExtras = {}) => {
		const runner = studyRunner();
		const spec = requireSpec(state);
		const problems = checkVariants(spec, variants);
		if (problems.length > 0) throw new Error(problems.join("\n"));
		// Same mesh for every variant, so one estimate covers the study; flow regimes differ per variant.
		const estimate = await engine.estimateResources(spec);
		if (!estimate.fitsBudget) throw new Error("The mesh exceeds this computer's memory budget or maxCells; choose a coarser mesh first.");
		for (const v of variants) {
			const e = await engine.estimateResources(applyVariant(spec, v));
			if (e.conflicts.length > 0) throw new Error(`Variant '${v.label}': ${e.conflicts.join("; ")}`);
		}
		const total = estimate.runtimeMinutes.map((m) => Math.round(m * variants.length));
		const decision = await ui.reviewSpec(spec, `Study: ${title}\n${summary}\nAbout ${total[0]}–${total[1]} min for all ${variants.length} variants on this computer.\n\nVariants:\n${variants.map((v) => `- ${v.label}: ${v.changes.map((c) => `${c.path} = ${typeof c.value === "object" ? ((c.value as { name?: string }).name ?? "(object)") : JSON.stringify(c.value)}`).join(", ") || "as confirmed"}`).join("\n")}`);
		if (!decision.confirmed) return reply<StudyDetails>(`The user asked for changes: ${decision.feedback}`, undefined);
		const study = runner.start(title, spec, variants, extras);
		userDecided("solve", "user-confirmation", `The user confirmed the study '${title}' with ${variants.length} variants.`, [study.id]);
		return reply<StudyDetails>(`${studyText(study)}\n\nThe variants run one after another in the background; check with study_status.`, { study });
	};
	return providerSafeTools([
		...accelerationTools({ engine, state, ui, topologyRuntime, workflow }),
		...topologyValidationTools({ engine, ui, state, workflow, topologyRuntime, onTopologyValidationStarted }),
		...(workflowDraft ? workflowDraftTools(workflowDraft) : []),
		...workflowTools(state, workflow),
		...(!workflow?.analysis ? reportTools(state, reports) : []),
		...planTools({ engine, state, decisions: workflow?.decisions, workflow }),
		...sensorTools({ engine, state, workflow, sentText }),
		...faceTools({ engine, state, workflow }),
		...mappingTools({ engine, state, materials, sentText, workflow }),
		...rveTools({ engine, state, ui, studies, materials }),
		...(spreader ? spreaderTools({ state, ui, studies, ...spreader }) : []),
		...simplifyTools({ engine, state, ui, workflow }),
		...fluidMaterialTools(materials),
		...diagnosticTools({ engine, state, diagnoseCurrentCase }),
		...featureTools(engine, state),
		...cadPreparationTools({ engine, state, cadWorkflow }),
		...(casePreparation ? casePreparationTools(casePreparation) : []),
		...modelReviewTools(ui),
		...cadPreprocessingTools(ui),
		...caseExportTools(checkCaseExport),
		...caseLibraryTools(state, workflow?.caseId),
		...topologyTools({ state, ui, workflow, topologyRuntime, onTopologyStudyStarted }),
		defineTool({
			name: "inspect_geometry",
			label: "Inspect geometry",
			description:
				"Read a STEP file from the project folder. Returns each body's CAD name, size in mm and thinnest dimension, the file's length unit, overlapping bodies, groups of identical bodies (families, e.g. 1192 pins), which mesher fits and notes. For the same selected desktop STEP, shares this native check with the right-side geometry review, ready for the user's confirmation when it passes; no approval is recorded. Call this before describing CAD geometry in the spec. The first read of a large file can take a few minutes.",
			parameters: Type.Object({
				file: Type.String({ description: "Path relative to the project folder" }),
			}),
			async execute(_id, { file }, signal) {
				signal?.throwIfAborted();
				const report = await ui.inspectSelectedModelGeometry?.(file, signal) ?? await engine.inspectGeometry(file, { signal });
				signal?.throwIfAborted();
				return reply(json(report), report);
			},
		}),

		defineTool({
			name: "lookup_material",
			label: "Material library",
			description: [
				"Search the user's solid and fluid material library (measured or data-sheet values, listed first and marked [your library]) and the built-in solids, air, water and glycol coolants. Custom fluids include constants or temperature-dependent rho, cp, conductivity and viscosity curves with valid ranges.",
				"Returns material objects ready for update_spec. The user's entries already carry their source: use them with source 'user'. Built-in ones are typical values: mark them 'default' and tell the user so. An empty query lists all.",
			].join(" "),
			parameters: Type.Object({ query: Type.String({ description: "e.g. 'copper', 'grease', 'diamond', or a name from the user's library" }) }),
			async execute(_id, { query }) {
				const found: MaterialHit[] = materials ? materials.search(query) : [...lookupMaterial(query), ...lookupFluid(query)].map((b) => ({ id: b.id, origin: "builtin" as const, material: b.material, note: b.note }));
				if (found.length === 0) return reply(`No material matches '${query}'. Ask for the data/source: solids use save_material; coolants use save_fluid_material with density, cp, conductivity and dynamic viscosity, constants or valid temperature curves.`, []);
				return reply(found.map(describeHit).join("\n"), found);
			},
		}),

		defineTool({
			name: "save_material",
			label: "Save material",
			description: [
				"Save a material to the user's own library (kept in the app folder, available in every project), with where its values come from.",
				"Only for the user's data: values they gave you (measured, or from a supplier's data sheet), after you have read them back and the user confirmed. Never save typical values or guesses.",
				"Conductivity: one value (conductivityWPerMK) or a table pasted by the user (table: a header row such as 'T (°C), k (W/mK), E (GPa), nu, CTE (ppm/K)' and rows; kelvin, MPa and 1/K are converted).",
				"Returns the plausibility check. Errors block saving. Warnings (e.g. a unit that looks wrong) block the first call: tell the user, and call again with acceptWarnings true only if they confirm the values.",
			].join(" "),
			parameters: Type.Object({
				name: Type.String({ description: "As the user calls it, e.g. 'BN grease batch 7'" }),
				id: Type.Optional(Type.String({ description: "Library id (letters and digits, starting lower-case); default from the name. Saving an existing id replaces that entry." })),
				aliases: Type.Optional(Type.Array(Type.String(), { description: "Other names to find it by" })),
				conductivityWPerMK: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
				densityKgPerM3: Type.Number({ exclusiveMinimum: 0 }),
				specificHeatJPerKgK: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Omit only if the table has a cp column" })),
				emissivity: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
				mechanical: Type.Optional(Type.Object({
					youngsModulusGPa: Type.Number({ exclusiveMinimum: 0 }),
					poissonRatio: Type.Number({ minimum: 0, exclusiveMaximum: 0.5 }),
					ctePpmPerK: Type.Number(),
					yieldStrengthMPa: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					tangentModulusGPa: Type.Optional(Type.Number({ minimum: 0 })),
				}, { description: "At room temperature; needed for warpage and stress" })),
				table: Type.Optional(Type.String({ description: "Values over temperature as the user pasted them (CSV, tab or semicolon separated, header row with units)" })),
				provenance: Type.Object({
					method: Type.String({ description: "e.g. 'laser flash + DSC', 'TMA', 'supplier data sheet (Henkel TG100)'" }),
					sample: Type.Optional(Type.String()),
					measuredOn: Type.Optional(Type.String({ description: "ISO date, e.g. 2026-09-14" })),
					temperatureRangeC: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2, description: "Range the values were measured over, °C: [low, high]" })),
					by: Type.Optional(Type.String()),
					notes: Type.Optional(Type.String()),
				}),
				acceptWarnings: Type.Optional(Type.Boolean({ description: "True only after the user confirmed values the check warned about" })),
			}),
			async execute(_id, p) {
				if (!materials) throw new Error("The material library is not available in this session.");
				const built = materialFromInputs({ ...p, method: p.provenance.method });
				if (!built.material) throw new Error(built.errors.join(" "));
				const material = built.material;
				const range = p.provenance.temperatureRangeC;
				const id = p.id ?? materialId(p.name);
				const replaced = materials.get(id);
				const result = materials.save({ id, names: p.aliases ?? [], material, provenance: { ...p.provenance, temperatureRangeC: range && range.length === 2 ? [range[0], range[1]] : undefined } }, p.acceptWarnings ?? false);
				const issues = result.issues.map((i) => `${i.level.toUpperCase()} ${i.field}: ${i.message}`);
				const read = built.notes.length ? `\nFrom the table: ${built.notes.join(" ")}` : "";
				if (!result.saved) {
					const blocking = result.issues.some((i) => i.level === "error");
					return reply<SaveDetails>(`Not saved. ${blocking ? "Fix these:" : "Tell the user about these and ask whether the values are right; if they confirm, call again with acceptWarnings true:"}\n${issues.join("\n")}${read}`, { saved: false, issues: result.issues });
				}
				return reply<SaveDetails>(`Saved '${id}' to the user's library${replaced ? " (replacing the earlier entry)" : ""}: ${JSON.stringify(result.entry!.material)}${issues.length ? `\nAccepted warnings:\n${issues.join("\n")}` : ""}${read}\nUse it with lookup_material('${id}') or compare_materials.`, { saved: true, entry: result.entry });
			},
		}),

		defineTool({
			name: "get_spec",
			label: "Read spec",
			description: "Show the current simulation spec and every problem that still blocks it.",
			parameters: Type.Object({}),
			async execute() {
				return reply(`${json(state.draft)}\n\nProblems:\n${issueText(state)}`, { spec: state.draft, issues: state.issues() });
			},
		}),

		defineTool({
			name: "update_spec",
			label: "Update spec",
			description: [
				"Set or remove values in the simulation spec using JSON pointers, e.g. /physics/flowRegime or /materials/tim.",
				"All values use the unit in their field name (temperatureC, powerW, litersPerMin, ...).",
				"source: 'user' only if the user stated the value; 'default' for a standard choice; 'inferred' if you derived it.",
				"Non-user values are listed for the user to confirm before anything runs. Returns the remaining problems.",
			].join(" "),
			parameters: Type.Object({
				changes: Type.Array(
					Type.Object({
						path: Type.String({ description: "JSON pointer into the spec" }),
						value: Type.Optional(Type.Unknown({ description: "New value. Omit to remove the entry." })),
						source: Type.Enum(["user", "default", "inferred"]),
						rationale: Type.String({ description: "One sentence the user will read" }),
					}),
					{ minItems: 1 },
				),
			}),
			async execute(_id, { changes }) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "update_spec", {}, state);
				if (reason) throw new Error(reason);
				turn?.request.onStage?.("setup");
				const paired = Value.Pointer.Get(state.draft, "/mesh/pairedReplacement");
				state.applyChanges(changes, next => {
					if (!isDeepStrictEqual(Value.Pointer.Get(next, "/mesh/pairedReplacement"), paired))
						throw new Error("Review or restore paired CAD replacements using the native CAD review controls.");
					turn?.request.assertDraft(next);
				});
				return reply(issueText(state), { spec: state.draft, issues: state.issues() });
			},
		}),

		defineTool({
			name: "review_spec",
			label: "Ask user to confirm",
			description:
				"Open the settings for user review. For a task with a managed simulation draft, opens the left Simulation Setup panel and reports whether confirmation is available or blocked. Otherwise shows a review dialog and waits for the user's decision. Write a plain-language summary with the model, inputs and assumptions.",
			parameters: Type.Object({
				summary: Type.String({ description: "Plain-language summary, 5-12 short lines" }),
			}),
			async execute(_id, { summary }, signal) {
				const turn = continuation?.();
				const managed = !turn && await ui.openWorkflowSetupReview?.();
				if (managed) return reply<SetupReviewToolDetails>(managed.available
					? "Opened Simulation Setup → Review settings. The user can confirm and prepare the mesh there. No confirmation has been recorded by this call."
					: `Opened Simulation Setup → Review settings. Confirmation is blocked by these current items:\n${managed.problems.map(problem => "- " + problem).join("\n")}`,
				{ status: managed.available ? "awaiting_user" : "blocked", confirmed: false, setupProblems: managed.problems });
				const reason = continuationBlock(turn, "review_spec", {}, state);
				if (reason) throw new Error(reason);
				const spec = requireSpec(state);
				const blocking = state.issues().filter((i) => i.level === "error");
				if (blocking.length > 0) throw new Error(`Fix these before review:\n${issueText(state)}`);
				const hash = state.hash();
				turn?.request.assertDraft(state.draft);
				const revision = turn?.request.cadRevision;
				if (turn?.request.fixedCadSetup && !revision) throw new Error("The saved STEP inspection is required to review this CAD revision.");
				const reviewSummary = revision ? cadReviewSummary(spec, revision) : summary;
				turn?.request.onStage?.("review_spec");
				const decision = await ui.reviewSpec(spec, reviewSummary);
				if (decision.confirmed) {
					if (turn) {
						signal?.throwIfAborted();
						if (hash !== state.hash()) throw new Error("The setup changed during review. Review the current setup before running.");
						if (revision) turn.request.assertDraft(state.draft);
					}
					state.markConfirmed();
					userDecided("mapping", "user-confirmation", "The user confirmed the setup.");
					return reply<ReviewDecision>("The user confirmed the spec.", decision);
				}
				if (turn) turn.declined = true;
				userDecided("mapping", "decision", `The user asked for changes: ${decision.feedback}`);
				return reply<ReviewDecision>(`The user asked for changes: ${decision.feedback}`, decision);
			},
		}),

		defineTool({
			name: "choose_mesh",
			label: "Choose mesh",
			description: [
				"Show the user the meshing options for the current geometry: schemes (box grid, extruded prisms or hexahedra for cover-plate pin fins, tetrahedra) at coarse/medium/fine resolution,",
				"each with cell count, memory and run time on this computer, and let them pick one or enter their own cell size. Their choice is written to /mesh and /execution.",
				"Required for CAD geometry before review_spec, and again after changing the geometry or mesh settings (moving ports does not need it).",
				"The first call on a computer also measures its solver speed, which takes about a minute.",
			].join(" "),
			parameters: Type.Object({
				summary: Type.String({ description: "One or two plain sentences on the trade-off for this model, e.g. finer meshes resolve the gaps between pins better but take longer" }),
			}),
			async execute(_id, { summary }, signal) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "choose_mesh", {}, state);
				if (reason) throw new Error(reason);
				const spec = requireSpec(state);
				const hash = state.hash();
				turn?.request.onStage?.("choose_mesh");
				let report;
				try { report = await engine.meshOptions(spec, { signal }); }
				catch (error) { if (!signal?.aborted) state.recordFailure("mesh options", error instanceof Error ? error.message : String(error)); throw error; }
				if (signal?.aborted) throw new Error("Mesh selection was stopped. Wait for the user before requesting new options.");
				const diagnosis = buildPreflight({ spec, issues: state.issues(), meshOptions: report });
				if (!report.options.some(o => o.available && o.fits)) state.recordFailure("mesh options", `No mesh fits the ${report.memoryBudgetGB} GB solver budget. ${report.options.map(o => `${o.label}: ${o.reason ?? o.detail}`).join("; ")}`);
				else state.clearFailure("mesh options");
				const decision = await ui.chooseMesh(report, summary);
				if ("cancelled" in decision) {
					if (turn) turn.declined = true;
					return reply(`The user did not choose a mesh${decision.feedback ? `: ${decision.feedback}` : "."} ${decision.returnToSetup ? "Returned to setup. Wait for the user's next message; do not reopen mesh selection or run anything." : `Discuss the requested setup changes before offering mesh choices again.\nDiagnostic evidence:\n${json(diagnosis)}`}`, { decision, diagnosis });
				}
				if (turn) {
					signal?.throwIfAborted();
					if (hash !== state.hash()) throw new Error("The setup changed while choosing a mesh. Review new options for the current setup.");
				}
				let option: MeshOption | undefined;
				let scheme: MeshOption["scheme"];
				let cellSizeMm: number | undefined;
				let layers: number | undefined;
				if ("optionId" in decision) {
					option = report.options.find((o) => o.id === decision.optionId);
					if (!option || !option.available || !option.fits) throw new Error(`Option '${decision.optionId}' is unavailable or exceeds the budget. Diagnose alternatives before choosing again.`);
					({ scheme, cellSizeMm, layers } = option);
				} else {
					({ scheme, cellSizeMm, layers } = decision.custom);
				}
				const custom = "custom" in decision ? customMeshChoice(report, decision.custom) : undefined;
				const cores = option?.cores ?? custom?.cores ?? 1;
				const cells = option?.cells ?? custom?.cells ?? 0;
				const why = option ? `The user chose '${option.label}' in the mesh options.` : `The user entered a custom ${scheme} mesh in the mesh options.`;
				const mesh = spec.mesh;
				const set = (path: string, value: unknown): SpecChange => ({ path, value, source: "user", rationale: why });
				const changes: SpecChange[] = [
					set("/mesh/mesher", scheme),
					set("/mesh/cellSizeMm", cellSizeMm),
					set("/mesh/layers", scheme === "extruded" || scheme === "extrudedHex" ? layers : undefined),
					set("/execution", { cores }),
				];
				if (option) changes.push(set("/mesh/resolution", option.level));
				if (cells > mesh.maxCells) changes.push(set("/mesh/maxCells", Math.ceil((cells * 1.3) / 1000) * 1000));
				state.applyChanges((option ? meshOptionChanges(spec, option) : changes).filter((c) => c.value !== undefined || Value.Pointer.Has(state.draft, c.path)), turn?.request.assertDraft);
				state.markMeshChosen();
				userDecided("mesh", "decision", option ? `The user chose the mesh '${option.label}' (about ${option.cells.toLocaleString("en")} cells).` : `The user entered a custom ${scheme} mesh with ${cellSizeMm} mm cells.`, ["mesh-choice"]);
				const what = option
					? `${option.label}: about ${option.cells.toLocaleString("en")} cells, ${option.memoryGB} GB, ${option.runtimeMinutes.join("–")} min on ${option.cores} core(s). ${option.detail}`
					: `custom ${scheme} mesh with ${cellSizeMm} mm cells${layers ? ` and ${layers} layers` : ""}; estimate_resources gives its size.`;
				return reply<MeshChoice>(`The user chose ${what}`, { decision, option });
			},
		}),

		defineTool({
			name: "quick_estimate",
			label: "Hand estimate",
			description: [
				"Hand estimate of the current spec in about a second, before any mesh: a 1D thermal network with textbook correlations (layer stacks, heated plate in a flow, lid stacks with film coefficients or still air, pin-fin cold plates with a cover-plate coolant layer).",
				"Returns the headline numbers with a range (cold plates: heated-surface max and average, coolant rise, pressure drop; lid stacks: Tj, R_ja, R_jc, R_TIM, effective h), the network's resistances (which part dominates) and the Reynolds numbers.",
				"Call it once get_spec shows no errors, before choose_mesh, and again after changing flow, ports, power or materials. Present it as a hand estimate, not a result; the solver run decides.",
			].join(" "),
			parameters: Type.Object({}),
			async execute() {
				const estimate = await engine.quickEstimate(requireSpec(state));
				return reply(quickText(estimate), estimate);
			},
		}),

		defineTool({
			name: "estimate_resources",
			label: "Estimate resources",
			description: "Estimate cell count, memory, processes and run time on this computer for the current spec, and check the flow regime. Required before run_solver.",
			parameters: Type.Object({}),
			async execute(_id, _params, signal) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "estimate_resources", {}, state);
				if (reason) throw new Error(reason);
				const hash = state.hash();
				if (turn) {
					turn.estimateHash = undefined;
					turn.request.onStage?.("estimate_resources");
				}
				try {
					const estimate = await engine.estimateResources(requireSpec(state), { signal });
					if (turn) {
						signal?.throwIfAborted();
						if (hash !== state.hash()) throw new Error("The setup changed while estimating resources. Estimate the current setup.");
						turn.estimateHash = hash;
					}
					state.recordEstimate(estimate);
					return reply(json(estimate), estimate);
				} catch (error) { if (!signal?.aborted) state.recordFailure("resource estimate", error instanceof Error ? error.message : String(error)); throw error; }
			},
		}),

		defineTool({
			name: "generate_case",
			label: "Generate OpenFOAM case",
			description: "Write the OpenFOAM case from the confirmed spec using the app's tested templates.",
			parameters: Type.Object({}),
			async execute(_id, _params, signal, onUpdate) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "generate_case", {}, state);
				if (reason) throw new Error(reason);
				if (turn) {
					const gate = state.gate("generate_case", {});
					if (gate) throw new Error(gate);
					turn.request.assertDraft(state.draft);
					turn.request.onStage?.("generate_case");
				}
				const onProgress = meshToolProgress(onUpdate, signal);
				try {
					const spec = requireSpec(state);
					const hash = state.hash();
					state.beginCaseGeneration();
					const strictMesh = spec.geometry.kind === "cad" && isManagedRepairPath(spec.geometry.file);
					const result = await engine.generateCase(spec, { signal, onProgress, ...(strictMesh && { strictMesh }), ...(turn ? { caseKey: turn.request.caseKey } : {}) });
					if (turn) {
						signal?.throwIfAborted();
						if (hash !== state.hash()) throw new Error("The setup changed while generating the case. Review the current setup before running.");
					}
					state.markCaseGenerated(result.caseDir);
					state.clearFailure("case generation");
					return reply(`Case written with ${result.files.length} files.`, result);
				} catch (error) {
					reportMeshToolStop(onProgress, error, signal);
					if (!signal?.aborted) state.recordFailure("case generation", error instanceof Error ? error.message : String(error));
					throw error;
				}
			},
		}),

		defineTool({
			name: "mesh_case",
			label: "Mesh",
			description: "Mesh the generated case and run checkMesh. Reports cells per region and any quality problems.",
			parameters: Type.Object({}),
			async execute(_id, _params, signal, onUpdate) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "mesh_case", {}, state);
				if (reason) throw new Error(reason);
				if (turn) {
					const gate = state.gate("mesh_case", {});
					if (gate) throw new Error(gate);
					turn.request.onStage?.("mesh_case");
				}
				const onProgress = meshToolProgress(onUpdate, signal);
				try {
					const hash = state.hash();
					state.beginMesh();
					const spec = state.spec();
					const geometry = spec?.geometry;
					const strictMesh = geometry?.kind === "cad" && isManagedRepairPath(geometry.file);
					const requirements = strictMesh ? await cadWorkflow?.verifyAppliedCandidate(signal) : undefined;
					if (strictMesh && !requirements) throw new Error("Verify the adopted STEP mesh in the local CAD review first.");
					const report = await engine.mesh(state.caseDir!, signal, onProgress, { strictMesh });
					if (requirements) {
						const additional = repairedMeshProblems(report, {
							...requirements,
							expectedInterfaces: [...requirements.expectedInterfaces, ...(spec?.interfaces.map(item => item.between) ?? [])],
						});
						if (spec && report.cells > spec.mesh.maxCells) additional.push(`Generated ${report.cells} cells, above the configured limit of ${spec.mesh.maxCells}.`);
						if (report.quality?.mode !== "strict" || !report.quality.passed) additional.push("Strict mesh acceptance evidence is unavailable.");
						if (additional.length) {
							report.problems.push(...additional);
							report.checkMeshPassed = false;
						}
					}
					if (turn) {
						signal?.throwIfAborted();
						if (hash !== state.hash()) throw new Error("The setup changed during meshing. Review the current setup before running.");
					}
					if (report.checkMeshPassed) {
						// Prepare before run confirmation/claiming. Launch must preserve these fields.
						const initialization = await engine.prepareInitialization?.(state.caseDir!, undefined, signal);
						signal?.throwIfAborted();
						if (hash !== state.hash()) throw new Error("The setup changed during initialization. Prepare the current setup again.");
						state.markMeshed();
						return reply(json({ ...report, initialization }), { ...report, initialization });
					}
					else state.markMeshFailed(report.problems);
					return reply(json(report), report);
				} catch (error) {
					reportMeshToolStop(onProgress, error, signal);
					if (!signal?.aborted) state.markMeshFailed([error instanceof Error ? error.message : String(error)]);
					throw error;
				}
			},
		}),

		defineTool({
			name: "run_solver",
			label: "Solver",
			description: "Start, check or stop the solver. 'status' returns residuals, energy imbalance and the end of the log.",
			parameters: Type.Object({
				action: Type.Enum(["start", "status", "stop"]),
				runId: Type.Optional(Type.String({ description: "Required for status and stop" })),
			}),
			async execute(_id, { action, runId }, signal) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "run_solver", { action, runId }, state);
				if (reason) throw new Error(reason);
				if (action === "start") {
					signal?.throwIfAborted();
					const blocked = state.gate("run_solver", { action });
					if (blocked) throw new Error(blocked);
					if (turn) {
						signal?.throwIfAborted();
						const spec = requireSpec(state);
						turn.request.assertDraft(state.draft);
						const gate = state.gate("run_solver", { action });
						if (gate) throw new Error(gate);
						turn.request.onStage?.("run_solver");
						turn.claimed = true;
						turn.request.claimRun(state.caseDir!, spec);
					}
					const id = await engine.startRun(state.caseDir!, signal);
					// A stop can arrive while the backend hands its run ID back.
					if (signal?.aborted) {
						await engine.stopRun(id);
						state.noteRun(id, "stopped");
					} else state.noteRun(id, "running");
					if (turn) {
						turn.request.onRunStarted(id);
						turn.runId = id;
					}
					signal?.throwIfAborted();
					return reply(`Run ${id} started.`, { runId: id });
				}
				if (!runId) throw new Error("runId is required for status and stop.");
				if (action === "stop") {
					await engine.stopRun(runId);
					state.noteRun(runId, "stopped");
					return reply(`Run ${runId} stopped.`, { runId });
				}
				const status = await engine.runStatus(runId);
				state.noteRun(runId, status.state);
				return reply(json(status), status);
			},
		}),

		defineTool({
			name: "verify_results",
			label: "Verify results",
			description:
				"Run the physics checks on a finished run: convergence, energy balance, mesh resolution and comparison with textbook correlations. Always call this before reporting numbers.",
			parameters: Type.Object({ runId: Type.String() }),
			async execute(_id, { runId }) {
				const turn = continuation?.();
				const reason = continuationBlock(turn, "verify_results", { runId }, state);
				if (reason) throw new Error(reason);
				turn?.request.onStage?.("verify_results");
				const checks = await engine.verify(runId);
				state.noteChecks(runId, checks);
				const label = { pass: "PASS", warning: "NOTE", fail: "FAIL", notApplicable: "N/A" } as const;
				let text = checks.map((c) => `${label[c.status]} ${c.name}: ${c.detail}`).join("\n");
				// Against the user's goals, when the spec has them.
				const goals = (state.draft as { goals?: Goals }).goals;
				if (goals) {
					const summary = summarize(await engine.metrics(runId, METRICS));
					text += `\nGOALS (${goalsText(goals)}): ${evaluationText(goals, evaluateGoals(goals, summary as GoalValues))}`;
				}
				return reply(text, checks);
			},
		}),

		defineTool({
			name: "compute_metrics",
			label: "Compute metrics",
			description: "Compute result numbers such as max temperature, thermal resistance or pressure drop, with units.",
			parameters: Type.Object({
				runId: Type.String(),
				metrics: Type.Array(Metric, { minItems: 1 }),
			}),
			async execute(_id, { runId, metrics }) {
				const values = await engine.metrics(runId, metrics);
				return reply(values.map((v) => `${v.metric}: ${v.value} ${v.unit}${v.where ? ` (${v.where})` : ""}`).join("\n"), values);
			},
		}),

		defineTool({
			name: "show_view",
			label: "Show in viewer",
			description: "Show a saved result. For a velocity-streamline and solid-temperature section, use field U with display streamlines. Supply an axis-aligned sliceNormal and sliceOriginMm to set the exact plane.",
			parameters: Type.Object({
				runId: Type.String(),
				field: Type.Enum(["T", "U", "p", "wallHeatFlux", "displacement", "vonMises"], { description: "displacement and vonMises: CalculiX (warpage/stress) runs; drawn on the deformed shape" }),
				display: Type.Enum(["surface", "slice", "streamlines"]),
				region: Type.Optional(Type.String()),
				// Not Type.Tuple: its draft-4 form ("items" as an array) makes DeepSeek reject the whole tool list.
				sliceNormal: Type.Optional(Type.Array(Type.Number(), { minItems: 3, maxItems: 3, description: "Plane normal, e.g. [0, 0, 1]" })),
				sliceOriginMm: Type.Optional(Type.Array(Type.Number(), { minItems: 3, maxItems: 3, description: "A point on the plane, mm" })),
				markHotspot: Type.Optional(Type.Boolean()),
			}),
			async execute(_id, p) {
				const tri = (v?: number[]): [number, number, number] | undefined => (v && v.length === 3 ? [v[0], v[1], v[2]] : undefined);
				const normal = tri(p.sliceNormal);
				const originMm = tri(p.sliceOriginMm);
				if (p.display === "streamlines" && (!!normal !== !!originMm)) {
					throw new Error("For a specific flow section, provide both sliceNormal and sliceOriginMm.");
				}
				if (p.display === "slice" && (!normal || !originMm)) {
					throw new Error("A slice needs sliceNormal and sliceOriginMm, each three numbers.");
				}
				const slice = normal && originMm ? { normal, originMm } : undefined;
				await ui.showView({ runId: p.runId, field: p.field, display: p.display, region: p.region, slice, markHotspot: p.markHotspot });
				return reply("Shown in the viewer.", undefined);
			},
		}),

		defineTool({
			name: "start_study",
			label: "Start study",
			description: [
				"Run several variants of the confirmed spec one after another, e.g. different port positions or diameters, flow rates or coolants, and compare them in one table.",
				"Each variant is a label plus changes (JSON pointer and new value) to the confirmed spec. The mesh settings and a CAD model's geometry stay the same for all; a parametric shape's dimensions may vary, e.g. the TIM gap of a lid stack.",
				"The user confirms the list first. Returns at once with a study id; the runs go on in the background (use study_status).",
				"Example change: { path: '/fluidDomain/ports/0/xMm', value: 20 } or { path: '/boundaries/1/condition/flow/litersPerMin', value: 2 } or { path: '/geometry/tim/gapMm', value: 0.1 }.",
			].join(" "),
			parameters: Type.Object({
				title: Type.String({ description: "Short name, e.g. 'Port layouts at 1 L/min'" }),
				summary: Type.String({ description: "Plain-language list of the variants for the user to confirm" }),
				variants: Type.Array(
					Type.Object({
						label: Type.String({ description: "Short, e.g. 'A: end to end'" }),
						changes: Type.Array(Type.Object({ path: Type.String(), value: Type.Unknown() })),
					}),
					{ minItems: 1, maxItems: 30 },
				),
			}),
			async execute(_id, { title, summary, variants }) {
				return launchStudy(title, summary, variants);
			},
		}),

		defineTool({
			name: "compare_materials",
			label: "Compare materials",
			description: [
				"Compare materials in one part of the confirmed setup: the material slot (a key of /materials, e.g. 'tim', 'cuDiamond', 'al6063') filled with each candidate from the user's library or the typical values (ids from lookup_material). The current material is the baseline.",
				"First ranks the candidates instantly by the hand estimate (1D network). With run true (default) it then asks the user to confirm and runs each candidate as a study variant on the same mesh, in the background (study_status shows the table with a material column and the change against the baseline).",
				"With run false it only returns the ranking, without a confirmed spec: good for a first screening. Candidates keep the baseline's emissivity (the finish sets it). For warpage setups every candidate needs mechanical properties.",
			].join(" "),
			parameters: Type.Object({
				slot: Type.String({ description: "Key in /materials whose material is swapped" }),
				candidates: Type.Array(Type.String({ description: "Material id from lookup_material" }), { minItems: 1, maxItems: 12 }),
				title: Type.Optional(Type.String({ description: "Short name, e.g. 'TIM candidates at 100 W'" })),
				run: Type.Optional(Type.Boolean({ description: "Run the solver for each (default true); false: hand-estimate ranking only" })),
			}),
			async execute(_id, { slot, candidates, title, run }) {
				const spec = requireSpec(state);
				const hits = candidates.map((id) => {
					const hit = materials?.resolve(id) ?? (() => {
						const b = lookupMaterial(id).find((x) => x.id === id);
						return b && { id, origin: "builtin" as const, material: b.material, note: b.note };
					})();
					if (!hit) throw new Error(`No material '${id}' in the user's library or the typical values; use lookup_material to find ids.`);
					return hit as MaterialHit;
				});
				const cmp = materialVariants(spec, slot, hits);
				const estimates = [];
				for (const v of cmp.variants) estimates.push(headline(await engine.quickEstimate(applyVariant(spec, v))));
				const ranking = rankingText(cmp, estimates);
				const text = [ranking, ...cmp.notes, ...hits.map((h) => `${h.material.name}: ${h.origin === "user" ? "from the user's library" : "typical values"} (${h.note})`)].join("\n");
				if (run === false) return reply<StudyDetails>(text, { estimates });
				const name = title ?? `Materials for '${slot}'`;
				const result = await launchStudy(name, `Compare materials for '${slot}' on the same mesh.\n${ranking}`, cmp.variants, {
					compare: { slot, baseline: cmp.variants[0].label },
					materials: cmp.materials,
					estimates,
				});
				return reply<StudyDetails>(`${text}\n\n${result.content[0].text}`, result.details);
			},
		}),

		defineTool({
			name: "optimize",
			label: "Optimise",
			description: [
				"Search for the best setup for the user's goals (/goals: one objective, limits) over variables a study may change: port positions and diameters, flow rate, inlet temperature, coolant, a parametric shape's dimensions, materials from the libraries. A CAD model's geometry and the mesh stay fixed.",
				"Each variable: a name with its unit ('flow L/min'), JSON pointer paths that take the same value (e.g. both ports' diameters), and min/max (optional step), or values, or materials (ids from lookup_material, for one /materials/<slot> path).",
				"It screens up to a thousand candidates with the hand estimate, shows the user what it found and the time for the run budget, and after confirmation runs in the background: the baseline, a few spread-out good candidates, then refinements by the hand estimate calibrated on the runs so far. study_status shows the table, why each candidate was picked and the report. Needs a confirmed spec with goals.",
			].join(" "),
			parameters: Type.Object({
				title: Type.String({ description: "Short, e.g. 'Ports and flow for Δp ≤ 20 kPa'" }),
				variables: Type.Array(
					Type.Object({
						name: Type.String({ description: "With unit, e.g. 'flow L/min', 'port Ø mm', 'inlet x mm'" }),
						paths: Type.Array(Type.String(), { minItems: 1, description: "JSON pointers given the same value" }),
						min: Type.Optional(Type.Number()),
						max: Type.Optional(Type.Number()),
						step: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
						values: Type.Optional(Type.Array(Type.Unknown(), { minItems: 2 })),
						materials: Type.Optional(Type.Array(Type.String(), { minItems: 2 })),
					}),
					{ minItems: 1, maxItems: 6 },
				),
				budgetRuns: Type.Optional(Type.Integer({ minimum: 2, maximum: 30, description: "Solver runs at most (baseline included); default: what fits in about four hours on this computer, 3 to 10" })),
				screening: Type.Optional(Type.Integer({ minimum: 50, maximum: 5000, description: "Candidates screened by hand estimate (default 1000)" })),
				reuseHistory: Type.Optional(Type.Boolean({ description: "Use compatible warning-free solver KPIs from earlier studies for prediction (default true); always solve a new baseline." })),
			}),
			async execute(_id, { title, variables, budgetRuns, screening, reuseHistory }) {
				const runner = studyRunner();
				const spec = requireSpec(state);
				const goals = spec.goals;
				if (!goals) throw new Error("The spec has no goals. Ask the user for the objective and the limits, set /goals with update_spec, and confirm with review_spec.");
				const resolve = (id: string) =>
					materials?.resolve(id) ??
					(() => {
						const b = lookupMaterial(id).find((x) => x.id === id);
						return b ? ({ id, origin: "builtin" as const, material: b.material, note: b.note } as MaterialHit) : undefined;
					})();
				const vars = variablesFrom(spec, variables as VariableInput[], resolve);
				const ctx = await engine.quickContext(spec);
				const setup = setUp(spec, goals, vars, ctx, screening ?? 1000);
				let historyContext: Awaited<ReturnType<typeof kpiHistoryContext>> | undefined;
				let history = { variants: [] as VariantResult[], warnings: [] as string[] };
				try {
					historyContext = await kpiHistoryContext(state.projectDir, spec, variables as VariableInput[]);
					if (reuseHistory !== false) history = loadKpiHistory(historyContext);
				} catch (error) { history.warnings.push(`KPI reuse unavailable: ${String(error)}`); }
				const estimate = await engine.estimateResources(spec);
				if (!estimate.fitsBudget) throw new Error("The mesh exceeds this computer's memory budget or maxCells; choose a coarser mesh first.");
				const budget = budgetRuns ?? Math.min(10, Math.max(3, Math.floor(240 / Math.max(1, estimate.runtimeMinutes[1]))));
				const feasible = setup.screened.map((c) => ({ c, e: evaluateGoals(goals, c.est) })).filter((x) => x.e.feasible !== false && x.e.objective !== undefined);
				const bestHand = feasible.sort((a, b) => (goals.objective.sense === "minimize" ? a.e.objective! - b.e.objective! : b.e.objective! - a.e.objective!))[0];
				const info: OptimizationInfo = {
					variables: (variables as VariableInput[]).map((v) => ({ ...v, seen: !setup.unseen.includes(v.name) })),
					budgetRuns: budget,
					screened: setup.screened.length,
					feasibleScreened: feasible.length,
					status: "Waiting for the first run.",
				};
				const minutes = estimate.runtimeMinutes.map((m) => Math.round(m * budget));
				const summary = [
					`Optimisation: ${title}`,
					`Goals: ${goalsText(goals)}`,
					`Variables: ${vars.map((v, i) => `${v.name} ${v.kind === "range" ? `${variables[i].min}–${variables[i].max}${v.step ? ` (step ${v.step})` : ""}` : v.shown.join(" / ")}`).join("; ")}`,
					`Hand estimate over ${setup.screened.length} candidates: ${feasible.length} meet the limits${bestHand ? `; the best by hand estimate is '${labelOf(vars, bestHand.c.u)}' (${bestHand.e.objective!.toFixed(2)})` : ""}. The runs correct the estimate as they come in.`,
					...setup.notes,
					`Compatible historical solver results: ${history.variants.length}. These guide prediction; the new baseline and every accepted candidate still run the solver.`,
					...history.warnings,
					`Up to ${budget} runs (the setup as confirmed first), one after another: about ${minutes[0]}–${minutes[1]} min on this computer; it stops earlier when no candidate is predicted to gain.`,
				].join("\n");
				const decision = await ui.reviewSpec(spec, summary);
				if (!decision.confirmed) return reply<StudyDetails>(`The user asked for changes: ${decision.feedback}`, undefined);
				const study = runner.startAdaptive(title, spec, withKpiHistory(historyContext, planner(goals, setup, info, { budgetRuns: budget, priorResults: history.variants, estimate: estimator(spec, setup, ctx) })), { goals, optimization: info });
				userDecided("solve", "user-confirmation", `The user confirmed the optimisation '${title}' with up to ${budget} runs.`, [study.id]);
				return reply<StudyDetails>(`${summary}\n\n${studyText(study)}\n\nIt runs in the background; check with study_status.`, { study });
			},
		}),

		defineTool({
			name: "calibrate",
			label: "Calibrate against test data",
			description: [
				"Adjust one uncertain input (a contact resistance, a TIM or material conductivity, a film coefficient, a heat load) within bounds until the confirmed setup's sensors match their measured values: each candidate is a full run (two bounds, their middle, then the minimum of the misfit's parabola), up to the run budget.",
				"Needs sensors with measured values: outputs.probes in the setup, or sensors read with read_sensors on the last run (they are added to the study's runs; positions do not change the physics). Returns at once; study_status shows each run's misfit, the calibrated value and the range consistent with the sensors' uncertainty. It does not change the setup: propose the calibrated value to the user afterwards.",
			].join(" "),
			parameters: Type.Object({
				name: Type.String({ description: "The input with its unit, e.g. 'chip–TIM contact resistance m²K/W'" }),
				path: Type.String({ description: "JSON pointer to the number, e.g. /interfaces/0/resistance/m2KPerW" }),
				min: Type.Number(),
				max: Type.Number(),
				budgetRuns: Type.Optional(Type.Integer({ minimum: 4, maximum: 12, description: "Runs at most, default 6" })),
			}),
			async execute(_id, { name, path, min, max, budgetRuns }) {
				const runner = studyRunner();
				const spec = requireSpec(state);
				if (!state.isConfirmed()) throw new Error("Confirm the setup first (review_spec): the calibration runs that setup with one input changed.");
				if (!(min < max)) throw new Error("min must be below max.");
				let current: unknown;
				try {
					current = Value.Pointer.Get(spec, path);
				} catch {
					current = undefined;
				}
				if (typeof current !== "number") throw new Error(`${path} is not a number in the setup.`);
				let probes = (spec.outputs.probes ?? []).filter((p) => p.measuredC !== undefined);
				if (!probes.length && state.lastRun && engine.sensors) {
					probes = (await engine.sensors(state.lastRun.runId)).filter((r) => r.measuredC !== undefined).map((r) => ({ name: r.name, pointMm: r.pointMm, measuredC: r.measuredC!, ...(r.uncertaintyK !== undefined ? { uncertaintyK: r.uncertaintyK } : {}) }));
				}
				if (probes.length < 1) throw new Error("No sensor has a measured value: read the test data first (read_sensors) or add measured probes to outputs.probes.");
				const base = { ...spec, outputs: { ...spec.outputs, probes: [...(spec.outputs.probes ?? []).filter((p) => !probes.some((q) => q.name === p.name)), ...probes] } };
				const budget = budgetRuns ?? 6;
				const estimate = await engine.estimateResources(base);
				const minutes = estimate.runtimeMinutes.map((m) => Math.round(m * budget));
				const info = { name, path, min, max, unit: name.split(" ").at(-1) ?? "", budgetRuns: budget, status: "Waiting for the first run.", probes };
				const decision = await ui.reviewSpec(base, `Calibration: ${name} between ${min} and ${max} (now ${current}), against ${probes.length} measured sensor(s) (${probes.map((p) => p.name).join(", ")}). Up to ${budget} runs: about ${minutes[0]}–${minutes[1]} min on this computer. The setup itself does not change.`);
				if (!decision.confirmed) return reply<StudyDetails>(`The user asked for changes: ${decision.feedback}`, undefined);
				const planner: Planner = calibrationPlanner(name, path, min, max, budget, probes);
				const study = runner.startAdaptive(`Calibration: ${name}`, base, planner, { calibration: info });
				userDecided("solve", "user-confirmation", `The user confirmed calibrating ${name} between ${min} and ${max} against ${probes.length} sensor(s).`, [study.id]);
				return reply<StudyDetails>(`${studyText(study)}\n\nIt runs in the background; check with study_status.`, { study });
			},
		}),

		defineTool({
			name: "uncertainty_study",
			label: "Uncertainty ranges",
			description: [
				"How far the results can move given the uncertain inputs (a TIM's k ±15 %, a contact resistance ±50 %, a film coefficient ±20 %, the power ±5 %): the confirmed setup, then each input at its low and high value, one run each (2n + 1 runs). Each target quantity gets value ± U with every input's contribution, ranked, combined first order (GUM, independent inputs) together with the mesh error when a mesh study of the setup exists.",
				"Ask the user for the ranges and their reasons (data-sheet tolerance, measurement scatter, an assumed value): never invent them. Runs in the background (study_status); reports of the setup then state the ranges.",
			].join(" "),
			parameters: Type.Object({
				inputs: Type.Array(
					Type.Object({
						label: Type.String({ description: "With unit, e.g. 'TIM k W/(m·K)'" }),
						path: Type.String({ description: "JSON pointer to the number, e.g. /materials/tim/conductivity/wPerMK" }),
						plusMinus: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Half-width in the input's unit" })),
						percent: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 90, description: "Half-width in % of the value" })),
						reason: Type.String({ description: "Where the range comes from, in the user's words" }),
					}),
					{ minItems: 1, maxItems: 8 },
				),
			}),
			async execute(_id, { inputs }) {
				const runner = studyRunner();
				const spec = requireSpec(state);
				if (!state.isConfirmed()) throw new Error("Confirm the setup first (review_spec): the study runs that setup with each input at its low and high value.");
				const resolved = inputs.map((i) => {
					let value: unknown;
					try {
						value = Value.Pointer.Get(spec, i.path);
					} catch {
						value = undefined;
					}
					if (typeof value !== "number") throw new Error(`${i.path} is not a number in the setup.`);
					if ((i.plusMinus === undefined) === (i.percent === undefined)) throw new Error(`'${i.label}': give plusMinus or percent, not both or neither.`);
					return { ...i, value, ...inputRange(value, i) };
				});
				const mesh = meshStudyFor(state.projectDir, spec);
				const meshErrors = mesh ? Object.fromEntries(mesh.result.quantities.map((q) => [q.quantity, q.errors[Math.max(0, mesh.result.baseLevel)]])) : undefined;
				const info = { inputs: resolved, baseSpecHash: meshStudyKey(spec), ...(meshErrors ? { meshErrors } : {}) };
				const variants = uncertaintyVariants(info);
				const estimate = await engine.estimateResources(spec);
				const minutes = estimate.runtimeMinutes.map((m) => Math.round(m * variants.length));
				const decision = await ui.reviewSpec(spec, `Uncertainty study: ${variants.length} runs (the setup, then each input low and high), about ${minutes[0]}–${minutes[1]} min on this computer.\n${resolved.map((i) => `- ${i.label}: ${i.value} → ${Number(i.low.toPrecision(4))} … ${Number(i.high.toPrecision(4))} (${i.reason})`).join("\n")}${mesh ? `\nThe mesh error from ${mesh.study.id} is included.` : ""}`);
				if (!decision.confirmed) return reply<StudyDetails>(`The user asked for changes: ${decision.feedback}`, undefined);
				const study = runner.start(`Uncertainty: ${spec.title}`, spec, variants, { uncertainty: info });
				userDecided("solve", "user-confirmation", `The user confirmed an uncertainty study of '${spec.title}' over ${resolved.length} input(s).`, [study.id]);
				return reply<StudyDetails>(`${studyText(study)}\n\nThe runs go on in the background; check with study_status.`, { study });
			},
		}),

		defineTool({
			name: "mesh_study",
			label: "Mesh-independence study",
			description: [
				"How much the mesh changes the results: run the confirmed setup on three meshes (one coarser and one finer than the chosen mesh by a ratio of about 1.5 in each direction, or two coarser when a finer one would exceed maxCells) and estimate each target quantity's discretisation error by Richardson extrapolation (grid convergence index).",
				"The user confirms the time first. Runs in the background (study_status). When it has finished, the reports of this setup state the mesh error of every target quantity, and the Mesh resolution check uses it.",
			].join(" "),
			parameters: Type.Object({
				ratio: Type.Optional(Type.Number({ minimum: 1.3, maximum: 2, description: "Refinement ratio per direction, default 1.5" })),
			}),
			async execute(_id, { ratio }) {
				const runner = studyRunner();
				const spec = requireSpec(state);
				if (!state.isConfirmed()) throw new Error("Confirm the setup first (review_spec): the study runs that setup three times.");
				const base = await engine.estimateResources(spec);
				const plan = meshStudyLevels(base.cells, spec.mesh.maxCells, ratio ?? DEFAULT_RATIO, meshDims(spec));
				const variants = plan.levels.map((f) => ({ label: `${f === 1 ? "setup's mesh" : f < 1 ? "coarser" : "finer"} (×${f.toFixed(2)})`, changes: [{ path: "/mesh/refinement", value: Number(f.toFixed(6)) }] }));
				const estimates = await Promise.all(plan.levels.map((f) => engine.estimateResources({ ...spec, mesh: { ...spec.mesh, refinement: f } })));
				const over = estimates.find((e) => !e.fitsBudget);
				if (over) throw new Error(`A level needs ${over.cells} cells and ${over.memoryGB.toFixed(1)} GB, beyond this computer's budget; choose a coarser mesh first.`);
				const total = estimates.reduce((t, e) => [t[0] + e.runtimeMinutes[0], t[1] + e.runtimeMinutes[1]], [0, 0]).map(Math.round);
				const lines = variants.map((v, i) => `- ${v.label}: about ${estimates[i].cells.toLocaleString("en")} cells, ${estimates[i].runtimeMinutes.map(Math.round).join("–")} min`);
				const decision = await ui.reviewSpec(spec, `Mesh-independence study (${plan.ratio.toFixed(2)} per direction): the confirmed setup on three meshes, about ${total[0]}–${total[1]} min in all on this computer.\n${plan.note}\n\n${lines.join("\n")}`);
				if (!decision.confirmed) return reply<StudyDetails>(`The user asked for changes: ${decision.feedback}`, undefined);
				const study = runner.start(`Mesh study: ${spec.title}`, spec, variants, { meshStudy: { ratio: plan.ratio, levels: plan.levels, referenceC: referenceTemperatureC(spec), note: plan.note, baseSpecHash: meshStudyKey(spec), dims: meshDims(spec) } });
				userDecided("solve", "user-confirmation", `The user confirmed a mesh-independence study of '${spec.title}' (ratio ${plan.ratio.toFixed(2)}).`, [study.id]);
				return reply<StudyDetails>(`${studyText(study)}\n\nThe three runs go on in the background; check with study_status.`, { study });
			},
		}),

		defineTool({
			name: "study_status",
			label: "Study",
			description: "Show a study's comparison table (heated-surface max/average, spread, coolant rise, pressure drop, verification), or stop it. Without studyId, lists the project's studies.",
			parameters: Type.Object({
				studyId: Type.Optional(Type.String()),
				action: Type.Optional(Type.Enum(["status", "stop"])),
			}),
			async execute(_id, { studyId, action }) {
				const runner = studyRunner();
				if (!studyId) {
					const list = runner.list();
					return reply(list.length ? list.map((s) => `${s.id} '${s.title}' (${s.state}, ${s.createdAt})`).join("\n") : "No studies in this project yet.", undefined);
				}
				if (action === "stop") await runner.stop(studyId);
				const study = runner.get(studyId);
				return reply(studyText(study), { study });
			},
		}),

	]);
}
