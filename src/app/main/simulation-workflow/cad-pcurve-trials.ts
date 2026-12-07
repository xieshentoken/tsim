import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { PcurveExceptionRequest, type PcurveTrial } from "../../../engine/cad/pcurve-exception.ts";
import type { ReconstructionJob } from "../../../engine/cad/reconstruction.ts";
import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker-process.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { CadRepairPlan } from "../../shared/cad-workflow.ts";
import { CadPcurveTrialBlocked, type CadPcurveTrialReceipt } from "../../shared/cad-pcurve-trial.ts";
import { measureCadProtection } from "./cad-measured-protection.ts";
import { pcurveAuthorizationHash, pcurveHistory, verifyPcurveAuthorization, verifyPcurveBoundary,
	type CadConversation, type PriorCadProtection } from "./cad-pcurve-authorization.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";
import type { CadRepairStore } from "./cad-repair-store.ts";

/** Keeps scoped trials independent from the current approval card and its historical receipts. */
export class CadPcurveTrials {
	private readonly store: CadRepairStore;
	private readonly workflow: WorkflowDraftStore;
	private conversation?: CadConversation;

	constructor(store: CadRepairStore, workflow: WorkflowDraftStore) {
		this.store = store;
		this.workflow = workflow;
	}

	bindConversation(conversation: CadConversation) { this.conversation = conversation; }

	async measure(engine: SimulationEngine, job: Omit<ReconstructionJob, "protection" | "pcurveException"> & { pairedEdgeIndex: number },
		request: PcurveExceptionRequest, instancePath: string[], basis: { workflowRevision: number; specHash: string },
		readPrior: () => PriorCadProtection[], options: WorkerRunOptions, assertCurrent: () => void) {
		if (!Value.Check(PcurveExceptionRequest, request)) throw new Error("Invalid parameter-curve exception selection.");
		const draft = this.workflow.get();
		if (draft.model?.projectFile !== job.file || draft.model.sha256 !== job.sourceSha256) {
			throw new Error("The parameter-curve exception requires the selected frozen STEP in this task.");
		}
		const scope = { sourceSha256: job.sourceSha256, bodyIndex: job.bodyIndices[0]!, edgeIndex: job.pairedEdgeIndex,
			faceIndices: [...request.faceIndices].sort((a, b) => a - b) as [number, number], instancePath };
		if (scope.faceIndices[0] === scope.faceIndices[1]) throw new Error("Select two different incident faces for the exception.");
		const authorization = verifyPcurveAuthorization(this.conversation, request.userMessageId, scope);
		const boundary = this.readBoundary(request.boundaryEvidenceId);
		const measured = verifyPcurveBoundary(boundary, request, job.file, scope);
		const prior = readPrior();
		const { protectedBodyPairs, ...history } = pcurveHistory(prior, scope);
		const receipt: Omit<CadPcurveTrialReceipt, "trial"> = {
			version: 1, taskId: this.workflow.taskId, sourceFile: job.file, ...basis, request, authorization,
			guard: { ...scope, authorizationSha256: "", protectedBodyPairs }, ...history, boundarySha256: boundary.hash,
			probeEvidenceId: job.geometryProbeEvidenceId, cadValidityEvidenceId: job.cadValidityEvidenceId, evidenceHashes: job.evidenceHashes,
			...(job.pcurveFit && { fitPlan: job.pcurveFit }),
		};
		const guard = receipt.guard;
		guard.authorizationSha256 = pcurveAuthorizationHash(receipt);
		const previous = this.latest();
		if (previous?.guard.authorizationSha256 === guard.authorizationSha256 && previous.trial.phase !== "review_ready" &&
			isDeepStrictEqual(previous.fitPlan, job.pcurveFit)) {
			throw new CadPcurveTrialBlocked(previous);
		}
		const saved: { receipt?: CadPcurveTrialReceipt; digest?: string } = {};
		const record = (trial: PcurveTrial) => {
			options.signal?.throwIfAborted();
			assertCurrent();
			this.verifyContext(receipt, readPrior());
			saved.receipt = { ...receipt, trial: { ...trial, sides: trial.sides.map(side => {
				const support = measured.incidentFaces.find(face => face.faceIndex === side.faceIndex)?.supportSamples;
				return support ? { ...side, supportSample: { distanceMm: support.maxDistanceMm, pointMm: support.pointMm } } : side;
			}) as PcurveTrial["sides"] } };
			saved.digest = this.store.writePcurveTrial(saved.receipt);
		};
		try {
			const generated = await measureCadProtection(engine, this.workflow, { ...job, pcurveException: guard },
				prior.map(rule => rule.protection), options, record);
			if (saved.receipt?.trial.phase !== "review_ready" || !saved.digest) throw new Error("The approved scope has no native trial receipt.");
			return { ...generated, pcurveException: { guard, receiptSha256: saved.digest } };
		} catch (error) {
			if (saved.digest && saved.receipt && saved.receipt.trial.phase !== "review_ready") throw new CadPcurveTrialBlocked(saved.receipt);
			throw error;
		}
	}

	latest() { return this.store.readPcurveTrial(); }

	verify(plan: Extract<CadRepairPlan, { strategy: "edge-surface-reconstruction" }>, prior: PriorCadProtection[]): void {
		const reference = plan.pcurveException;
		if (!reference) return;
		const receipt = this.store.readPcurveTrial(reference.receiptSha256);
		if (!receipt || receipt.trial.phase !== "review_ready" || receipt.sourceFile !== plan.sourceFile ||
			receipt.specHash !== plan.specHash || receipt.workflowRevision !== plan.workflowRevision ||
			receipt.probeEvidenceId !== plan.probeEvidenceId || receipt.cadValidityEvidenceId !== plan.cadValidityEvidenceId ||
			!isDeepStrictEqual(receipt.evidenceHashes, plan.evidenceHashes) || !isDeepStrictEqual(receipt.guard, reference.guard) ||
			!isDeepStrictEqual(receipt.fitPlan, plan.pcurveFit?.settings) ||
			plan.protection?.exteriorGuideTrims?.rows.some(row => row.sourceStepEdgeEntity !== receipt.trial.sourceStepEdgeEntity)) {
			throw new Error("The parameter-curve exception no longer matches the reviewed CAD plan.");
		}
		this.verifyContext(receipt, prior);
	}

	private verifyContext(receipt: Omit<CadPcurveTrialReceipt, "trial">, prior: PriorCadProtection[]): void {
		const { guard, request } = receipt;
		const measured = this.readBoundary(request.boundaryEvidenceId);
		verifyPcurveBoundary(measured, request, receipt.sourceFile, guard);
		const history = pcurveHistory(prior, guard);
		if (measured.hash !== receipt.boundarySha256 || history.historySha256 !== receipt.historySha256 ||
			!isDeepStrictEqual(history.historicalProtections, receipt.historicalProtections) ||
			!isDeepStrictEqual(history.protectedBodyPairs, guard.protectedBodyPairs) ||
			!isDeepStrictEqual(verifyPcurveAuthorization(this.conversation, request.userMessageId, guard), receipt.authorization) ||
			pcurveAuthorizationHash(receipt) !== guard.authorizationSha256) {
			throw new Error("The parameter-curve exception's conversation, boundary evidence or historical protections changed after review.");
		}
	}

	private readBoundary(id: string) {
		return readCadEvidence(this.store.projectDir, `${CAD_EVIDENCE_AREA}/evidence/${id}.json`, PROBE_LIMITS.maxOutputBytes);
	}
}
