import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { fitPlanFromReport, PCURVE_FIT_PROFILE, PcurveFitSelection, type PcurveFitQuery } from "../../../engine/cad/pcurve-fit.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { boundReconstructionEvidence, type ReconstructionJob } from "../../../engine/cad/reconstruction.ts";
import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker-process.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { CadPcurveFitReceipt, CadPcurveFitReview } from "../../shared/cad-pcurve-fit.ts";
import { boundPcurveBoundary } from "./cad-pcurve-authorization.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";
import type { CadRepairStore } from "./cad-repair-store.ts";
import { jsonHash } from "./execution-store.ts";

type FitSource = Omit<ReconstructionJob, "protection" | "pcurveException" | "pcurveFit">;

/** Source-bound read-only fitting. Only the normal CAD proposal may use the resolved goals for a write. */
export class CadPcurveFits {
	private readonly store: CadRepairStore;
	private readonly workflow: WorkflowDraftStore;

	constructor(store: CadRepairStore, workflow: WorkflowDraftStore) {
		this.store = store;
		this.workflow = workflow;
	}

	async diagnose(engine: SimulationEngine, file: string, input: PcurveFitSelection, options: WorkerRunOptions) {
		if (!engine.measureExteriorProtection) throw new Error("The native CAD trim fitting tool is unavailable in this engine.");
		if (!Value.Check(PcurveFitSelection, input)) throw new Error("Select an original STEP edge and its measured face side or sides.");
		const request = { ...input, faceIndices: [...input.faceIndices].sort((a, b) => a - b), target: input.target ?? { mode: "default" as const } };
		await this.verifySelectedModel(file, request.sourceSha256, options.signal);
		const source = {
			file, sourceSha256: request.sourceSha256, bodyIndices: [request.bodyIndex],
			geometryProbeEvidenceId: request.probeEvidenceId, cadValidityEvidenceId: request.cadValidityEvidenceId,
		};
		const bound = () => boundReconstructionEvidence(source, this.readEvidence(request.probeEvidenceId), this.readEvidence(request.cadValidityEvidenceId));
		const selected = bound();
		const query: PcurveFitQuery = {
			edgeIndex: request.edgeIndex, faceIndices: request.faceIndices, instancePath: selected.bodies[0]!.instancePath, target: request.target,
		};
		const boundarySha256 = this.boundary(file, request, query);
		const basis: Omit<CadPcurveFitReceipt, "report"> = { version: 1, taskId: this.workflow.taskId, sourceFile: file,
			request, query, boundarySha256, evidenceHashes: selected.evidenceHashes };
		const key = jsonHash({ ...basis, profileVersion: PCURVE_FIT_PROFILE });
		const cached = this.store.readPcurveFitRequest(key);
		if (cached) {
			const { report: _report, ...saved } = cached.receipt;
			if (!isDeepStrictEqual(saved, basis)) throw new Error("The cached numerical trial identifies different source evidence.");
			this.store.markLatestPcurveFit(cached.receiptSha256);
			return cached;
		}
		const response = await engine.measureExteriorProtection({ ...source, evidenceHashes: selected.evidenceHashes,
			locks: [{ bodyIndex: request.bodyIndex, faceIndices: [], edgeIndices: [] }], fitDiagnostic: query }, options);
		if (!response.fitDiagnostic) throw new Error("The CAD worker returned no full-edge fit diagnostic.");
		options.signal?.throwIfAborted();
		await this.verifySelectedModel(file, request.sourceSha256, options.signal);
		if (this.boundary(file, request, query) !== boundarySha256 || !isDeepStrictEqual(bound().evidenceHashes, basis.evidenceHashes)) {
			throw new Error("The frozen STEP evidence changed during the numerical trial.");
		}
		return this.store.writePcurveFit({ ...basis, report: response.fitDiagnostic }, key);
	}

	forProposal(receiptSha256: string, source: FitSource, instancePath: string[]): CadPcurveFitReview {
		const saved = this.store.readPcurveFit(receiptSha256);
		const receipt = saved?.receipt;
		const model = this.workflow.get().model;
		if (!receipt || model?.projectFile !== source.file || model.sha256 !== source.sourceSha256 ||
			source.file !== receipt.sourceFile || source.sourceSha256 !== receipt.request.sourceSha256 ||
			source.bodyIndices.length !== 1 || source.bodyIndices[0] !== receipt.request.bodyIndex ||
			source.geometryProbeEvidenceId !== receipt.request.probeEvidenceId || source.cadValidityEvidenceId !== receipt.request.cadValidityEvidenceId ||
			!isDeepStrictEqual(instancePath, receipt.query.instancePath) || !isDeepStrictEqual(source.evidenceHashes, receipt.evidenceHashes) ||
			this.boundary(source.file, receipt.request, receipt.query) !== receipt.boundarySha256) {
			throw new Error("The fit diagnostic belongs to a different frozen STEP, occurrence or evidence revision.");
		}
		const settings = fitPlanFromReport(receipt.report);
		if (!settings) throw new Error("The fit diagnostic has no strictly validated native and STEP readback result for a proposal.");
		return { receiptSha256, settings };
	}

	private async verifySelectedModel(file: string, sha: string, signal?: AbortSignal) {
		const matches = () => {
			const model = this.workflow.get().model;
			return model?.projectFile === file && model.sha256 === sha;
		};
		if (!matches() || (await inspectedSource(projectStepFile(this.store.projectDir, file), signal)).sha256 !== sha || !matches()) {
			throw new Error("Select the current frozen source STEP for this task before diagnosing a fit.");
		}
	}

	private boundary(file: string, request: PcurveFitSelection, query: PcurveFitQuery) {
		const saved = this.readEvidence(request.boundaryEvidenceId);
		const edge = boundPcurveBoundary(saved, request.boundaryEvidenceId, file, { ...request, instancePath: query.instancePath });
		const measured = edge.incidentFaces.filter(face => (face.curveOnSurface?.maxDeviationMm ?? 0) > edge.toleranceMm)
			.map(face => face.faceIndex).sort((a, b) => a - b);
		if (edge.incidentFaces.length !== 2 || edge.incidentFaces.some(face => face.seam || !face.complete || !face.curveOnSurface) ||
			!isDeepStrictEqual(measured, query.faceIndices)) {
			throw new Error("The saved boundary must identify all failing, independently bound, non-seam sides on this finite guide.");
		}
		if (query.target.mode === "explicit" && query.target.targetMm >= edge.toleranceMm) {
			throw new Error("The explicit search target must stay below the original native edge tolerance.");
		}
		return saved.hash;
	}

	private readEvidence(id: string) {
		return readCadEvidence(this.store.projectDir, `${CAD_EVIDENCE_AREA}/evidence/${id}.json`, PROBE_LIMITS.maxOutputBytes);
	}
}
