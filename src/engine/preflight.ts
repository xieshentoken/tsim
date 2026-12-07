/** Engineering findings derived from evidence, never an automatic change of physics. */
import type { SimulationSpec } from "../spec/schema.ts";
import type { SpecIssue } from "../spec/validate.ts";
import type { GeometryProbeResult } from "./cad/diagnostics.ts";
import type { MeshOptionsReport, ResourceEstimate, VerificationCheck } from "./types.ts";
import { hasFluidRegion } from "./solver.ts";

export interface DiagnosticAction {
	id: string; title: string; reason: string; conditions: string[];
	/** Unknown until a candidate has been measured; never invent a saving. */
	expectedResourceSaving: string | null;
}
export interface DiagnosticFinding {
	code: string; severity: "error" | "warning" | "info";
	evidence: string[]; explanation: string; actions: DiagnosticAction[];
}
export interface FailureEvidence { stage: string; message: string; specHash: string; current: boolean; severity?: "error" | "warning" | "info" }
export interface PreflightInput {
	spec?: SimulationSpec; issues: SpecIssue[]; geometry?: GeometryProbeResult;
	resources?: ResourceEstimate; meshOptions?: MeshOptionsReport;
	failure?: FailureEvidence; failures?: FailureEvidence[]; checks?: VerificationCheck[];
}
const action = (id: string, title: string, reason: string, conditions: string[] = []): DiagnosticAction =>
	({ id, title, reason, conditions, expectedResourceSaving: null });

export function diagnoseFailure(failure: FailureEvidence): DiagnosticFinding {
	const m = failure.message;
	const actions: DiagnosticAction[] = [];
	let explanation = failure.severity && failure.severity !== "error" ? "This finding needs review. Its severity and supporting evidence are retained." : "The operation failed. The reported error is evidence of failure, not a proven geometric or physical cause.";
	if (/outside.*project|symbolic link|symlink|path traversal|relative path/i.test(m)) {
		explanation = "The requested file path was refused. This is a file-access constraint, not a CAD quality diagnosis.";
		actions.push(action("project-file", "Use a regular STEP file inside the project", "Import or copy the intended source through the app; do not follow links outside the project."));
	} else if (/timeout|timed out|time budget|stopped after/i.test(m)) {
		explanation = "The operation reached its time budget. Preserve the reported worker phase, last completed phase and elapsed time; if the phase is absent, it remains unknown. A timeout alone does not establish a deadlock, an overly fine mesh or a truncated STEP file.";
		actions.push(action("phase-evidence", "Identify the phase that consumed the budget", "Keep STEP import/preparation, cache-lock waiting, warm BREP loading, selected measurements and mesh generation distinct. Preparation and probe execution have separate budgets. Probe execution includes warm BREP loading and selected measurements; its elapsed time is not measurement-only time."));
		actions.push(action("local-probe", "Choose a change supported by phase evidence", "Reduce selected bodies or planes only if selection-dependent measurements consumed the budget. Fewer selections do not shorten whole-file STEP import, warm BREP loading or cache-lock waiting; inspect preparation/loading progress and cache state instead of repeating the same full job."));
	} else if (/unknown\s+(?:OpenCASCADE|OCC)\s+entity|(?:OpenCASCADE|OCC).*(?:missing|unknown|invalid).*\b(?:entity|tag)\b|\b(?:missing|unknown)\b.*(?:OpenCASCADE|OCC).*\btag\b/i.test(m)) {
		explanation = "The CAD kernel could not find the requested runtime entity/tag. This does not by itself establish corrupt or truncated STEP records; an import/synchronization or shape-handle lifecycle failure needs investigation. Filename normalization is a path policy and does not establish file damage.";
		actions.push(action("kernel-phase", "Inspect import and entity-handle evidence", "Retain the exact dimension/tag and last reported import/synchronization phase; compare the original file hash and basic STEP structure before attributing the error to the source."));
		actions.push(action("independent-cad-check", "Distinguish display evidence from independent CAD validation", "A successful preview confirms display tessellation, not topology or mesh validity. Inspection, probes and previews using the same gmsh/OpenCASCADE kernel are correlated evidence, not independent validation."));
	} else if (/\bnon[- ]positive\s+signed\s+CAD\s+volumes?\b/i.test(m)) {
		explanation = "Inspection observed non-positive signed CAD volumes for the reported bodies. Keep these signed measurements and the body inventory as evidence; this observation alone does not establish STEP truncation or invalid topology in every body. Incomplete overlap verification cannot establish no overlaps or readiness for simulation.";
		actions.push(action("signed-cad-volumes", "Review the affected bodies and original signed volumes", "Retain identifiers, issue counts and signed values. Do not take absolute values, silently ignore issues or delete bodies; investigate orientation, representation and affected-body geometry before proposing an explicit, validated repair."));
		actions.push(action("overlap-coverage", "Resolve geometry issues and finish the required overlap checks", "overlapCheck.complete=false means verification is incomplete. An empty overlaps array is not evidence of no overlaps; report the remaining checks and their limits.", ["Keep material/body mapping, resource planning and case generation blocked while these geometry issues or required overlap checks remain unresolved."]));
	} else if (/temperature.*(outside|range)|property.*range|validity range/i.test(m)) {
		explanation = "The result or setup leaves a material property's validated temperature range. Geometry is not established as the cause.";
		actions.push(action("property-range", "Verify temperatures and supported material data", "Check units, boundary loads and the property source; use data valid over the required range rather than silently extrapolating."));
	} else if (/cavity|outline|flat upward|prismatic|pins change|pin.*shape/i.test(m)) {
		explanation = "The selected mesher could not establish its geometric prerequisites. This does not by itself prove the CAD is invalid.";
		actions.push(action("sections", "Probe sections around the base, pin roots and tips", "Compare measured sections with the cavity outline and port coordinates; check units and body assignments before changing geometry."));
		actions.push(action("mesher", "Reassess the meshing method", "A fused or non-prismatic part may need partitioning or a different method.", ["Keep the same thermal objective and boundary conditions.", "Measure the candidate cost before a full mesh."]));
	} else if (/memory|RAM|cell limit|maxCells|resource budget/i.test(m)) {
		explanation = "The current candidate exceeds a resource limit; this does not establish that every model of the requested problem is infeasible.";
		actions.push(action("cost", "Identify which regions and features drive mesh cost", "Inspect small gaps, curved faces and domain extents; compare the cost of a revised candidate before meshing."));
		actions.push(action("reduce", "Evaluate a physically justified reduced model", "Consider symmetry, partitioning or removing insignificant details.", ["Geometry, materials, loads and flow/temperature boundaries must satisfy the reduction.", "State which target quantities and physical effects are preserved or lost."]));
		actions.push(action("hardware", "Consider additional compute after validating the setup", "More memory cannot repair invalid geometry or incorrect boundary conditions."));
	} else if (/checkMesh|negative|degenerate|skew|non.orthogonal|sliver/i.test(m)) {
		explanation = "Mesh quality checks failed. Locate the affected cells and adjacent CAD features before choosing a repair.";
		actions.push(action("bad-cells", "Locate the failing cells and inspect nearby sections", "Use the reported cell sets or coordinates to test for thin intersections, abrupt size transitions and invalid interfaces."));
		actions.push(action("mesh-change", "Test a targeted mesh or partition change", "Change the implicated feature or transition; global refinement may increase cost without fixing the defect.", ["Keep checkMesh gates enabled; no formal solve with negative or degenerate cells."]));
	} else if (/temperature|undershoot|energy|converg|residual/i.test(m)) {
		explanation = "The numerical result needs investigation. Energy conservation and small iteration drift do not establish accuracy.";
		actions.push(action("physics", "Check heat application, boundary conditions and material ranges", "Verify total power, selected faces, reference temperatures and temperature-dependent properties."));
		actions.push(action("sensitivity", "Check target-quantity sensitivity", "Compare a justified mesh/boundary change and independent reference where applicable.", ["Do not apply a universal 1D error tolerance to arbitrary three-dimensional CAD."]));
	} else actions.push(action("inspect", "Inspect evidence for the reported phase", "Preserve the reported evidence and identify a changed hypothesis before any further operation."));
	return { code: `failure:${failure.stage}`, severity: failure.current ? failure.severity ?? "error" : "info", evidence: [m, ...(failure.current ? [] : ["This failure belongs to a previous spec; applicability to the current setup is unverified."])], explanation, actions };
}

export function buildPreflight(input: PreflightInput) {
	const findings: DiagnosticFinding[] = input.issues.map(i => ({ code: `spec:${i.path}`, severity: i.level, evidence: [`${i.path}: ${i.message}`], explanation: "Resolve the input or physical consistency issue before generating a case.", actions: [action("correct-input", "Clarify or correct this setting", "Retain the user's physical intent and record assumptions explicitly.")] }));
	const spec = input.spec;
	const hasFluid = spec ? hasFluidRegion(spec) : undefined;
	const kinds = spec?.boundaries.map(b => b.condition.kind) ?? [];
	const physics = !spec ? "undetermined" : !hasFluid ? "solid conduction" : kinds.includes("inlet") ? "conjugate forced flow" : "conjugate buoyant flow / unresolved flow boundaries";
	const questions = ["Which target quantity is needed, and what uncertainty is acceptable?"];
	if (!spec) questions.push("Confirm geometry, materials, heat load, cooling boundaries and units; the draft is not yet complete.");
	if (spec?.geometry.kind === "cad") {
		questions.push("For effective conductivity, specify the reference area, length and hot/cold temperature averaging; for cooling performance, retain the relevant fluid physics.");
		findings.push({ code: "cad-validation", severity: "warning", evidence: ["Arbitrary CAD has no automatic analytic accuracy reference."], explanation: "A successful run is not a mesh-independence study.", actions: [action("validate-target", "Plan a target-quantity sensitivity check", "Choose suitable independent references and mesh/domain changes before relying on the result.")] });
	}
	if (hasFluid && !kinds.includes("inlet")) questions.push("Confirm gravity direction and whether the air/fluid domain is an open environment or a closed enclosure.");
	if (kinds.includes("convective")) questions.push("Confirm the source of h and whether radiation is included; prescribed h does not solve the surrounding flow.");
	if (input.geometry) {
		const g = input.geometry;
		if (g.source.lengthUnit === "unknown") findings.push({ code: "units", severity: "error", evidence: ["STEP units are unknown."], explanation: "Confirm scale before interpreting measurements.", actions: [action("units", "Confirm dimensions in mm", "Do not infer units from an apparent shape.")] });
		for (const b of g.bodies.filter(body => body.volumeMm3 <= 0)) {
			const observation = diagnoseFailure({ stage: "geometry probe", message: `Non-positive signed CAD volume: body index=${b.index}, name=${JSON.stringify(b.cadName)}, signedVolumeMm3=${b.volumeMm3}. Probe measurements do not establish overlap completeness.`, specHash: "", current: true });
			findings.push({ ...observation, code: `signed-cad-volume:${b.index}` });
		}
		for (const b of g.bodies.filter(b => b.boundaryShellCount > 1)) findings.push({ code: `shells:${b.index}`, severity: "warning", evidence: [`${b.cadName}: ${b.boundaryShellCount} boundary shells`], explanation: "Multiple shells can indicate a cavity; this alone does not prove a defect or a connected flow passage.", actions: [action("cavity", "Inspect sections and intended fluid connectivity", "Check whether a separate fluid body or external CAD preparation is required.")] });
		findings.push({ code: "probe-limits", severity: "info", evidence: g.limitations, explanation: "Bounding-box extents are not local wall thickness; sampled sections do not prove full topology or periodicity.", actions: [] });
	}
	const resource = input.resources;
	if (resource?.resourceAssessment) {
		for (const f of resource.resourceAssessment.findings) findings.push({ code: f.code, severity: f.level, evidence: [f.message], explanation: "Use the stated scope and assumptions; unknown resource costs are not measured zero or proof of feasibility.", actions: resource.resourceAssessment.recommendations.map(r => action(r.id, r.title, r.detail, r.assumptions)) });
	} else if (resource && !resource.fitsBudget) findings.push(diagnoseFailure({ stage: "resource estimate", message: `Resource budget: ${resource.memoryGB} GB solver estimate; ${resource.cells} cells exceed a configured limit.`, specHash: "", current: true }));
	for (const conflict of resource?.conflicts ?? []) findings.push(diagnoseFailure({ stage: "resource constraint", message: conflict, specHash: "", current: true }));
	const meshes = input.meshOptions;
	if (meshes && !meshes.options.some(o => o.available && o.fits)) {
		findings.push(diagnoseFailure({ stage: "mesh options", message: `No available mesh fits the ${meshes.memoryBudgetGB} GB solver memory budget.`, specHash: "", current: true }));
		for (const o of meshes.options.filter(o => !o.available && o.reason).slice(0, 10)) findings.push(diagnoseFailure({ stage: o.label, message: o.reason!, specHash: "", current: true }));
	}
	const failures = [...(input.failures ?? []), ...(input.failure ? [input.failure] : [])];
	for (const [i, f] of failures.entries()) if (!failures.slice(0, i).some(prior => prior.stage === f.stage && prior.message === f.message)) findings.push(diagnoseFailure(f));
	for (const check of input.checks ?? []) if (check.status === "fail" || check.status === "warning") findings.push(diagnoseFailure({ stage: check.name, message: check.detail, specHash: "", current: true, severity: check.status === "fail" ? "error" : "warning" }));
	return { schemaVersion: 1, status: findings.some(f => f.severity === "error") ? "needs-changes" : "needs-review", physics, questions,
		findings, geometry: input.geometry, resources: resource, meshOptions: meshes,
		nextStep: "Explain the evidence and proposed changes. Do not change physics, repeat an unchanged failed job, or start a full calculation without the existing review and mesh gates.",
		limits: ["This is a feasibility review, not a guarantee of accuracy or completion.", "Resource savings for unmeasured alternatives are unknown.", "No solver, CAD rewrite or spec mutation is performed by this report."] };
}
