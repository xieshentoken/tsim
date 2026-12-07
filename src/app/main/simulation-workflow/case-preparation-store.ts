import { realpathSync } from "node:fs";
import { join } from "node:path";
import { cadUuid } from "../../../engine/cad/repair-path.ts";
import { isGmshRefinementTarget } from "../../../engine/cad/gmsh-failure.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import type { CasePreparationReceipt, MeshRepairProposal } from "../../shared/case-preparation.ts";
import { digestPattern, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";
import { Value } from "typebox/value";
import { Mesh } from "../../../spec/schema.ts";

export interface PreparationRecord extends CasePreparationReceipt {
	version: 1;
	taskId: string;
	approvedAttemptId?: string;
	cadAdoption?: { reviewId: string; file: string; sha256: string; workflowRevision: number };
	separated?: true;
	meshRepairIntent?: { beforeSpecHash: string; afterSpecHash: string; workflowRevision: number; sizingScale?: number };
}

const cadStages = ["cad_review", "creating_candidate", "candidate_review", "adopting_candidate", "domain_review", "separation_review", "checking_repaired_mesh"];
const preparationStages = ["checking_geometry", ...cadStages, "setup_review", "preparing_case", "mesh_repair_review",
	"applying_mesh_repair", "mesh_ready", "blocked", "cancelled"];

function validMeshRepair(value: MeshRepairProposal, sourceSha256: string): boolean {
	if (!value || !cadUuid.test(value.id) || !cadUuid.test(value.failedAttemptId)) return false;
	const local = value.localRefinement;
	const sizing = value.sizing;
	if (sizing) return !local && !value.change && !value.targets && Array.isArray(sizing.zones) && sizing.zones.length > 0 &&
		sizing.zones.length <= 6 && Value.Check(Mesh, { mesher: "gmsh", resolution: "medium", maxCells: 1000,
			boundaryLayers: false, refinementZones: sizing.zones }) && sizing.zones.every(zone =>
			zone.minMm.every((min, i) => Number.isFinite(min) && Number.isFinite(zone.maxMm[i]) && min < zone.maxMm[i]));
	if (local) return !value.change && !value.targets && local.sourceSha256 === sourceSha256 &&
		Array.isArray(local.surfaces) && local.surfaces.length > 0 && local.surfaces.length <= 16 && local.surfaces.every(isGmshRefinementTarget);
	return value.change?.path === "/mesh/mesher" && value.change.from === "rectilinear" &&
		value.change.to === "gmsh" && Array.isArray(value.targets) && value.targets.length > 0;
}

export class CasePreparationStore {
	private readonly project: string;
	private readonly folder: string;
	private readonly path: string;
	private readonly taskId: string;

	constructor(projectDir: string, taskId: string) {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("Invalid Case preparation task.");
		this.taskId = taskId;
		this.project = realpathSync(projectDir);
		this.folder = `.thermal/simulation-workflow/${taskId}`;
		this.path = join(this.project, this.folder, "case-preparation.json");
	}

	read(): PreparationRecord | undefined {
		let value;
		try { value = readNativeJson(this.path).value as PreparationRecord; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		if (!value || value.version !== 1 || value.taskId !== this.taskId || !cadUuid.test(value.id) ||
			typeof value.sourceFile !== "string" || !digestPattern.test(value.sourceSha256) || !digestPattern.test(value.setupFingerprint) ||
			typeof value.message !== "string" || !preparationStages.includes(value.stage) ||
			(value.approvedAttemptId !== undefined && !cadUuid.test(value.approvedAttemptId)) ||
			(value.cadPlanId !== undefined && !cadUuid.test(value.cadPlanId)) || (cadStages.includes(value.stage) && !value.cadPlanId) ||
			(value.stage === "adopting_candidate" && !value.cadAdoption) || (value.cadAdoption !== undefined &&
				(!cadUuid.test(value.cadAdoption.reviewId) || !digestPattern.test(value.cadAdoption.sha256) ||
					typeof value.cadAdoption.file !== "string" || !Number.isSafeInteger(value.cadAdoption.workflowRevision))) ||
			(value.separated !== undefined && value.separated !== true) ||
			(["mesh_repair_review", "applying_mesh_repair"].includes(value.stage) && !value.meshRepair) ||
			(value.meshRepair !== undefined && !validMeshRepair(value.meshRepair, value.sourceSha256)) ||
			(value.meshComparison !== undefined && (!cadUuid.test(value.meshComparison.failedAttemptId) ||
				!cadUuid.test(value.meshComparison.retryAttemptId) || !["pending", "passed", "failed"].includes(value.meshComparison.outcome) ||
				(value.meshComparison.appliedSizingScale !== undefined && (!Number.isFinite(value.meshComparison.appliedSizingScale) ||
					value.meshComparison.appliedSizingScale < 0.5 || value.meshComparison.appliedSizingScale > 2)) ||
				!digestPattern.test(value.meshComparison.rollback?.specHash) || !Value.Check(Mesh, value.meshComparison.rollback?.mesh) ||
				[value.meshComparison.originalCaseDirectory, value.meshComparison.retryCaseDirectory].some(path => path !== undefined && !/^cases\/[\w-]+$/.test(path)))) ||
			(value.stage === "applying_mesh_repair" && !value.meshRepairIntent) || (value.meshRepairIntent !== undefined &&
				(!digestPattern.test(value.meshRepairIntent.beforeSpecHash) || !digestPattern.test(value.meshRepairIntent.afterSpecHash) ||
				(value.meshRepairIntent.sizingScale !== undefined && (!Number.isFinite(value.meshRepairIntent.sizingScale) ||
					value.meshRepairIntent.sizingScale < 0.5 || value.meshRepairIntent.sizingScale > 2 || !value.meshRepair?.sizing)) ||
				!Number.isSafeInteger(value.meshRepairIntent.workflowRevision))) ||
			(value.stage === "mesh_ready" && !value.case) || (value.case !== undefined &&
				(!cadUuid.test(value.case.attemptId) || !digestPattern.test(value.case.inputsSha256) || !/^cases\/[^/]+$/.test(value.case.directory))) ||
			(value.stage === "preparing_case" && !value.approvedAttemptId)) {
			throw new Error("The saved Case preparation record is invalid.");
		}
		return value;
	}

	write(record: PreparationRecord): PreparationRecord {
		projectGeometryDirectory(this.project, this.folder);
		writeWorkflowRecord(this.path, record);
		return record;
	}
}
