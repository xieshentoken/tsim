/** Resource evidence shared by estimates, mesh choices and preflight. Pure; no probes or solver work. */
export interface EffectiveMemoryBudget {
	/** Effective solver allocation after reserve and observed model occupancy; never negative. */
	budgetGB: number;
	llmGB: number;
	totalGB: number;
	reserve: number;
	localModelMemoryKnown: boolean;
	localModelSource: string;
	assumptions: string[];
}
export interface StageResourceEstimate {
	stage: "cad" | "meshing" | "solver" | "postprocessing";
	state: "estimated" | "unknown" | "not-applicable";
	memoryGB: number | null;
	runtimeMinutes: [number, number] | null;
	memoryConfidence: "heuristic" | "unknown";
	runtimeConfidence: "calibrated-extrapolation" | "typical" | "unknown";
	assumptions: string[];
}
export interface ResourceFinding { code: string; level: "error" | "warning" | "info"; message: string }
export interface ResourceRecommendation { id: string; title: string; detail: string; assumptions: string[] }
export interface ResourceAssessment {
	scope: "solver-only";
	budget: EffectiveMemoryBudget;
	/** null when no runnable choice or solver estimate exists; true is not a whole-workflow guarantee. */
	solverFits: boolean | null;
	stages: StageResourceEstimate[];
	findings: ResourceFinding[];
	recommendations: ResourceRecommendation[];
}
export interface ResourceAssessmentInput {
	budget: EffectiveMemoryBudget;
	isCad: boolean;
	memoryGB?: number;
	runtimeMinutes?: [number, number];
	timingSource?: string;
	cells?: number;
	maxCells?: number;
	available?: boolean;
	solverLabel?: string;
}

export function effectiveMemoryBudget(input: { totalGB: number; reservedGB?: number; localModelGB?: number; localModelSource?: string }): EffectiveMemoryBudget {
	if (!Number.isFinite(input.totalGB) || input.totalGB <= 0) throw new Error("Total physical memory must be a positive finite number of GB.");
	const reserve = input.reservedGB ?? Math.min(6, Math.max(1, 0.25 * input.totalGB));
	if (!Number.isFinite(reserve) || reserve < 0) throw new Error("Reserved memory must be a nonnegative finite number of GB.");
	const known = input.localModelGB !== undefined && Number.isFinite(input.localModelGB) && input.localModelGB >= 0;
	const llmGB = known ? input.localModelGB! : 0;
	const rawBudget = Math.max(0, input.totalGB - reserve - llmGB);
	// Rounding must not create capacity at a memory threshold.
	const budgetGB = Math.floor(rawBudget * 100) / 100;
	return { budgetGB, totalGB: input.totalGB, reserve, llmGB, localModelMemoryKnown: known, localModelSource: input.localModelSource ?? "provided reading", assumptions: [
		"Budget is physical RAM minus an OS/app reserve and observed local-model occupancy; it is not a live OS free-memory measurement.",
		known ? "Other application allocations and unobserved model runtimes are not measured individually." : "Local-model occupancy could not be measured and is not deducted; close local models or supply a measured occupancy before relying on the budget.",
	] };
}

/** Invalid/missing estimates are unknown, never a zero-cost operation. */
export function assessResources(input: ResourceAssessmentInput): ResourceAssessment {
	const { budget } = input;
	const memory = input.memoryGB !== undefined && Number.isFinite(input.memoryGB) && input.memoryGB >= 0 ? input.memoryGB : undefined;
	const minutes = input.runtimeMinutes?.every(v => Number.isFinite(v) && v >= 0) && input.runtimeMinutes[1] >= input.runtimeMinutes[0] ? input.runtimeMinutes : undefined;
	const hasEstimate = memory !== undefined && input.available !== false;
	const cellLimitExceeded = input.cells !== undefined && input.maxCells !== undefined && input.cells > input.maxCells;
	const memoryExceeded = hasEstimate && memory > budget.budgetGB;
	const solverFits = hasEstimate ? !memoryExceeded && !cellLimitExceeded : null;
	const stages: StageResourceEstimate[] = [
		{ stage: "cad", state: input.isCad ? "unknown" : "not-applicable", memoryGB: null, runtimeMinutes: null, memoryConfidence: "unknown", runtimeConfidence: "unknown", assumptions: [input.isCad ? "STEP import, healing, boolean operations and topology analysis are not predicted by solver cell counts; no calibrated peak-memory or time estimate is available." : "This parametric model does not require external CAD import or boolean processing."] },
		{ stage: "meshing", state: "unknown", memoryGB: null, runtimeMinutes: null, memoryConfidence: "unknown", runtimeConfidence: "unknown", assumptions: ["Mesh generation, conversion and quality checks can have different memory peaks from the solver; these costs have not been calibrated for this geometry."] },
		{ stage: "solver", state: hasEstimate ? "estimated" : "unknown", memoryGB: hasEstimate ? memory : null, runtimeMinutes: hasEstimate ? minutes ?? null : null, memoryConfidence: hasEstimate ? "heuristic" : "unknown", runtimeConfidence: hasEstimate && minutes ? input.timingSource?.startsWith("measured") ? "calibrated-extrapolation" : "typical" : "unknown", assumptions: [
			`${input.solverLabel ?? "Solver"} memory is a cell/node-based model, not a measured peak or a guarantee of fit.`,
			"Runtime ranges extrapolate speed and assumed iteration/work counts; they are not confidence intervals, convergence guarantees or upper bounds.",
			...(input.timingSource ? [`Timing basis: ${input.timingSource}.`] : []),
		] },
		{ stage: "postprocessing", state: "unknown", memoryGB: null, runtimeMinutes: null, memoryConfidence: "unknown", runtimeConfidence: "unknown", assumptions: ["Result export, slice sampling, mapping and rendering costs are not covered by the solver estimate; mesh and result size may dominate these stages."] },
	];
	const findings: ResourceFinding[] = [{ code: "unestimated-stages", level: "info", message: "Numeric memory and time estimates cover solver work only. CAD, meshing and result-processing peaks remain unknown." }];
	if (!budget.localModelMemoryKnown) findings.push({ code: "unknown-local-model-memory", level: "warning", message: "Local-model memory was not measured; the effective budget may overstate the memory available to the solver." });
	if (budget.llmGB > 0) findings.push({ code: "local-model-memory", level: "info", message: `${budget.llmGB.toFixed(1)} GB of observed local-model occupancy is already deducted from the ${budget.budgetGB} GB solver budget.` });
	if (memoryExceeded) findings.push({ code: "solver-memory-exceeded", level: "error", message: `The solver estimate is ${memory} GB, above the effective ${budget.budgetGB} GB budget.` });
	if (cellLimitExceeded) findings.push({ code: "cell-limit-exceeded", level: "error", message: `Estimated ${input.cells!.toLocaleString("en")} cells/elements exceed the configured limit ${input.maxCells!.toLocaleString("en")}.` });
	if (!hasEstimate) findings.push({ code: "solver-estimate-unavailable", level: "warning", message: "No usable solver estimate is available; feasibility has not been established." });
	const recommendations: ResourceRecommendation[] = [];
	if (memoryExceeded && budget.llmGB > 0) recommendations.push({ id: "release-local-model-memory", title: "Release local-model memory", detail: `Unload the observed local model and re-estimate. It accounts for ${budget.llmGB.toFixed(1)} GB${memory! <= budget.totalGB - budget.reserve ? "; releasing it could bring the solver estimate within the budget" : "; releasing it alone is insufficient for this solver estimate"}.`, assumptions: ["The model is actually unloaded before rechecking; CAD/mesh/processing peaks remain unknown."] });
	if (memoryExceeded || cellLimitExceeded) {
		recommendations.push({ id: "review-mesh-resolution", title: "Review resolution and small features", detail: "Inspect the geometry's important gaps, interfaces and heat paths, then estimate a coarser or more targeted mesh before generating it.", assumptions: ["Features controlling the requested result must remain resolved; a coarser feasible mesh still needs mesh-convergence validation."] });
		recommendations.push({ id: "review-model-scope", title: "Review the model scope with the user", detail: "Consider a reduced domain, simplified geometry or equivalent properties only after stating what quantities are preserved and what physics would be lost.", assumptions: ["Symmetry, periodicity and fully developed flow must be justified by geometry, loads and boundary conditions; do not infer them from appearance."] });
	}
	if (memoryExceeded) recommendations.push({ id: "larger-compute-memory", title: "Use a computer with more available memory", detail: "Retain the intended physical model and transfer the reviewed setup to a machine with enough solver allocation; re-estimate there, including its local-model occupancy.", assumptions: ["Solver compatibility, mesh-generation memory and result-processing memory need separate checks."] });
	if (!hasEstimate) recommendations.push({ id: "inspect-geometry-and-support", title: "Inspect geometry and supported mesh paths", detail: "Read the unavailable-option reasons and gather bounded geometry evidence before retrying an expensive preparation step.", assumptions: ["A bounding-box dimension is not a measured wall thickness; unsupported geometry requires an explicit alternative."] });
	return { scope: "solver-only", budget, solverFits, stages, findings, recommendations };
}

export function assessMeshOptions(input: Omit<ResourceAssessmentInput, "memoryGB" | "runtimeMinutes" | "cells" | "maxCells" | "available"> & { options: Array<{ available: boolean; fits: boolean; memoryGB: number; runtimeMinutes: [number, number]; reason?: string }> }): ResourceAssessment {
	const available = input.options.filter(o => o.available && Number.isFinite(o.memoryGB) && o.memoryGB >= 0);
	const cheapest = [...available].sort((a, b) => a.memoryGB - b.memoryGB)[0];
	const result = assessResources({ ...input, memoryGB: cheapest?.memoryGB, runtimeMinutes: cheapest?.runtimeMinutes, available: !!cheapest });
	if (cheapest) result.stages.find(s => s.stage === "solver")!.assumptions.unshift("The report-level numbers describe the lowest-memory available option; each option has its own estimate.");
	result.solverFits = available.length ? available.some(o => o.fits && o.memoryGB <= input.budget.budgetGB) : null;
	if (!available.length) result.findings.push({ code: "no-supported-mesh-option", level: "error", message: "No available meshing option was produced. Review geometry support and the reported failure reasons; increasing RAM alone does not establish feasibility." });
	else if (!result.solverFits) result.findings.push({ code: "no-fitting-mesh-option", level: "error", message: `None of the available mesh choices fits the effective ${input.budget.budgetGB} GB solver budget. Return to setup before attempting generation.` });
	return result;
}
