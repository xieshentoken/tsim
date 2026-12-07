import { Value } from "typebox/value";
import { CadGeometry as ReviewGeometry } from "../../../spec/schema.ts";
import { randomUUID } from "node:crypto";
import { relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProjectState } from "../../../agent/project-state.ts";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { parseGeometryProbe, PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { validateOverlapRepairJob } from "../../../engine/cad/overlap-repair.ts";
import { cadDigest, cadEvidenceId, parseCadValidity, validateCadValidityJob } from "../../../engine/cad/cad-validity.ts";
import { validatePcurveRepairJob } from "../../../engine/cad/pcurve-repair.ts";
import { boundReconstructionEvidence, MAX_PROTECTION_BYTES, parseProtectionManifest } from "../../../engine/cad/reconstruction.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { GeometryWorkerError, type WorkerRunOptions } from "../../../engine/cad/worker-process.ts";
import type { LocalEngine } from "../../../engine/local-engine.ts";
import type { CadRepairMeshRequirements } from "../../../engine/cad/repair-mesh.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import { reconstructionJobFor, type CadPreparationControl, type CadRepairAction, type CadRepairPlan, type CadRepairProposal, type CadRepairView, type CadSetupVersion } from "../../shared/cad-workflow.ts";
import { savedCadTriage, unknownCadTriage } from "./cad-repair-triage.ts";
import { partialReconstructionFailure, recoverReconstructionReview } from "./cad-reconstruction-review.ts";
import { adoptionAssignments, draftCadSettings, repairSettings } from "./cad-repair-assignment.ts";
import { reviewFaceRebinding, saveReboundFaceGroups } from "./cad-face-rebinding.ts";
import { validateProtectedHealingJob } from "../../../engine/cad/protected-healing.ts";
import { CadRepairStore, cadRecordId, type CadRepairRecord } from "./cad-repair-store.ts";
import { measureCadProtection, preservedGeometry } from "./cad-measured-protection.ts";
import { CadPcurveTrials } from "./cad-pcurve-trials.ts";
import { CadPcurveFits } from "./cad-pcurve-fits.ts";
import type { CadPcurveFitReview } from "../../shared/cad-pcurve-fit.ts";
import type { PcurveFitSelection } from "../../../engine/cad/pcurve-fit.ts";
import type { CadConversation } from "./cad-pcurve-authorization.ts";
import type { CadPcurveReview } from "../../shared/cad-pcurve-trial.ts";
import { generateOverlapProtection, verifySavedOverlapProtection } from "./cad-overlap-protection.ts";
import { jsonHash } from "./execution-store.ts";
import { approvedLineage, readCadEvidence, reviewedLineage, verifyCandidateEvidence, verifyStepIdentity } from "./cad-repair-lineage.ts";

import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
const problemText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 3000);
const geometryPath = (draft: Record<string, unknown>) => {
	const geometry = draft.geometry as { kind?: unknown; file?: unknown; format?: unknown } | undefined;
	return geometry?.kind === "cad" && (!geometry.format || geometry.format === "step") && typeof geometry.file === "string" ? geometry.file : undefined;
};

function jobFor(plan: CadRepairPlan) {
	if (plan.strategy === "edge-surface-reconstruction") return reconstructionJobFor(plan);
	if (plan.strategy === "protected-healing") return { ...plan.operation, file: plan.sourceFile, sourceSha256: plan.sourceSha256 };
	const operation = { file: plan.sourceFile, sourceSha256: plan.sourceSha256, boundsMm: plan.boundsMm };
	return plan.strategy === "pcurve-reprojection"
		? { ...operation, bodyIndex: plan.body.index, cadValidityEvidenceId: plan.cadValidityEvidenceId }
		: { ...operation, retainBodyIndex: plan.retain.index, trimBodyIndex: plan.trim.index, backend: plan.backend,
			...(plan.measuredOverlap && { measuredOverlap: plan.measuredOverlap }) };
}

interface CadWorkflowOptions {
	state: ProjectState;
	workflow: WorkflowDraftStore;
	engine: SimulationEngine & Partial<Pick<LocalEngine, "inspectCadInventory">>;
	saveDraft(draft: Record<string, unknown>): void;
	onAdopted?(previousDraft: Record<string, unknown>): void;
	beforeAdoption?(): void;
	onProgress?: WorkerRunOptions["onProgress"];
}

/** One task-owned CAD approval record. Only the renderer may invoke act(). */
export class TaskCadWorkflow implements CadPreparationControl {
	private readonly store: CadRepairStore;
	private readonly pcurveTrials: CadPcurveTrials;
	private readonly pcurveFits: CadPcurveFits;
	private operation?: AbortController;
	private operationKind?: Exclude<CadRepairAction["kind"], "cad-cancel">;
	private legacyFailure?: { planId: string; evidenceId: string; value: NonNullable<CadRepairView["failure"]> };
	private readonly options: CadWorkflowOptions;
	private diagnosticDisplay?: Promise<CadRepairView | undefined>;

	constructor(options: CadWorkflowOptions) {
		this.options = options;
		this.store = new CadRepairStore(options.state.projectDir, options.workflow.taskId);
		this.pcurveTrials = new CadPcurveTrials(this.store, options.workflow);
		this.pcurveFits = new CadPcurveFits(this.store, options.workflow);
	}

	bindConversation(conversation: CadConversation) { this.pcurveTrials.bindConversation(conversation); }
	pcurveTrial(receiptSha256?: string) { return this.store.readPcurveTrial(receiptSha256); }
	pcurveFit() { return this.store.readPcurveFit(); }
	diagnosePcurveFit(file: string | undefined, selection: PcurveFitSelection, options: WorkerRunOptions) {
		if (this.operation) throw new Error("A CAD action is already running in this task.");
		return this.pcurveFits.diagnose(this.options.engine, this.sourceFile(file), selection, options);
	}

	sourceFile(file?: string): string {
		const selected = file ?? geometryPath(this.options.state.draft) ?? this.options.workflow.get().model?.projectFile;
		if (!selected) throw new Error("Choose a project STEP or provide its project-relative file path.");
		return relative(this.store.projectDir, projectStepFile(this.store.projectDir, selected)).split(sep).join("/");
	}

	propose = async (input: CadRepairProposal, signal?: AbortSignal, onProgress?: WorkerRunOptions["onProgress"]): Promise<CadRepairPlan> => {
		const { state, workflow } = this.options;
		const file = this.sourceFile(input.file);
		if (input.strategy === "edge-surface-reconstruction") {
			validateCadValidityJob({ ...input, file });
			if (!cadEvidenceId(input.cadValidityEvidenceId) ||
				(input.protectionAttachmentId !== undefined && !cadEvidenceId(input.protectionAttachmentId))) {
				throw new Error("Supply the saved native evidence and the exact protection attachment ID from this task.");
			}
			if (input.deriveProtection !== undefined &&
				(!["preserve-original-geometry", "preserve-paired-guide"].includes(input.deriveProtection) || input.protectionAttachmentId !== undefined)) {
				throw new Error("Measure a new protection scope or use the supplied attachment.");
			}
			const pairedGuide = input.deriveProtection === "preserve-paired-guide";
			if ((input.pairedEdgeIndex !== undefined) !== pairedGuide || (pairedGuide &&
				(input.bodyIndices.length !== 1 || !Number.isSafeInteger(input.pairedEdgeIndex) || input.pairedEdgeIndex! < 1))) {
				throw new Error("For two-sided protection select one occurrence and its original native edge.");
			}
			if (input.pcurveException && !pairedGuide) throw new Error("Apply a parameter-curve exception only to a paired trim on its original guide.");
			if (input.pcurveFitReceiptSha256 !== undefined && (!input.deriveProtection || input.bodyIndices.length !== 1)) {
				throw new Error("Use the numerical fit diagnostic to derive protection for the measured original edge.");
			}
		} else if (input.strategy === "protected-healing") validateProtectedHealingJob({ ...input, file });
		else if (input.strategy === "pcurve-reprojection") validatePcurveRepairJob({ ...input, file });
		else validateOverlapRepairJob({ ...input, file });
		if (!cadRecordId.test(input.probeEvidenceId) || typeof input.description !== "string" || !input.description.trim() || input.description.length > 2000) {
			throw new Error("Provide saved probe evidence and describe the local repair scope.");
		}
		const specHash = state.hash();
		const { revision: workflowRevision, model } = workflow.get();
		const lineage = await approvedLineage(this.store, file, input.sourceSha256, signal);
		const activeFile = geometryPath(state.draft);
		if (lineage.ancestors.length && activeFile && activeFile !== lineage.file && !lineage.ancestors.some(item => item.outputFile === activeFile)) {
			throw new Error("Continue only from a repair candidate that descends from the active STEP.");
		}
		if (model?.projectFile === lineage.file && model.sha256 !== lineage.sha256) throw new Error("The selected STEP differs from the conversation baseline. Select a current source.");
		const readEvidence = (id: string) => readCadEvidence(this.store.projectDir, `${CAD_EVIDENCE_AREA}/evidence/${id}.json`, PROBE_LIMITS.maxOutputBytes);
		const probeRecord = readEvidence(input.probeEvidenceId);
		const evidence = probeRecord.value as { file?: string; evidenceId?: string };
		const probe = parseGeometryProbe(evidence);
		if (evidence.evidenceId !== input.probeEvidenceId || evidence.file !== file || probe.source.sha256 !== input.sourceSha256) {
			throw new Error("The probe evidence belongs to a different STEP version.");
		}
		const base = { id: randomUUID(), sourceFile: file, sourceSha256: input.sourceSha256, workflowRevision, specHash,
			description: input.description.trim(), probeEvidenceId: input.probeEvidenceId,
			...(lineage.ancestors.length && { baseline: { file: lineage.file, sha256: lineage.sha256, revisions: lineage.ancestors.length } }),
		};
		let plan: CadRepairPlan;
		let generatedBytes: string | undefined;
		let previousPlanId: string | undefined;
		let measuringProtection = false;
		const readPrior = () => this.protectionHistory(input.sourceSha256);
		const priorProtections = () => readPrior().map(row => row.protection);
		if (input.strategy === "edge-surface-reconstruction") {
			const selected = boundReconstructionEvidence({ ...input, file, geometryProbeEvidenceId: input.probeEvidenceId },
				probeRecord, readEvidence(input.cadValidityEvidenceId));
			const id = input.protectionAttachmentId;
			const attached = id ? workflow.readSentJson(id, MAX_PROTECTION_BYTES) : undefined;
			let generated: Awaited<ReturnType<typeof measureCadProtection>> | undefined;
			let pcurveException: CadPcurveReview | undefined;
			let pcurveFit: CadPcurveFitReview | undefined;
			if (input.deriveProtection) {
				previousPlanId = this.current()?.plan.id;
				if (this.operation) throw new Error("A CAD action is already running in this task.");
				measuringProtection = true;
				const job = {
					file, sourceSha256: input.sourceSha256, bodyIndices: input.bodyIndices,
					geometryProbeEvidenceId: input.probeEvidenceId, cadValidityEvidenceId: input.cadValidityEvidenceId,
					evidenceHashes: selected.evidenceHashes,
					pairedEdgeIndex: input.pairedEdgeIndex,
				};
				if (input.pcurveFitReceiptSha256 !== undefined) {
					pcurveFit = this.pcurveFits.forProposal(input.pcurveFitReceiptSha256, job, selected.bodies[0]!.instancePath);
					const { targets, edgeIndex } = pcurveFit.settings;
					if (job.pairedEdgeIndex !== (targets.length === 2 ? edgeIndex : undefined)) {
						throw new Error("Request the same original guide and side count as the numerical fit diagnostic.");
					}
				}
				const measurementJob = { ...job, ...(pcurveFit && { pcurveFit: pcurveFit.settings }) };
				if (input.pcurveException) {
					const protectedTrial = await this.pcurveTrials.measure(this.options.engine, { ...measurementJob, pairedEdgeIndex: input.pairedEdgeIndex! },
						input.pcurveException, selected.bodies[0]!.instancePath, { specHash, workflowRevision }, readPrior,
						{ signal, onProgress }, () => {
							if (state.hash() !== specHash || workflow.get().revision !== workflowRevision || this.operation || previousPlanId !== this.current()?.plan.id) {
								throw new Error("The task setup or CAD review changed during the protected trial.");
							}
						});
					generated = protectedTrial;
					pcurveException = protectedTrial.pcurveException;
				} else generated = await measureCadProtection(this.options.engine, workflow, measurementJob, priorProtections(), { signal, onProgress });
				generatedBytes = generated.bytes;
			}
			const protection = generated?.protection ??
				(attached && parseProtectionManifest(attached.value, input.sourceSha256, input.bodyIndices));
			const paired = protection?.pairedConicTrims;
			if (paired && paired.bodyIndices.some((index, i) => !isDeepStrictEqual(
				selected.bodies.find(body => body.index === index)?.instancePath, paired.instancePaths[i]))) {
				throw new Error("The paired conic trim approval must identify the current frozen occurrence paths.");
			}
			const junction = protection?.pairedConicJunction;
			if (junction && junction.bodyIndices.some((index, side) => !selected.probe.bodies.some(body => body.index === index) ||
				!isDeepStrictEqual(selected.diagnosis.bodies.find(body => body.bodyIndex === index)?.instancePath, junction.instancePaths[side]))) {
				throw new Error("The retained guide and moving corner must both be measured on the current frozen STEP.");
			}
			plan = { ...base, strategy: input.strategy, cadValidityEvidenceId: input.cadValidityEvidenceId,
				bodies: selected.bodies, evidenceHashes: selected.evidenceHashes,
				...(pcurveException && { pcurveException }),
				...(pcurveFit && { pcurveFit }),
				...(id && attached && { protection, protectionAttachment: { id, name: attached.name, sha256: attached.sha256 } }),
				...(generated && { protection: generated.protection, generatedProtection: generated.generatedProtection,
					description: input.pairedEdgeIndex !== undefined
						? `Refit both measured trims on original edge ${input.pairedEdgeIndex}. Preserve the guide, solid boundaries, native tolerances and earlier protected geometry.`
						: "Refit the measured one-sided trims on their original guides. Preserve the solid boundaries, native tolerances and earlier protected geometry." }),
				settings: repairSettings(state.draft, selected.bodies.map(body => body.cadName)) };
		} else if (input.strategy === "protected-healing") {
			if (!cadEvidenceId(input.cadValidityEvidenceId)) throw new Error("Inspect the selected native body before proposing protected healing.");
			const saved = readEvidence(input.cadValidityEvidenceId);
			const receipt = saved.value as { file?: string; evidenceId?: string };
			const diagnosis = parseCadValidity(receipt);
			const native = diagnosis.bodies.find(body => body.bodyIndex === input.bodyIndex);
			const body = probe.bodies.find(body => body.index === input.bodyIndex);
			const { method, bodyIndex, selectedFaceIndices, protectedFaceIndices, protectedEdgeIndices, boundsMm, toleranceMm, approvedFreeEdgePairs } = input;
			const operation = { method, bodyIndex, selectedFaceIndices, protectedFaceIndices, protectedEdgeIndices, boundsMm, toleranceMm,
				...(approvedFreeEdgePairs && { approvedFreeEdgePairs }) };
			if (!body || native?.identity !== "geometry" || receipt.file !== file || receipt.evidenceId !== input.cadValidityEvidenceId ||
				diagnosis.source.sha256 !== input.sourceSha256 ||
				[...selectedFaceIndices, ...protectedFaceIndices].some(index => index > native.faceCount) ||
				[...protectedEdgeIndices, ...(approvedFreeEdgePairs ?? []).flat()].some(index => index > native.edgeCount)) {
				throw new Error("The requested faces or edges do not belong to the verified STEP occurrence.");
			}
			plan = { ...base, strategy: input.strategy, boundsMm, body, instancePath: native.instancePath, operation,
				cadValidityEvidenceId: input.cadValidityEvidenceId, nativeEvidenceSha256: saved.hash,
				settings: repairSettings(state.draft, [body.cadName]) };
		} else if (input.strategy === "pcurve-reprojection") {
			const body = probe.bodies.find(b => b.index === input.bodyIndex);
			const saved = readCadEvidence(this.store.projectDir, `${CAD_EVIDENCE_AREA}/evidence/${input.cadValidityEvidenceId}.json`, 8 * 1024 * 1024).value as { file?: string; evidenceId?: string };
			const diagnosis = parseCadValidity(saved);
			const native = diagnosis.bodies.find(b => b.bodyIndex === input.bodyIndex);
			if (!body || !native || saved.evidenceId !== input.cadValidityEvidenceId || saved.file !== file || diagnosis.source.sha256 !== input.sourceSha256) {
				throw new Error("Measure and diagnose the same body on the current STEP before proposing this repair.");
			}
			if (!diagnosis.coverage.complete || native.policy.status !== "pcurve_reprojection_possible") {
				throw new Error(native.policy.reason);
			}
			const outside = native.faces.some(({ boundsMm }) => !boundsMm || boundsMm.slice(0, 3).some((lo, i) =>
				lo < input.boundsMm.min[i] || boundsMm[i + 3] > input.boundsMm.max[i]));
			if (outside) throw new Error("The repair bounds must contain every affected face of the selected body.");
			plan = { ...base, boundsMm: input.boundsMm, strategy: input.strategy, body, cadValidityEvidenceId: input.cadValidityEvidenceId, instancePath: native.instancePath,
				settings: repairSettings(state.draft, [body.cadName]) };
		} else {
			const retain = probe.bodies.find(b => b.index === input.retainBodyIndex);
			const trim = probe.bodies.find(b => b.index === input.trimBodyIndex);
			if (!retain || !trim) throw new Error("Probe the retained and trimmed instances together before proposing this repair.");
			if (input.boundsMm.min.some((n, index) =>
				Math.max(n, retain.minMm[index], trim.minMm[index]) >= Math.min(input.boundsMm.max[index], retain.maxMm[index], trim.maxMm[index]))) {
				throw new Error("Repair bounds do not intersect both probed instances. Check the overlapping location in STEP millimetres.");
			}
			plan = { ...base, boundsMm: input.boundsMm, retain, trim, ...(input.backend && { backend: input.backend }),
				settings: repairSettings(state.draft, [retain.cadName, trim.cadName]) };
			if (input.overlapEvidenceId !== undefined) {
				if (workflow.get().fields.find(field => field.key === "repair.ownershipPolicy")?.status === "conflict") {
					throw new Error("Resolve the recorded conflict about which geometry to retain before submitting the repair.");
				}
				const generated = generateOverlapProtection(this.store.projectDir, { ...input, file }, input.overlapEvidenceId,
					retain, trim, priorProtections());
				generatedBytes = generated.bytes;
				plan = { ...plan, backend: "assembly", measuredOverlap: generated.measuredOverlap };
			}
		}
		signal?.throwIfAborted();
		if (state.hash() !== specHash || workflow.get().revision !== workflowRevision) throw new Error("The task setup changed while preparing the CAD review.");
		if (this.operation) throw new Error("A CAD action is already running in this task.");
		const existing = this.current();
		if (measuringProtection && previousPlanId !== existing?.plan.id) throw new Error("The CAD review changed during the protection measurement. Review the active plan.");
		if (existing && !["cancelled", "interrupted"].includes(existing.stage) && existing.plan.specHash === specHash && existing.plan.workflowRevision === workflowRevision &&
			jsonHash(jobFor(existing.plan)) === jsonHash(jobFor(plan)) &&
			(plan.strategy !== "edge-surface-reconstruction" ||
				(existing.plan.strategy === plan.strategy &&
					jsonHash(existing.plan.protectionAttachment ?? null) === jsonHash(plan.protectionAttachment ?? null) &&
					existing.plan.generatedProtection?.sha256 === plan.generatedProtection?.sha256))) {
			if (existing.stage === "blocked") throw new Error("Review the saved CAD findings and dismiss the blocked review in the desktop before proposing this operation again.");
			this.verifyProtection(existing.plan);
			return existing.plan;
		}
		const continuesCandidate = existing?.candidate?.outputFile === file;
		if (existing && ["review", "candidate"].includes(existing.stage) && !this.stale(existing) && !continuesCandidate) {
			throw new Error("Resolve or dismiss the existing CAD review before proposing another repair.");
		}
		if (existing?.adoptedSpecHash) this.store.saveAdopted(existing);
		if (generatedBytes !== undefined) {
			if (existing?.stage === "blocked") this.store.saveDismissed(existing);
			else if (existing && plan.strategy === "edge-surface-reconstruction" && (plan.pcurveException || plan.pcurveFit) &&
				existing.plan.sourceSha256 === plan.sourceSha256) {
				this.store.retainAttachedProtection(existing);
			}
			this.store.writeProtection(plan.id, generatedBytes);
		}
		this.store.write({ version: 1, taskId: workflow.taskId, plan, stage: "review" });
		return plan;
	};

	view(): CadRepairView | undefined {
		return this.viewRecord(this.current());
	}

	private viewRecord(record?: CadRepairRecord): CadRepairView | undefined {
		if (!record) return undefined;
		const stale = this.stale(record);
		const meshSetupProblems = record.adoptedSpecHash ? this.meshSetupProblems() : undefined;
		const { plan, problem, candidate, settings } = record;
		let failure = record.failure;
		if (plan.strategy === "edge-surface-reconstruction" && failure?.evidenceId && failure.reconstruction &&
			(!failure.reconstruction.bodyChecks || ((plan.protection?.pairedConicTrims || plan.protection?.pairedConicJunction) &&
				failure.reconstruction.candidatePublished === undefined))) {
			const { evidenceId } = failure;
			if (this.legacyFailure?.planId !== plan.id || this.legacyFailure.evidenceId !== evidenceId) {
				this.legacyFailure = { planId: plan.id, evidenceId, value: recoverReconstructionReview(this.store.projectDir, plan, failure) };
			}
			failure = this.legacyFailure.value;
		}
		const meshSpecHash = record.adoptedSpecHash ? this.options.state.hash() : undefined;
		const currentMesh = record.meshSpecHash === meshSpecHash;
		const stage = record.stage === "mesh_verified" && !currentMesh ? "adopted" : record.stage;
		const mesh = currentMesh ? record.mesh : undefined;
		const { adoptionProblem, adoptionReview } = record;
		return {
			plan, stage, stale, problem, candidate, failure, settings, adoptionProblem, adoptionReviewId: adoptionReview?.id,
			canRestoreHealing: !!this.healingRestoreDraft(record), faceRebinding: record.faceRebinding,
			...(stage === "candidate" && { currentSetup: this.setupVersion() }),
			meshSetupProblems, meshSpecHash, meshRevision: record.meshRevision ?? 0, mesh,
			separableRegions: record.adoptedSpecHash ? this.separableRegions(record) : undefined,
		};
	}

	/** Polling during execution uses the lightweight view. Coalesce idle display reads. */
	async displayRepairStatus(executing: boolean): Promise<CadRepairView | undefined> {
		if (executing || this.operation) return this.view();
		if (this.diagnosticDisplay) return this.diagnosticDisplay;
		const current = this.view();
		if (!current || current.stage === "review") return current;
		const read = this.readRepairStatus();
		this.diagnosticDisplay = read;
		try { return await read; }
		finally { if (this.diagnosticDisplay === read) this.diagnosticDisplay = undefined; }
	}

	/** Read existing diagnostics for the current review without launching a worker. */
	async readRepairStatus(signal?: AbortSignal): Promise<CadRepairView | undefined> {
		const record = this.store.read();
		const view = this.viewRecord(record);
		if (!record || !view || view.plan.strategy !== "edge-surface-reconstruction" ||
			!["review", "blocked", "cancelled", "mesh_failed", "mesh_verified"].includes(view.stage)) return view;
		const { plan, failure } = view;
		const hash = this.options.state.hash();
		const unavailable = (reason: string): CadRepairView => {
			const diagnostics = unknownCadTriage(plan, reason);
			return failure ? { ...view, failure: {
				phase: failure.phase, runtimeStatus: failure.runtimeStatus, evidenceId: failure.evidenceId, diagnostics,
			} } : { ...view, diagnostics };
		};
		// A changed setup expires the approval. Failure measurements still apply
		// to the same frozen STEP and reviewed operation.
		const historical = !!view.stale && record.stage === "blocked" && !!failure?.evidenceId &&
			(geometryPath(this.options.state.draft) ?? this.options.workflow.get().model?.projectFile) === plan.sourceFile;
		if (view.stale && !historical) return unavailable(view.stale);
		try {
			this.verifyProtection(plan);
			await reviewedLineage(this.store, plan, signal);
			let candidateSize: number | undefined;
			if (record.candidate) {
				verifyCandidateEvidence(this.store.projectDir, plan, record.candidate);
				const actual = await inspectedSource(projectStepFile(this.store.projectDir, record.candidate.outputFile), signal);
				if (actual.sha256 !== record.candidate.outputSha256) throw new Error("The adopted STEP changed after candidate verification.");
				candidateSize = actual.size;
			}
			this.verifyProtection(plan);
			const active = this.store.read();
			if (this.options.state.hash() !== hash || !active || !isDeepStrictEqual(active.plan, record.plan) || active.stage !== record.stage ||
				active.failure?.evidenceId !== record.failure?.evidenceId || active.meshRevision !== record.meshRevision ||
				this.stale(active) !== view.stale) {
				return this.viewRecord(active);
			}
			const diagnostics = savedCadTriage(this.store.projectDir, plan, record, hash, candidateSize);
			return failure ? { ...view, failure: { ...failure, diagnostics } } : { ...view, diagnostics };
		} catch (error) {
			signal?.throwIfAborted();
			return unavailable(`Could not verify the current CAD revision and its saved evidence. ${problemText(error)}`);
		}
	}

	private activeAdoption() {
		const file = geometryPath(this.options.state.draft);
		if (!file) return;
		const record = this.current();
		return record?.adoptedSpecHash && record.candidate?.outputFile === file ? record : this.store.adopted(file);
	}

	appliedCandidate() {
		const record = this.activeAdoption();
		if (record?.adoptedSpecHash && record.candidate && !this.stale(record)) {
			return {
				file: record.candidate.outputFile, sha256: record.candidate.outputSha256, sourceFile: record.plan.baseline?.file ?? record.plan.sourceFile,
				meshVerified: record.stage === "mesh_verified" && record.meshSpecHash === this.options.state.hash(),
			};
		}
	}

	private healingRestoreDraft(record: CadRepairRecord) {
		const { state, workflow } = this.options;
		if (!["pcurve-reprojection", "protected-healing"].includes(record.plan.strategy ?? "") || record.priorHealingGeometry === undefined ||
			!record.adoptedSpecHash || state.hash() !== record.adoptedSpecHash ||
			workflow.get().revision !== record.adoptionReview?.workflowRevision || this.stale(record)) return;
		const draft = { ...state.draft, geometry: record.priorHealingGeometry };
		if (jsonHash(draft) === record.adoptionReview.specHash && geometryPath(draft) === record.plan.sourceFile) return draft;
	}

	async restoreHealing(planId: string) {
		const record = this.current();
		if (this.operation || record?.plan.id !== planId || !record.candidate) throw new Error("Choose the current adopted healing candidate.");
		const draft = this.healingRestoreDraft(record);
		if (!draft) throw new Error("The setup has changed since healing. Review the current model and its assignments.");
		await verifyStepIdentity(this.store.projectDir, record.plan.sourceFile, record.plan.sourceSha256);
		if (this.operation || jsonHash(this.store.read()) !== jsonHash(record) || !this.healingRestoreDraft(record)) {
			throw new Error("The CAD review changed before restoring the original.");
		}
		const { state } = this.options;
		this.options.beforeAdoption?.();
		this.store.saveAdopted(record);
		this.options.saveDraft(draft);
		state.restoreDraft(draft, state.caseDir);
		this.store.write({ version: 1, taskId: record.taskId, plan: record.plan, stage: "cancelled",
			problem: "Restored original geometry and its reviewed assignments." });
	}

	/** Explicit edits keep the verified instance identities and expire prior mesh acceptance. */
	saveReviewedAssignments(next: Record<string, unknown>, save: () => void) {
		const record = this.activeAdoption();
		const previous = this.options.state.draft.geometry;
		const geometry = next.geometry;
		if (!record || jsonHash(previous) === jsonHash(geometry)) { save(); return; }
		if (this.stale(record) || !record.candidate || !record.frozenAssignments || !Value.Check(ReviewGeometry, previous) ||
			!Value.Check(ReviewGeometry, geometry) || geometry.file !== previous.file ||
			jsonHash({ ...geometry, bodies: [] }) !== jsonHash({ ...previous, bodies: [] }) ||
			jsonHash(geometry.bodies.map(({ role, material, ...body }) => body)) !== jsonHash(previous.bodies.map(({ role, material, ...body }) => body)))
			throw new Error("Review the candidate and its current instance assignments again.");
		const assignments = record.frozenAssignments.map(assignment => {
			const body = geometry.bodies.find(row => row.id === assignment.bodyId);
			if (!body) throw new Error("The native candidate instance lost its region assignment.");
			return { ...assignment, role: body.role, material: body.material };
		});
		save();
		this.store.write({ ...record, stage: "adopted", problem: undefined, adoptedGeometryHash: jsonHash(geometry),
			adoptedSpecHash: jsonHash(next), frozenAssignments: assignments, mesh: undefined, meshSpecHash: undefined, meshEvidenceSha256: undefined });
	}

	get busy() { return !!this.operation; }

	async verifyAppliedCandidate(signal?: AbortSignal): Promise<CadRepairMeshRequirements> {
		const record = this.activeAdoption();
		if (!record?.candidate || this.stale(record) || record.stage !== "mesh_verified" ||
			record.meshSpecHash !== this.options.state.hash() || !record.mesh?.evidenceFile ||
			record.mesh.mesh?.quality?.mode !== "strict" || record.mesh.mesh.quality.passed !== true) {
			throw new Error("Verify the adopted STEP mesh in the local CAD review before confirming a solver case.");
		}
		const saved = readCadEvidence(this.store.projectDir, record.mesh.evidenceFile, 8 * 1024 * 1024);
		const evidence = saved.value as { status?: unknown; sourceSha256?: unknown; strictMesh?: unknown };
		if (saved.hash !== record.meshEvidenceSha256 || evidence.status !== "mesh_verified" ||
			evidence.sourceSha256 !== record.candidate.outputSha256 || evidence.strictMesh !== true) {
			throw new Error("The strict mesh evidence no longer matches the adopted STEP.");
		}
		this.verifyProtection(record.plan);
		verifyCandidateEvidence(this.store.projectDir, record.plan, record.candidate);
		await Promise.all([
			verifyStepIdentity(this.store.projectDir, record.candidate.outputFile, record.candidate.outputSha256, signal),
			reviewedLineage(this.store, record.plan, signal),
		]);
		if (this.options.state.hash() !== record.meshSpecHash) throw new Error("The strict CAD mesh belongs to an earlier setup.");
		if (!record.expectedInterfaces) throw new Error("The strict mesh has no saved interface requirements.");
		return { expectedInterfaces: record.expectedInterfaces, separatedRegions: record.mesh.separationEvidence?.regions };
	}

	async verifyPreview(planId: unknown, candidate: boolean, signal?: AbortSignal): Promise<string> {
		const record = this.requireRecord(planId);
		const saved = candidate ? record.candidate : undefined;
		if (candidate && !saved) throw new Error("The repair candidate is unavailable for preview.");
		const file = saved?.outputFile ?? record.plan.sourceFile;
		await verifyStepIdentity(this.store.projectDir, file, saved?.outputSha256 ?? record.plan.sourceSha256, signal);
		return file;
	}

	cancel(planId: unknown): void {
		const record = this.requireRecord(planId);
		if (this.operation && (this.operationKind === "cad-create-candidate" || this.operationKind === "cad-prepare-mesh")) {
			this.operation.abort();
			return;
		}
		if (this.operation || !["review", "candidate", "blocked"].includes(record.stage)) throw new Error("This CAD action is no longer available.");
		if (record.stage === "blocked") this.store.saveDismissed(record);
		this.store.write({ ...record, stage: "cancelled" });
	}

	async act(action: Exclude<CadRepairAction, { kind: "cad-cancel" }>, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (this.operation) throw new Error("A CAD action is already running.");
		const record = this.requireRecord(action.planId);
		const stale = this.stale(record);
		if (stale && action.kind !== "cad-review-candidate") throw new Error(stale);
		if ((action.kind === "cad-create-candidate" && record.stage !== "review") ||
			(action.kind === "cad-review-candidate" && (record.stage !== "candidate" || !this.setupMatches(action) || (!!record.adoptionReview && !stale))) ||
			(action.kind === "cad-adopt" && (record.stage !== "candidate" || action.reviewedSettings !== true ||
				!record.adoptionReview || action.reviewId !== record.adoptionReview.id)) ||
			(action.kind === "cad-prepare-mesh" && (!record.adoptedSpecHash || action.specHash !== this.options.state.hash() ||
				action.meshRevision !== (record.meshRevision ?? 0) || record.stage === "meshing" ||
				(record.stage === "mesh_verified" && record.meshSpecHash === action.specHash)))) {
			throw new Error("This CAD action no longer matches a reviewable revision.");
		}
		const controller = this.operation = new AbortController();
		this.operationKind = action.kind;
		const opts = { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, onProgress: this.options.onProgress };
		try {
			if (action.kind === "cad-create-candidate") await this.createCandidate(record, opts);
			if (action.kind === "cad-review-candidate") await this.reviewCandidate(record, opts);
			if (action.kind === "cad-adopt") await this.adopt(record, opts);
			if (action.kind === "cad-prepare-mesh") await this.mesh(record, opts, action.separated === true, signal !== undefined);
		} finally {
			this.operation = undefined;
			this.operationKind = undefined;
		}
	}

	private current() {
		const record = this.store.read();
		if (!record || this.operation) return record;
		if (record.adoptionIntentHash) {
			const adopted = this.options.state.hash() === record.adoptionIntentHash;
			return this.store.write({ ...record, adoptionIntentHash: undefined, ...(adopted
				? { stage: "adopted", adoptedSpecHash: record.adoptionIntentHash, problem: undefined }
				: { problem: "Adoption was interrupted. Review the saved candidate before trying again." }) });
		}
		if (record.stage === "repairing") {
			const approved = this.store.recoverApproved(record.plan);
			if (approved) return this.store.write(approved);
		}
		if (record.stage === "repairing" || record.stage === "meshing") {
			return this.store.write({ ...record, stage: record.stage === "meshing" ? "mesh_failed" : "interrupted",
				problem: "The operation was interrupted. The saved review has been retained." });
		}
		return record;
	}

	private setupVersion(): CadSetupVersion {
		return { specHash: this.options.state.hash(), workflowRevision: this.options.workflow.get().revision };
	}

	private setupMatches(basis: CadSetupVersion): boolean {
		const current = this.setupVersion();
		return current.specHash === basis.specHash && current.workflowRevision === basis.workflowRevision;
	}

	private stale(record: CadRepairRecord): string | undefined {
		const { state } = this.options;
		if (record.adoptedSpecHash) {
			if (geometryPath(state.draft) !== record.candidate?.outputFile || jsonHash(state.draft.geometry) !== record.adoptedGeometryHash) {
				return "The active STEP or its assignments changed after adoption. Review that geometry again.";
			}
		} else if (!this.setupMatches(record.adoptionReview ?? record.plan)) {
			return record.stage === "candidate"
				? "The setup changed. Recheck the saved candidate with the current setup before adoption."
				: "The setup or selected STEP changed after this repair was proposed. Request a new repair plan.";
		}
	}

	private requireRecord(planId: unknown): CadRepairRecord {
		const record = this.current();
		if (!record || record.plan.id !== planId) throw new Error("This CAD review is no longer current in the task.");
		return record;
	}

	private protectionHistory(sourceSha256: string) {
		return this.store.protectionHistory(sourceSha256).map(saved => {
			this.verifyProtection(saved);
			return { planId: saved.id, sha256: saved.protectionAttachment!.sha256, protection: saved.protection! };
		});
	}

	private verifyProtection(plan: CadRepairPlan): void {
		if (plan.strategy !== "edge-surface-reconstruction") {
			if ((plan.strategy === undefined || plan.strategy === "overlap-trim") && plan.measuredOverlap) verifySavedOverlapProtection(this.store.projectDir, {
				file: plan.sourceFile, sourceSha256: plan.sourceSha256, boundsMm: plan.boundsMm,
				retainBodyIndex: plan.retain.index, trimBodyIndex: plan.trim.index,
			}, plan.measuredOverlap, this.store.readProtection(plan.id));
			return;
		}
		const attachment = plan.protectionAttachment;
		const generated = plan.generatedProtection;
		if (!attachment && !generated) return;
		const saved = attachment ? this.options.workflow.readSentJson(attachment.id, MAX_PROTECTION_BYTES) : this.store.readProtection(plan.id);
		const protection = parseProtectionManifest(saved.value, plan.sourceSha256, plan.bodies.map(body => body.index));
		const hash = "hash" in saved ? saved.hash : saved.sha256;
		if (hash !== (attachment?.sha256 ?? generated?.sha256) || jsonHash(protection) !== jsonHash(plan.protection)) {
			throw new Error("The protection JSON changed since the CAD review.");
		}
		if (plan.pcurveException) this.pcurveTrials.verify(plan, this.protectionHistory(plan.sourceSha256));
		if (plan.pcurveFit) {
			const job = reconstructionJobFor(plan);
			if (!isDeepStrictEqual(plan.pcurveFit, this.pcurveFits.forProposal(
				plan.pcurveFit.receiptSha256, job, plan.bodies[0]!.instancePath))) {
				throw new Error("The numerical fit goals changed since the CAD review.");
			}
			if (!plan.pcurveException) {
				const [locks] = preservedGeometry(job.bodyIndices, this.protectionHistory(plan.sourceSha256).map(rule => rule.protection));
				const { edgeIndex, targets } = plan.pcurveFit.settings;
				if (locks.edgeIndices.includes(edgeIndex) || targets.some(target => locks.faceIndices.includes(target.faceIndex))) {
					throw new Error("The numerical fit reaches an earlier protected edge or face.");
				}
			}
		}
	}

	private async createCandidate(record: CadRepairRecord, opts: WorkerRunOptions): Promise<void> {
		const { plan } = record;
		const { engine } = this.options;
		this.store.write({ ...record, stage: "repairing" });
		let saved: CadRepairRecord;
		try {
			await reviewedLineage(this.store, plan, opts.signal);
			const job = jobFor(plan);
			this.verifyProtection(plan);
			const candidate = "bodyIndices" in job ? await engine.createReconstructionCandidate?.(job, opts)
				: "method" in job ? await engine.createProtectedHealingCandidate?.(job, opts)
				: "bodyIndex" in job ? await engine.createPcurveRepairCandidate?.(job, opts)
					: await engine.createOverlapRepairCandidate?.(job, opts);
			this.verifyProtection(plan);
			if (!candidate) throw new Error("The selected CAD repair is unavailable in this engine.");
			verifyCandidateEvidence(this.store.projectDir, plan, candidate);
			await Promise.all([
				verifyStepIdentity(this.store.projectDir, candidate.outputFile, candidate.outputSha256, opts.signal),
				reviewedLineage(this.store, plan, opts.signal),
			]);
			if (this.stale(record)) throw new Error(this.stale(record));
			saved = this.store.write(this.store.saveApproved({ ...record, stage: "candidate", candidate }));
		} catch (error) {
			const native = error instanceof GeometryWorkerError ? error : undefined;
			const evidenceId = native?.details.reconstructionEvidenceId ?? native?.details.cadValidityEvidenceId;
			const evidenceFile = native?.details.reconstructionEvidenceFile ?? native?.details.cadValidityEvidenceFile;
			const evidenceSha256 = native?.details.reconstructionEvidenceSha256;
			const runtimeStatus = native?.code === "timeout" ? "timeout" : native?.code === "aborted" ? "stopped" :
				native && /^(?:ImportError|ModuleNotFoundError):/.test(native.message) ? "dependency" : undefined;
			const scope = plan.strategy === "edge-surface-reconstruction"
				? plan.protection?.exteriorGuideTrims ?? plan.protection?.pairedConicJunction ?? plan.protection?.pairedConicTrims : undefined;
			const partial = native && partialReconstructionFailure(native.details, scope);
			let validity;
			if (native?.details.cadValidity) {
				try { validity = parseCadValidity(native.details.cadValidity); }
				catch { /* The original worker error remains readable. */ }
			}
			this.store.write({ ...record, stage: opts.signal?.aborted ? "cancelled" : "blocked",
				problem: opts.signal?.aborted ? "Candidate creation stopped." : problemText(error),
				...(native && { failure: { phase: native.phase, ...(runtimeStatus && { runtimeStatus }),
					...(typeof evidenceId === "string" && { evidenceId }), ...(typeof evidenceFile === "string" && { evidenceFile }),
					...(cadDigest(evidenceSha256) && { evidenceSha256 }),
					...(typeof native.details.reconstructionEvidenceNote === "string" && { diagnosticNote: native.details.reconstructionEvidenceNote }),
					...(validity && { validity }), ...(partial && { reconstruction: partial }) } }) });
			return;
		}
		try { await this.reviewCandidate(saved, opts); }
		catch (error) {
			if (!opts.signal?.aborted) throw error;
			this.store.write({ ...saved, adoptionProblem: "Candidate review stopped. Recheck the saved STEP when ready." });
		}
	}

	private async reviewCandidate(record: CadRepairRecord, opts: WorkerRunOptions): Promise<void> {
		const basis = this.setupVersion();
		let next: CadRepairRecord;
		try {
			const result = await this.inspectAdoption(record, basis, opts);
			next = { ...record, settings: result.affectedSettings, adoptionProblem: undefined,
				faceRebinding: result.rebinding?.rows, faceRebindingReviewSha256: result.rebinding?.reviewSha256,
				adoptionReview: { ...basis, id: randomUUID() } };
		} catch (error) {
			if (opts.signal?.aborted) throw error;
			next = { ...record, settings: undefined, faceRebinding: undefined, faceRebindingReviewSha256: undefined,
				adoptionReview: undefined, adoptionProblem: problemText(error) };
		}
		this.store.write(next);
	}

	private async inspectAdoption(record: CadRepairRecord, basis: CadSetupVersion, opts: WorkerRunOptions) {
		const { candidate, plan } = record;
		const { state, engine, workflow } = this.options;
		if (!candidate || !engine.inspectCadInventory) throw new Error("The verified repair candidate is unavailable.");
		this.verifyProtection(plan);
		verifyCandidateEvidence(this.store.projectDir, plan, candidate);
		const selected = workflow.get().model;
		if (selected && (selected.projectFile !== (plan.baseline?.file ?? plan.sourceFile) ||
			selected.sha256 !== (plan.baseline?.sha256 ?? plan.sourceSha256))) {
			throw new Error("Select the reviewed STEP baseline in this conversation before adopting its repair.");
		}
		const verifyInputFiles = () => Promise.all([
			reviewedLineage(this.store, plan, opts.signal),
			verifyStepIdentity(this.store.projectDir, candidate.outputFile, candidate.outputSha256, opts.signal),
		]);
		await verifyInputFiles();
		const inspection = await engine.inspectCadInventory(candidate.outputFile, opts);
		const [{ file, ancestors }] = await verifyInputFiles();
		this.verifyProtection(plan);
		if (!this.setupMatches(basis)) throw new Error("The setup changed during candidate review.");
		const activeFile = geometryPath(state.draft);
		const paths = [file, ...ancestors.map(item => item.outputFile)];
		const match = paths.indexOf(activeFile ?? "");
		if (match < 0 || !activeFile) {
			throw new Error("Set the source STEP and assign each source instance a material and role in the setup before adopting a repaired replacement.");
		}
		const adopted = adoptionAssignments(state.draft, activeFile, candidate, inspection, ancestors.slice(match));
		const geometry = state.draft.geometry;
		const rebinding = candidate.schemaVersion === 5 && Value.Check(ReviewGeometry, geometry)
			? await reviewFaceRebinding(this.store.projectDir, geometry, draftCadSettings(state.draft).boundaries, candidate, engine, opts) : undefined;
		if (rebinding) {
			await verifyInputFiles();
			if (!this.setupMatches(basis)) throw new Error("The setup changed during face correspondence review.");
		}
		return { ...adopted, rebinding };

	}

	private async adopt(record: CadRepairRecord, opts: WorkerRunOptions): Promise<void> {
		const { state } = this.options;
		const reviewed = record.adoptionReview;
		if (!reviewed || record.adoptionProblem) throw new Error("Review the candidate against the current setup.");
		const { geometry, affectedSettings, cadAssignments, expectedInterfaces, rebinding } = await this.inspectAdoption(record, reviewed, opts);
		if (record.faceRebindingReviewSha256 !== rebinding?.reviewSha256) throw new Error("Review the current face correspondence before adopting.");
		const previousDraft = state.draft;
		const revisedGeometry = saveReboundFaceGroups(this.store.projectDir, geometry, rebinding);
		const draft = { ...state.draft, geometry: revisedGeometry };
		this.options.beforeAdoption?.();
		const adoptionIntentHash = jsonHash(draft);
		const prepared = { ...record, settings: affectedSettings, adoptedGeometryHash: jsonHash(revisedGeometry), frozenAssignments: cadAssignments, expectedInterfaces,
			...(["pcurve-reprojection", "protected-healing"].includes(record.plan.strategy ?? "") && { priorHealingGeometry: previousDraft.geometry }) };
		this.store.write({ ...prepared, adoptionIntentHash });
		this.options.saveDraft(draft);
		state.restoreDraft(draft, state.caseDir);
		this.store.write({ ...prepared, stage: "adopted", problem: undefined, adoptedSpecHash: adoptionIntentHash });
		this.options.onAdopted?.(previousDraft);
	}

	private meshSetupProblems(): string[] {
		const { state } = this.options;
		const errors = state.issues().filter(issue => issue.level === "error").map(issue => `${issue.path} ${issue.message}`);
		return errors.length || state.spec() ? errors : ["Complete the current CAD simulation setup before preparing its OpenFOAM mesh."];
	}

	private separableRegions(record: CadRepairRecord): string[] | undefined {
		const spec = this.options.state.spec();
		if (!spec || spec.geometry.kind !== "cad" || spec.interfaces.length || record.expectedInterfaces?.length ||
			(spec.fluidDomain && spec.fluidDomain.kind !== "fromCad")) return;
		const regions = spec.geometry.bodies.filter(body => body.role !== "ignore").map(body => body.id);
		return regions.length ? regions : undefined;
	}

	private async mesh(record: CadRepairRecord, opts: WorkerRunOptions, separated: boolean, diagnoseMesh: boolean): Promise<void> {
		const { state, engine } = this.options;
		const spec = state.spec();
		const candidate = record.candidate;
		const problems = this.meshSetupProblems();
		if (!spec || spec.geometry.kind !== "cad" || !candidate || problems.length) throw new Error(problems.join(" ") || "Complete the adopted CAD setup before preparing its mesh.");
		if (!engine.prepareConformalMesh) throw new Error("Isolated OpenFOAM mesh preparation is unavailable in this engine.");
		verifyCandidateEvidence(this.store.projectDir, record.plan, candidate);
		if (!record.frozenAssignments?.length || !record.expectedInterfaces) throw new Error("The saved candidate ownership and interfaces are unavailable.");
		const hash = state.hash();
		const attempt = { ...record, meshSpecHash: hash, meshRevision: (record.meshRevision ?? 0) + 1, meshEvidenceSha256: undefined, problem: undefined };
		this.store.write({ ...attempt, stage: "meshing", mesh: undefined });
		try {
			await reviewedLineage(this.store, record.plan, opts.signal);
			this.verifyProtection(record.plan);
			const regions = this.separableRegions(record);
			if (separated && !regions) throw new Error("The current setup declares required shared interfaces or generated regions.");
			const separatedRegions = separated || regions?.length === 1 ? regions : undefined;
			const mesh = await engine.prepareConformalMesh({ ...spec, geometry: spec.geometry }, {
				...opts, sourceSha256: candidate.outputSha256, strictMesh: true, separatedRegions, cadAssignments: record.frozenAssignments,
				...(diagnoseMesh && { diagnoseMesh }),
				expectedInterfaces: [...record.expectedInterfaces, ...spec.interfaces.map(item => item.between)],
			});
			opts.signal?.throwIfAborted();
			if (state.hash() !== hash) throw new Error("The setup changed during mesh preparation.");
			if (mesh.status === "mesh_verified") {
				if (record.plan.strategy === "edge-surface-reconstruction") {
					this.verifyProtection(record.plan);
					verifyCandidateEvidence(this.store.projectDir, record.plan, candidate);
				}
				if (!mesh.evidenceFile || mesh.mesh?.quality?.mode !== "strict" || !mesh.mesh.quality.passed) {
					throw new Error("The strict mesh evidence is incomplete.");
				}
				const evidence = readCadEvidence(this.store.projectDir, mesh.evidenceFile, 8 * 1024 * 1024);
				this.store.write({ ...attempt, stage: "mesh_verified", mesh, meshEvidenceSha256: evidence.hash });
			} else {
				let meshEvidenceSha256: string | undefined;
				let problem: string | undefined;
				if (mesh.evidenceFile) {
					try { meshEvidenceSha256 = readCadEvidence(this.store.projectDir, mesh.evidenceFile, PROBE_LIMITS.maxOutputBytes).hash; }
					catch { problem = "The mesh failed and its saved partition receipt could not be verified." }
				}
				this.store.write({ ...attempt, stage: "mesh_failed", mesh, meshEvidenceSha256, problem });
			}
		} catch (error) {
			this.store.write({ ...attempt, stage: "mesh_failed", mesh: undefined,
				problem: opts.signal?.aborted ? "Mesh preparation stopped." : problemText(error) });
		}
	}
}
