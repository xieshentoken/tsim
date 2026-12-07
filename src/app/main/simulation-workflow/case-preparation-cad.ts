import type { CadRepairAction } from "../../shared/cad-workflow.ts";
import type { CadGeometry } from "../../../spec/schema.ts";
import type { TaskCadWorkflow } from "./cad-workflow.ts";
import type { PreparationRecord } from "./case-preparation-store.ts";

export interface PreparationBasis {
	setupFingerprint: string;
	specHash: string;
	sourceSha256: string;
	workflowRevision: number;
	geometry: CadGeometry;
}

type CadControl = Pick<TaskCadWorkflow, "view" | "act" | "verifyAppliedCandidate">;
type Save = (record: PreparationRecord, changes: Partial<PreparationRecord>) => PreparationRecord;
type Approval = Extract<CadRepairAction, { kind: "cad-create-candidate" | "cad-adopt" | "cad-prepare-mesh" }>;

export class CasePreparationCad {
	private readonly cad: CadControl;
	private readonly readBasis: () => PreparationBasis;

	constructor(cad: CadControl, readBasis: () => PreparationBasis) {
		this.cad = cad;
		this.readBasis = readBasis;
	}

	pending(basis: PreparationBasis) {
		const view = this.cad.view();
		if (!view || view.stale || view.plan.sourceFile !== basis.geometry.file || view.plan.sourceSha256 !== basis.sourceSha256 ||
			(view.stage !== "review" && view.stage !== "candidate")) return;
		return { cadPlanId: view.plan.id, stage: view.stage === "review" ? "cad_review" as const : "candidate_review" as const,
			message: view.stage === "review" ? "Review the source-bound CAD repair to continue Case preparation."
				: "Review the verified STEP candidate and its affected settings to continue." };
	}

	approval(record: PreparationRecord, action: Approval): Partial<PreparationRecord> {
		const view = this.view(record);
		if (action.kind === "cad-create-candidate" && record.stage === "cad_review" && view.stage === "review") {
			return { stage: "creating_candidate", message: "Creating and independently rereading the approved STEP candidate." };
		}
		if (action.kind === "cad-adopt" && record.stage === "candidate_review" && view.stage === "candidate" && view.candidate &&
			action.reviewedSettings === true && view.adoptionReviewId === action.reviewId) {
			return { stage: "adopting_candidate", message: "Adopting the approved STEP and its reviewed assignments.",
				cadAdoption: { reviewId: action.reviewId, file: view.candidate.outputFile, sha256: view.candidate.outputSha256,
					workflowRevision: this.readBasis().workflowRevision } };
		}
		if (action.kind === "cad-prepare-mesh" && (record.stage === "domain_review" || record.stage === "separation_review") && view.stage === "adopted" &&
			action.specHash === view.meshSpecHash && action.meshRevision === view.meshRevision && (record.stage === "separation_review" ? action.separated === true : !action.separated)) {
			return { stage: "checking_repaired_mesh", separated: action.separated ? true : undefined, message: "Checking the adopted STEP under the reviewed domain and interface requirements." };
		}
		throw new Error("The CAD approval no longer matches the current Case preparation review.");
	}

	async advance(record: PreparationRecord, save: Save, signal: AbortSignal): Promise<PreparationRecord> {
		if (record.stage === "creating_candidate") {
			if (this.view(record).stage === "review") await this.cad.act({ kind: "cad-create-candidate", planId: record.cadPlanId! }, signal);
			const view = this.view(record);
			if (view.stage !== "candidate" || !view.candidate) throw new Error(view.problem ?? "Native CAD verification did not publish a STEP candidate. Review the CAD evidence.");
			return save(record, { stage: "candidate_review", message: "The candidate passed independent STEP readback. Review its assignments and approve adoption." });
		}
		if (record.stage === "adopting_candidate") {
			const approval = record.cadAdoption!;
			const view = this.view(record);
			const before = this.readBasis();
			if (before.workflowRevision !== approval.workflowRevision || view.candidate?.outputFile !== approval.file ||
				view.candidate.outputSha256 !== approval.sha256) throw new Error("The approved candidate or workflow revision changed.");
			if (view.stage === "candidate") {
				if (before.setupFingerprint !== record.setupFingerprint || before.sourceSha256 !== record.sourceSha256 || view.problem) {
					throw new Error(view.problem ?? "The setup changed before adoption.");
				}
				await this.cad.act({ kind: "cad-adopt", planId: record.cadPlanId!, reviewId: approval.reviewId, reviewedSettings: true }, signal);
			}
			const adopted = this.view(record);
			const basis = this.readBasis();
			if (adopted.stage !== "adopted" || basis.geometry.file !== approval.file || basis.sourceSha256 !== approval.sha256 ||
				basis.workflowRevision !== approval.workflowRevision) throw new Error("The selected STEP does not match the approved candidate.");
			const separate = (adopted.separableRegions?.length ?? 0) > 1;
			record = save(record, { sourceFile: approval.file, sourceSha256: approval.sha256, setupFingerprint: basis.setupFingerprint,
				stage: separate ? "separation_review" : "domain_review", message: separate
					? "Confirm the required zero shared faces between the listed regions in the CAD review."
					: "Review the adopted STEP domains, ports and interfaces in the model preview before preparing its mesh." });
		}
		if (record.stage !== "checking_repaired_mesh") return record;
		const view = this.view(record);
		if (view.stage === "adopted" && view.meshSpecHash && view.meshRevision !== undefined) {
			await this.cad.act({ kind: "cad-prepare-mesh", planId: record.cadPlanId!, specHash: view.meshSpecHash,
				meshRevision: view.meshRevision, separated: record.separated }, signal);
		}
		const checked = this.view(record);
		if (checked.stage !== "mesh_verified") {
			const message = checked.problem ?? (checked.mesh?.problems.join(" ") || "Strict CAD mesh checks did not pass. Review the saved mesh evidence.");
			return save(record, { stage: "blocked", message, meshFailure: checked.mesh && { phase: checked.mesh.stage, message,
				sourceSha256: checked.mesh.sourceSha256, caseDirectory: checked.mesh.caseDir,
				meshPartition: checked.mesh.meshPartition, checks: checked.mesh.mesh?.checks } });
		}
		await this.cad.verifyAppliedCandidate(signal);
		return save(record, { stage: "setup_review", message: "The adopted STEP passed strict mesh checks. Confirm the current setup to prepare the Case." });
	}

	private view(record: PreparationRecord) {
		const view = this.cad.view();
		if (!view || view.stale || view.plan.id !== record.cadPlanId || view.stage === "cancelled") {
			throw new Error(view?.stale ?? "The CAD review associated with this Case preparation is unavailable.");
		}
		return view;
	}
}
