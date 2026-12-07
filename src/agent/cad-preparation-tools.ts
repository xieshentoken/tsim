import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { CadPreparationControl, CadRepairPlan, CadRepairView } from "../app/shared/cad-workflow.ts";
import { isManagedRepairPath } from "../engine/cad/repair-path.ts";
import { LocalOverlapSelection } from "../engine/cad/local-overlap.ts";
import { LocalBoundarySelection } from "../engine/cad/local-boundary.ts";
import { PcurveExceptionRequest } from "../engine/cad/pcurve-exception.ts";
import { fitPlanFromReport, PcurveFitSelection } from "../engine/cad/pcurve-fit.ts";
import { CadPcurveTrialBlocked } from "../app/shared/cad-pcurve-trial.ts";
import type { WorkerRunOptions } from "../engine/cad/worker-process.ts";
import type { SimulationEngine } from "../engine/types.ts";
import { diagnosticText } from "./diagnostic-tools.ts";
import { meshToolProgress, reportMeshToolStop } from "./mesh-progress.ts";
import type { ProjectState } from "./project-state.ts";
import { CAD_PREPARATION_TOOL, cadPreparationInterface } from "./cad-tool-interface.ts";
import { providerSafeSchema } from "./tool-schema.ts";

const point = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const evidenceId = Type.String({ minLength: 36, maxLength: 36 });
const proposal = {
	sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	probeEvidenceId: evidenceId,
	description: Type.String({ minLength: 1, maxLength: 2000 }),
};
const boundsMm = Type.Object({ min: point, max: point }, { additionalProperties: false });
const repairParameters = Type.Union([Type.Object({
	...proposal,
	boundsMm,
	strategy: Type.Optional(Type.Literal("overlap-trim")),
	retainBodyIndex: Type.Integer({ minimum: 0 }),
	trimBodyIndex: Type.Integer({ minimum: 0 }),
	backend: Type.Optional(Type.Literal("assembly")),
	overlapEvidenceId: Type.Optional(Type.String({ minLength: 36, maxLength: 36,
		description: "Saved measure_overlap evidence ID. Use this for a verified local Boolean to generate and submit the protection JSON automatically." })),
}, { additionalProperties: false }), Type.Object({
	...proposal,
	boundsMm,
	strategy: Type.Literal("pcurve-reprojection"),
	bodyIndex: Type.Integer({ minimum: 0 }),
	cadValidityEvidenceId: evidenceId,
}, { additionalProperties: false }), Type.Object({
	...proposal,
	strategy: Type.Literal("edge-surface-reconstruction"),
	bodyIndices: Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1, maxItems: 8 }),
	cadValidityEvidenceId: evidenceId,
	protectionAttachmentId: Type.Optional(Type.String({ description: "ID of the protection JSON the user sent in this task. The app reads the original bytes." })),
	deriveProtection: Type.Optional(Type.Enum(["preserve-original-geometry", "preserve-paired-guide"], {
		description: "Measure repairs and generate the task's protection JSON. Use preserve-paired-guide with pairedEdgeIndex for two verified trims on one original edge. Omit protectionAttachmentId.",
	})),
	pairedEdgeIndex: Type.Optional(Type.Integer({ minimum: 1 })),
	pcurveException: Type.Optional(PcurveExceptionRequest),
	pcurveFitReceiptSha256: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$",
		description: "A strictly verified diagnose_pcurve_fit receipt on this exact edge and face scope." })),
}, { additionalProperties: false })]);

function reviewPlan(plan: CadRepairPlan) {
	if (plan.strategy !== "edge-surface-reconstruction") {
		if (plan.strategy === "pcurve-reprojection" || plan.strategy === "protected-healing" || !plan.measuredOverlap) return plan;
		const { measuredOverlap, ...scope } = plan;
		const { manifest, sha256 } = measuredOverlap;
		return { ...scope, measuredOverlap: { sha256, overlapEvidenceId: manifest.overlapEvidenceId, volumeMm3: manifest.volumeMm3,
			components: manifest.components, protectedFaces: manifest.protectedTrim.faceIndices.length,
			protectedEdges: manifest.protectedTrim.edgeIndices.length } };
	}
	const { protection, generatedProtection, ...scope } = plan;
	return { ...scope, ...(generatedProtection && { generatedProtection: {
		...generatedProtection,
		bodies: generatedProtection.bodies.map(body => ({
			bodyIndex: body.bodyIndex, fittedTrimCount: body.fits.length,
			failedFacesBefore: body.failedFacesBefore, failedFacesAfter: body.failedFacesAfter,
			deferredCount: body.deferred.length, deferred: body.deferred.slice(0, 16),
		})),
	} }), ...(protection && {
		protection: {
			contacts: protection.contacts?.length ?? 0,
			gapSamples: protection.gaps?.reduce((total, group) => total + group.rays.length, 0) ?? 0,
			referenceGapSamples: protection.referenceGaps?.reduce((total, group) => total + group.rays.length, 0) ?? 0,
			referenceJunctions: protection.referenceGaps?.filter(group => group.junction).length ?? 0,
			occupancyPoints: protection.occupancy?.length ?? 0,
			overlapWindows: protection.overlapWindows?.length ?? 0,
			naturalInterfaces: protection.naturalInterfaces?.length ?? 0,
			naturalInterfaceSamples: protection.naturalInterfaces?.reduce((total, row) => total +
				row.charts.reduce((sum, chart) => sum + chart.rays.length, 0), 0) ?? 0,
			pairedConicContacts: protection.pairedConicTrims?.facePairs.length ?? 0,
			pairedConicEdgePairs: protection.pairedConicTrims?.boundaryPairs.length ?? 0,
			...(protection.exteriorGuideTrims && { exteriorGuideTrims: {
				count: protection.exteriorGuideTrims.rows.length,
				rows: protection.exteriorGuideTrims.rows.map(({ bodyIndex, edgeIndex, targetFaceIndex, sourceStepEdgeEntity }) =>
					({ bodyIndex, edgeIndex, targetFaceIndex, sourceStepEdgeEntity })),
			} }),
			...(protection.pairedConicJunction && { pairedConicJunction: {
				bodyIndices: protection.pairedConicJunction.bodyIndices,
				vertexIndex: protection.pairedConicJunction.movingCorner.vertexIndex,
			} }),
		},
	}) };
}

function reviewStatus(view: CadRepairView) {
	if (view.plan.strategy !== "edge-surface-reconstruction") return { ...view, plan: reviewPlan(view.plan) };
	const { candidate, failure } = view;
	const diagnostics = view.diagnostics ?? failure?.diagnostics;
	const review = { ...view, plan: reviewPlan(view.plan), diagnostics, failure: diagnostics && failure ? {
		phase: failure.phase, runtimeStatus: failure.runtimeStatus, evidenceId: failure.evidenceId, evidenceFile: failure.evidenceFile,
		diagnosticNote: failure.diagnosticNote,
	} : failure };
	if (candidate?.schemaVersion !== 4) return review;
	const { bodyMapping, operation: _operation, ...evidence } = candidate;
	return { ...review, candidate: { ...evidence, mappedOccurrences: bodyMapping.length } };
}

export function cadPreparationTools({ engine, state, cadWorkflow }: { engine: SimulationEngine; state: ProjectState; cadWorkflow?: CadPreparationControl }) {
	let active = false;
	const parameters = Type.Object({
		action: Type.Enum(["inspect", "diagnose_validity", "measure_overlap", "measure_boundary", "diagnose_pcurve_fit", "mesh", "propose_repair", "repair_status", "repair", "repair_and_mesh"]),
		file: Type.Optional(Type.String({ description: "Project-relative STEP for inspection, measurement or a repair proposal. Defaults to the current STEP." })),
		repair: Type.Optional(repairParameters),
		overlap: Type.Optional(LocalOverlapSelection),
		boundary: Type.Optional(LocalBoundarySelection),
		pcurveFit: Type.Optional(PcurveFitSelection),
		validity: Type.Optional(Type.Object({
			sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
			bodyIndices: Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1, maxItems: 8 }),
			compareDefaultStep: Type.Optional(Type.Boolean({ description: "Measure an independent no-edit default STEP exchange baseline for the chosen bodies." })),
		}, { additionalProperties: false })),
		separatedRegions: Type.Optional(Type.Array(Type.String({ pattern: "^[a-z][a-zA-Z0-9_]*$" }), {
			minItems: 1, maxItems: 256, description: "Supply every region ID only when the user confirms these regions must have zero shared faces.",
		})),
	}, { additionalProperties: false });
	const toolInterface = cadPreparationInterface(providerSafeSchema(parameters));
	return [defineTool({
		name: CAD_PREPARATION_TOOL,
		label: "Prepare CAD and verify conformal mesh",
		description: "Read cad-preparation for STEP inspection and local repair. diagnose_validity records native defects. measure_boundary measures an original guide, supports, face-side parameter curves and wires. diagnose_pcurve_fit uses saved boundary, probe and validity evidence for one original edge. It reports each selected side's default and effective search goal in mm, best measured full-edge deviation and worst point, and strict native and STEP readback checks. Compare default and auto or explicit targets inside the original edge tolerance. If proposalEligible, pass its pcurveFitReceiptSha256 to propose_repair with the same source and scope. Use preserve-original-geometry for one side or preserve-paired-guide and pairedEdgeIndex for both sides. Earlier protected paired trims still require a user-confirmed pcurveException. measure_overlap performs a read-only local 3D Boolean. propose_repair generates supported protection JSON and submits the desktop approval card. repair_status reports the registered interface version, actions and saved diagnostics. Desktop approval controls candidate creation and adoption. Use prepare_openfoam_case for a checked Case.",
		parameters,
		async execute(_id, input, signal, onUpdate) {
			const reply = <T>(details: T) => ({ content: [{ type: "text" as const, text: diagnosticText(details) }], details });
			if (input.action === "repair" || input.action === "repair_and_mesh") {
				return reply({ status: "blocked", stage: "repair-approval", problems: ["Use propose_repair to present a plan. Approve candidate creation in the local CAD review card."] });
			}
			if (active) throw new Error("CAD preparation is already running in this task.");
			const hash = state.hash();
			let stage = "geometry-verification";
			const progress = meshToolProgress(onUpdate, signal);
			const options: WorkerRunOptions = { signal, onProgress: event => { stage = event.phase; progress(event); } };
			active = true;
			try {
				signal?.throwIfAborted();
				if (input.validity && input.action !== "diagnose_validity") throw new Error("Validity inputs apply only to diagnose_validity.");
				if (input.overlap && input.action !== "measure_overlap") throw new Error("Overlap inputs apply only to measure_overlap.");
				if (input.boundary && input.action !== "measure_boundary") throw new Error("Boundary inputs apply only to measure_boundary.");
				if (input.pcurveFit && input.action !== "diagnose_pcurve_fit") throw new Error("Numerical fit selection applies only to diagnose_pcurve_fit.");
				if (input.separatedRegions && input.action !== "mesh") throw new Error("Separated regions apply only to strict mesh preparation.");
				if (input.action === "repair_status") {
					if (input.file || input.repair) throw new Error("Repair status belongs to the current local task.");
					const result = cadWorkflow?.readRepairStatus ? await cadWorkflow.readRepairStatus(signal) : cadWorkflow?.view();
					const pcurveTrial = cadWorkflow?.pcurveTrial?.();
					const pcurveFit = cadWorkflow?.pcurveFit?.();
					const findings = { ...(pcurveTrial && { pcurveTrial }), ...(pcurveFit && { pcurveFit }) };
					return result ? reply({ toolInterface, ...reviewStatus(result), status: result.stale ? "blocked" : result.stage, ...findings })
						: reply({ toolInterface, status: "no_review", message: "This task has no saved CAD repair review.", ...findings });
				}
				if (input.action === "propose_repair") {
					if (!cadWorkflow || !input.repair) throw new Error("A repair proposal requires current probe evidence and the local CAD review card.");
					const plan = await cadWorkflow.propose({ ...input.repair, file: input.file }, signal, options.onProgress);
					const pcurveTrial = plan.strategy === "edge-surface-reconstruction" && plan.pcurveException
						? cadWorkflow.pcurveTrial?.(plan.pcurveException.receiptSha256) : undefined;
					return reply({ status: "repair_review", plan: reviewPlan(plan), ...(pcurveTrial && { pcurveTrial }),
						next: "Review the selected instances and edit scope in the CAD review card." });
				}
				if (input.repair) throw new Error("Repair options apply only to propose_repair.");
				if (input.action === "diagnose_pcurve_fit") {
					if (!input.pcurveFit) throw new Error("Provide the original edge, selected faces and saved geometry evidence for the fit diagnostic.");
					if (!cadWorkflow?.diagnosePcurveFit) throw new Error("The native CAD fit diagnostic is unavailable in this task.");
					const pcurveFit = await cadWorkflow.diagnosePcurveFit(input.file, input.pcurveFit, options);
					return reply({ status: "fit_diagnostic", proposalEligible: !!fitPlanFromReport(pcurveFit.receipt.report), pcurveFit });
				}
				if (input.action === "measure_boundary") {
					if (!input.boundary || !engine.measureLocalBoundary) throw new Error("Select one STEP occurrence and its native edges in a CAD-enabled task.");
					const file = cadWorkflow?.sourceFile(input.file) ?? input.file;
					if (!file) throw new Error("Select the frozen project STEP.");
					const evidence = await engine.measureLocalBoundary({ ...input.boundary, file }, options);
					if (state.hash() !== hash) throw new Error("The task setup changed during boundary measurement.");
					return reply(evidence);
				}
				if (input.action === "measure_overlap") {
					if (!input.overlap) throw new Error("Provide two selected source bodies and an XYZ measurement window.");
					if (!engine.measureLocalOverlap) throw new Error("Local Boolean measurement is unavailable in this engine.");
					const file = cadWorkflow?.sourceFile(input.file) ?? input.file;
					if (!file) throw new Error("Choose the project STEP for local overlap measurement.");
					const evidence = await engine.measureLocalOverlap({ ...input.overlap, file }, options);
					if (state.hash() !== hash) throw new Error("The task setup changed while the STEP overlap was measured.");
					const { nearbyEntities, ...compact } = evidence;
					const next = evidence.repairEligible
						? "If the user authorized a repair proposal, submit propose_repair with this overlapEvidenceId, the same bounds, and the retained and trimmed owners from the user's rules."
						: "Report the measured result and its limits. A protection JSON and review require a verified positive intersection fully contained in the window.";
					return { content: [{ type: "text" as const, text: diagnosticText({ ...compact, next }) }], details: evidence };
				}
				if (input.action === "inspect" || input.action === "diagnose_validity") {
					const geometry = state.draft.geometry as { kind?: unknown; file?: string; format?: unknown } | undefined;
					const file = cadWorkflow?.sourceFile(input.file) ?? input.file ?? (geometry?.kind === "cad" && geometry.format !== "stl" ? geometry.file : undefined);
					if (!file) throw new Error("Choose a project STEP or provide its project-relative file path.");
					if (input.action === "diagnose_validity") {
						if (!input.validity) throw new Error("Native CAD diagnosis needs the STEP hash and selected body indices from a current probe.");
						if (!engine.diagnoseCadValidity) throw new Error("Native CAD validity diagnosis is unavailable in this engine.");
						const report = await engine.diagnoseCadValidity({ file, ...input.validity }, options);
						if (state.hash() !== hash) throw new Error("The task setup changed while the STEP was diagnosed.");
						const originalClear = report.coverage.complete && report.bodies.every(body => body.standard && body.exact);
						const comparison = input.validity.compareDefaultStep ? report.defaultStepComparison : undefined;
						const defaultStepStatus = !input.validity.compareDefaultStep ? undefined :
							comparison?.bodies.some(body => body.status === "compared" && body.readback && (!body.readback.standard || !body.readback.exact))
								? "observed-invalid"
								: input.validity.bodyIndices.every(index => comparison?.bodies.some(body => body.bodyIndex === index &&
									body.status === "compared" && body.readback?.standard && body.readback.exact && body.readback.coverage.complete))
									? "observed-valid" : "unknown";
						const clear = originalClear && (defaultStepStatus === undefined || defaultStepStatus === "observed-valid");
						const details = { ...report, status: clear ? "inspected" : "blocked", stage, clear,
							...(defaultStepStatus && { originalClear, defaultStepStatus }) };
						const bodies = report.bodies.map(body => ({ ...body, faces: body.faces.slice(0, 6).map(face => ({
							...face, edges: face.edges.slice(0, 4),
						})) }));
						return { content: [{ type: "text" as const, text: diagnosticText({ ...details, bodies, omittedFindings: "See the saved native report for the complete bounded findings." }) }], details };
					}
					if (!engine.inspectGeometry) throw new Error("STEP inspection is unavailable in this engine.");
					const report = await engine.inspectGeometry(file, options);
					if (state.hash() !== hash) throw new Error("The task setup changed while the STEP was inspected.");
					const clear = report.overlapCheck?.complete === true && !report.geometryIssues?.length && !report.overlaps.length;
					return reply({ status: clear ? "inspected" : "blocked", stage, file, clear, report });
				}
				const spec = state.spec();
				const errors = state.issues().filter(issue => issue.level === "error");
				if (input.file !== undefined) throw new Error("Mesh preparation uses the current configured STEP.");
				if (!spec || spec.geometry.kind !== "cad" || errors.length) {
					return reply({ status: "blocked", stage: "mesh-setup", problems: errors.length ? errors : ["Complete the current CAD simulation setup before preparing its OpenFOAM mesh."] });
				}
				if (isManagedRepairPath(spec.geometry.file)) throw new Error("Prepare the adopted revision in the CAD review card.");
				if (!engine.prepareConformalMesh) throw new Error("Isolated OpenFOAM mesh preparation is unavailable in this engine.");
				const prepared = await engine.prepareConformalMesh({ ...spec, geometry: spec.geometry }, { ...options, strictMesh: true, ...(input.separatedRegions && { separatedRegions: input.separatedRegions }) });
				if (prepared.failureCode === "timeout") progress({ phase: "mesh-timeout", elapsedMs: 0, details: {} });
				if (state.hash() !== hash) return reply({ ...prepared, status: "blocked", problems: [...prepared.problems, "The setup changed. The saved result applies only to the isolated snapshot."] });
				return reply(prepared);
			} catch (error) {
				reportMeshToolStop(progress, error, signal);
				if (signal?.aborted) throw error;
				if (error instanceof CadPcurveTrialBlocked) return reply({ status: "blocked", stage: error.receipt.trial.phase,
					problems: [error.message], pcurveTrial: error.receipt });
				return reply({ ...(input.action === "repair_status" && { toolInterface }),
					status: "blocked", stage, problems: [error instanceof Error ? error.message : String(error)] });
			} finally { active = false; }
		},
	})];
}
