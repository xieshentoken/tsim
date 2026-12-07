import { randomUUID } from "node:crypto";
import type { ProjectState } from "../../../agent/project-state.ts";
import { isManagedRepairPath } from "../../../engine/cad/repair-path.ts";
import { isGmshRefinementTarget } from "../../../engine/cad/gmsh-failure.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import type { PreparationBasis } from "./case-preparation-cad.ts";
import type { PreparationRecord } from "./case-preparation-store.ts";
import { jsonHash } from "./execution-store.ts";
import { meshSnapshot, qualitySizingProposal } from "./mesh-repair-evidence.ts";

/** Derive one STEP-bound mesh retry from measured evidence and require native approval. */
export class CasePreparationMesh {
	private readonly state: ProjectState;
	private readonly saveDraft: (draft: Record<string, unknown>) => void;

	constructor(state: ProjectState, saveDraft: (draft: Record<string, unknown>) => void) {
		this.state = state;
		this.saveDraft = saveDraft;
	}

	failure(record: PreparationRecord, result: SimulationExecutionReceipt): Partial<PreparationRecord> {
		const evidence = result.meshFailure;
		const gmsh = evidence?.gmsh;
		const shortArcFaces = gmsh?.command === "extrude" && gmsh.log && !gmsh.surfacesTruncated
			? gmsh.surfaces?.filter(isGmshRefinementTarget) : undefined;
		if (result.attemptId === record.approvedAttemptId && gmsh?.sourceSha256 === record.sourceSha256 &&
			evidence?.sourceSha256 === record.sourceSha256 && shortArcFaces?.length && !record.meshRepair) {
			return { stage: "mesh_repair_review", meshFailure: evidence,
				message: "Short arcs left a face without mesh elements. Review one local Gmsh retry with an interior node on each measured arc.",
				meshRepair: { id: randomUUID(), failedAttemptId: result.attemptId,
					localRefinement: { sourceSha256: record.sourceSha256, surfaces: shortArcFaces } } };
		}
		const targets = evidence?.rectilinearRegions;
		if (result.attemptId === record.approvedAttemptId && evidence?.sourceSha256 === record.sourceSha256 && targets?.length &&
			!record.meshRepair && !record.cadPlanId && !isManagedRepairPath(record.sourceFile) && this.nextDraft()) {
			return { stage: "mesh_repair_review", meshFailure: evidence, message: "The box grid cannot represent the measured CAD. Review one tetrahedral Gmsh retry.",
				meshRepair: { id: randomUUID(), failedAttemptId: result.attemptId, targets,
					change: { path: "/mesh/mesher", from: "rectilinear", to: "gmsh" } } };
		}
		const spec = this.state.spec();
		const sizing = spec && qualitySizingProposal(spec, result);
		if (result.attemptId === record.approvedAttemptId && evidence?.sourceSha256 === record.sourceSha256 &&
			!record.meshRepair && sizing) {
			return { stage: "mesh_repair_review", meshFailure: evidence,
				message: "Native checks located poor mesh elements. Review one bounded local sizing experiment; the same strict checks and resource limits apply.",
				meshRepair: { id: randomUUID(), failedAttemptId: result.attemptId, ...sizing } };
		}
		return { stage: "blocked", meshFailure: evidence, message: result.message,
			...this.completion(record, result) };
	}

	comparison(record: PreparationRecord, failed: SimulationExecutionReceipt, retryAttemptId: string): PreparationRecord["meshComparison"] {
		const spec = this.state.spec();
		if (!spec) throw new Error("The original mesh setup is unavailable.");
		return { failedAttemptId: failed.attemptId, retryAttemptId, originalCaseDirectory: failed.meshFailure?.caseDirectory,
			...(record.meshRepairIntent?.sizingScale !== undefined && { appliedSizingScale: record.meshRepairIntent.sizingScale }),
			before: meshSnapshot(failed.mesh), outcome: "pending", rollback: { specHash: this.state.hash(), mesh: structuredClone(spec.mesh) } };
	}

	completion(record: PreparationRecord, result: SimulationExecutionReceipt): Partial<PreparationRecord> {
		const comparison = record.meshComparison;
		if (!comparison || comparison.retryAttemptId !== result.attemptId) return {};
		return { meshComparison: { ...comparison, after: meshSnapshot(result.mesh),
			retryCaseDirectory: result.meshFailure?.caseDirectory,
			outcome: result.stage === "mesh_ready" && result.mesh?.checkMeshPassed ? "passed" : "failed" } };
	}

	matchesSizing(record: PreparationRecord, failed: SimulationExecutionReceipt): boolean {
		const spec = this.state.spec();
		if (!spec || !record.meshRepair?.sizing) return false;
		const rollback = record.meshComparison?.rollback;
		if (rollback && (rollback.specHash !== record.meshRepairIntent?.beforeSpecHash ||
			jsonHash({ ...this.state.draft, mesh: rollback.mesh }) !== rollback.specHash)) return false;
		const proposed = qualitySizingProposal(rollback ? { ...spec, mesh: rollback.mesh } : spec, failed);
		return !!proposed && jsonHash(proposed.sizing) === jsonHash(record.meshRepair.sizing);
	}

	intent(record: PreparationRecord, basis: PreparationBasis, sizingScale = 1): NonNullable<PreparationRecord["meshRepairIntent"]> {
		if (!Number.isFinite(sizingScale) || sizingScale < 0.5 || sizingScale > 2 || (!record.meshRepair?.sizing && sizingScale !== 1))
			throw new Error("The local sizing multiplier must be between 0.5 and 2 and requires a sizing proposal.");
		const local = record.meshRepair?.localRefinement;
		const draft = local ? undefined : this.nextDraft(record, sizingScale);
		if ((!local && !draft) || this.state.hash() !== basis.specHash) throw new Error("The setup changed before the mesh retry approval.");
		return { beforeSpecHash: basis.specHash, afterSpecHash: draft ? jsonHash(draft) : basis.specHash, workflowRevision: basis.workflowRevision,
			...(record.meshRepair?.sizing && { sizingScale }) };
	}

	apply(record: PreparationRecord, basis: PreparationBasis): void {
		const approved = record.meshRepairIntent!;
		if (basis.workflowRevision !== approved.workflowRevision || basis.sourceSha256 !== record.sourceSha256 ||
			basis.geometry.file !== record.sourceFile) throw new Error("The approved mesh retry belongs to an earlier STEP or workflow revision.");
		if (record.meshRepair?.localRefinement &&
			(basis.specHash !== approved.beforeSpecHash || basis.setupFingerprint !== record.setupFingerprint)) {
			throw new Error("The setup changed after the local Gmsh retry approval.");
		}
		if (this.state.hash() === approved.afterSpecHash) return;
		const draft = this.nextDraft(record);
		if (!draft || this.state.hash() !== approved.beforeSpecHash || jsonHash(draft) !== approved.afterSpecHash ||
			basis.setupFingerprint !== record.setupFingerprint) throw new Error("The setup changed after the mesh retry approval.");
		this.saveDraft(draft);
		this.state.restoreDraft(draft, this.state.caseDir);
	}

	private nextDraft(record?: PreparationRecord, sizingScale = record?.meshRepairIntent?.sizingScale ?? 1) {
		const spec = this.state.spec();
		const zones = record?.meshRepair?.sizing?.zones;
		if (spec?.mesh.mesher === "gmsh" && spec.geometry.kind === "cad" && zones?.length) {
			return { ...this.state.draft, mesh: { ...spec.mesh, refinementZones: [...(spec.mesh.refinementZones ?? []),
				...zones.map(zone => ({ ...zone, cellSizeMm: zone.cellSizeMm * sizingScale }))] } };
		}
		if (spec?.mesh.mesher !== "rectilinear" || spec.geometry.kind !== "cad") return;
		return { ...this.state.draft, mesh: { ...spec.mesh, mesher: "gmsh" } };
	}
}
