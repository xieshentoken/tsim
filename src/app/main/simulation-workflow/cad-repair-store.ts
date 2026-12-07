import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import { closeSync, constants, existsSync, fsyncSync, readdirSync, lstatSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateOverlapRepairJob } from "../../../engine/cad/overlap-repair.ts";
import { parseCadRepair, validatePcurveRepairJob } from "../../../engine/cad/pcurve-repair.ts";
import { cadString } from "../../../engine/cad/cad-validity.ts";
import { MAX_PROTECTION_BYTES, validateReconstructionJob } from "../../../engine/cad/reconstruction.ts";
import { validGeneratedCadProtection } from "../../../engine/cad/exterior-protection.ts";
import { PcurveExceptionRequest, validPcurveException, validPcurveTrial } from "../../../engine/cad/pcurve-exception.ts";
import { PcurveFitPlan, PcurveFitQuery, PcurveFitSelection, fitReportMatches } from "../../../engine/cad/pcurve-fit.ts";
import type { CadPcurveFitReceipt, CadPcurveFitResult } from "../../shared/cad-pcurve-fit.ts";
import { isDeepStrictEqual } from "node:util";
import { cadUuid, repairOutputId } from "../../../engine/cad/repair-path.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import type { FrozenCadAssignment } from "../../../engine/cad/repair-assignments.ts";
import { reconstructionJobFor, type CadRepairView, type CadSetupVersion } from "../../shared/cad-workflow.ts";
import { digestPattern, jsonHash, readNativeJson, sha256 } from "./execution-store.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";
import type { CadPcurveTrialReceipt } from "../../shared/cad-pcurve-trial.ts";

const stages: CadRepairView["stage"][] = ["review", "repairing", "candidate", "blocked", "cancelled", "interrupted", "adopted", "meshing", "mesh_verified", "mesh_failed"];
export const cadRecordId = cadUuid;
const maxRecordBytes = 8 * 1024 * 1024;

export interface CadRepairRecord extends Omit<CadRepairView, "stale" | "meshSetupProblems" | "currentSetup" | "adoptionReviewId" | "separableRegions"> {
	version: 1;
	taskId: string;
	adoptionReview?: CadSetupVersion & { id: string };
	adoptedSpecHash?: string;
	adoptedGeometryHash?: string;
	priorHealingGeometry?: unknown;
	faceRebindingReviewSha256?: string;
	frozenAssignments?: FrozenCadAssignment[];
	expectedInterfaces?: Array<[string, string]>;
	meshEvidenceSha256?: string;
	/** The checkpoint may already be durable if the window stops before the adopted receipt is written. */
	adoptionIntentHash?: string;
}

export class CadRepairStore {
	readonly projectDir: string;
	private readonly folder: string;
	private readonly taskId: string;

	constructor(projectDir: string, taskId: string) {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("Invalid CAD workflow task ID.");
		this.projectDir = realpathSync(projectDir);
		this.taskId = taskId;
		this.folder = `.thermal/simulation-workflow/${taskId}/cad`;
	}

	read(name = "current.json"): CadRepairRecord | undefined {
		const file = join(this.projectDir, this.folder, name);
		try {
			if (lstatSync(file).size > maxRecordBytes) throw new Error("The saved CAD review is oversized.");
			const { value } = readNativeJson(file);
			const record = value as CadRepairRecord;
			const plan = record?.plan;
			if (record?.version !== 1 || record.taskId !== this.taskId || !stages.includes(record.stage) ||
				!plan || !cadRecordId.test(plan.id) || !cadRecordId.test(plan.probeEvidenceId) || !digestPattern.test(plan.specHash) ||
				(plan.baseline && (typeof plan.baseline.file !== "string" || !digestPattern.test(plan.baseline.sha256) ||
					!Number.isSafeInteger(plan.baseline.revisions) || plan.baseline.revisions < 1)) ||
				!Number.isSafeInteger(plan.workflowRevision) || typeof plan.description !== "string" ||
				(record.adoptionReview && (!cadRecordId.test(record.adoptionReview.id) || !digestPattern.test(record.adoptionReview.specHash) ||
					!Number.isSafeInteger(record.adoptionReview.workflowRevision))) ||
				[record.adoptedSpecHash, record.adoptionIntentHash, record.meshEvidenceSha256, record.faceRebindingReviewSha256].some(hash => hash !== undefined && !digestPattern.test(hash))) {
				throw new Error("The saved CAD review is invalid.");
			}
			const operation = { file: plan.sourceFile, sourceSha256: plan.sourceSha256 };
			if (plan.strategy === "edge-surface-reconstruction") {
				if (!Array.isArray(plan.bodies) || plan.bodies.some(body => !body || !cadString(body.cadName, 512) ||
					!Array.isArray(body.instancePath) || !body.instancePath.length || body.instancePath.some(segment => !cadString(segment, 512)) ||
					!Number.isSafeInteger(body.failedFacesObserved) || body.failedFacesObserved < 0 || typeof body.coverageComplete !== "boolean") ||
					!!(plan.protectionAttachment || plan.generatedProtection) !== !!plan.protection ||
					(plan.generatedProtection && (plan.protectionAttachment || !plan.protection?.exteriorGuideTrims ||
						!validGeneratedCadProtection(plan.generatedProtection))) || (plan.protectionAttachment &&
						(!cadRecordId.test(plan.protectionAttachment.id) || !cadString(plan.protectionAttachment.name, 255) ||
							!digestPattern.test(plan.protectionAttachment.sha256))) || (plan.pcurveException &&
						(!plan.generatedProtection || !digestPattern.test(plan.pcurveException.receiptSha256))) || (plan.pcurveFit &&
						(!plan.generatedProtection || !digestPattern.test(plan.pcurveFit.receiptSha256)))) {
					throw new Error("The saved reconstruction proposal is invalid.");
				}
				validateReconstructionJob(reconstructionJobFor(plan));
			} else if (plan.strategy === "protected-healing") {
				validateProtectedHealingJob({ ...plan.operation, ...operation });
				if (!cadRecordId.test(plan.cadValidityEvidenceId) || !digestPattern.test(plan.nativeEvidenceSha256) ||
					plan.body?.index !== plan.operation.bodyIndex || jsonHash(plan.boundsMm) !== jsonHash(plan.operation.boundsMm)) {
					throw new Error("The saved protected healing proposal is invalid.");
				}
			} else if (plan.strategy === "pcurve-reprojection") {
				validatePcurveRepairJob({ ...operation, boundsMm: plan.boundsMm, bodyIndex: plan.body?.index, cadValidityEvidenceId: plan.cadValidityEvidenceId });
			} else {
				validateOverlapRepairJob({ ...operation, boundsMm: plan.boundsMm, backend: plan.backend, retainBodyIndex: plan.retain?.index,
					trimBodyIndex: plan.trim?.index, measuredOverlap: plan.measuredOverlap });
			}
			if (record.candidate) parseCadRepair(record.candidate);
			return record;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	/** Prior task approvals provide source-specific locks when proposing a separate edit. */
	protectionHistory(sourceSha256: string) {
		const dir = join(this.projectDir, this.folder);
		if (!existsSync(dir)) return [];
		return readdirSync(dir).filter(name => name === "current.json" ||
			/^(dismissed|approved|adopted|protected)-[a-f0-9-]{36}\.json$/.test(name)).flatMap(name => {
			const plan = this.read(name)?.plan;
			return plan?.strategy === "edge-surface-reconstruction" &&
				plan.sourceSha256 === sourceSha256 && plan.protectionAttachment ? [plan] : [];
		});
	}

	/** Retain the protected scope of the displaced card before a scoped exception replaces it. */
	retainAttachedProtection(record: CadRepairRecord): void {
		const plan = record.plan;
		if (plan.strategy !== "edge-surface-reconstruction" || !plan.protectionAttachment) return;
		const name = `protected-${plan.id}.json`;
		const existing = this.read(name);
		if (existing) {
			if (jsonHash(existing.plan) !== jsonHash(plan)) throw new Error("Conflicting receipts identify the same historical CAD protection.");
			return;
		}
		this.write(record, name, true);
	}

	private protectionName(planId: string): string {
		if (!cadRecordId.test(planId)) throw new Error("Invalid generated protection ID.");
		return `protection-${planId}.json`;
	}

	writeProtection(planId: string, json: string): void {
		if (Buffer.byteLength(json) > MAX_PROTECTION_BYTES) throw new Error("Generated protection exceeds the CAD evidence limit.");
		this.writeJson(this.protectionName(planId), json, true);
	}

	readProtection(planId: string) {
		return readCadEvidence(this.projectDir, join(this.folder, this.protectionName(planId)), MAX_PROTECTION_BYTES);
	}

	writePcurveTrial(receipt: CadPcurveTrialReceipt): string {
		const json = JSON.stringify(receipt);
		const hash = sha256(json);
		const name = `pcurve-trial-${hash}.json`;
		if (Buffer.byteLength(json) > MAX_PROTECTION_BYTES) throw new Error("The parameter-curve trial receipt exceeds its limit.");
		if (existsSync(join(this.projectDir, this.folder, name))) this.readPcurveTrial(hash);
		else this.writeJson(name, json, true);
		this.writeJson("latest-pcurve-trial.json", JSON.stringify({ sha256: hash }), false);
		return hash;
	}

	readPcurveTrial(receiptSha256?: string): CadPcurveTrialReceipt | undefined {
		let digest = receiptSha256;
		if (digest === undefined) {
			try {
				const { value } = readCadEvidence(this.projectDir, join(this.folder, "latest-pcurve-trial.json"), 4096);
				digest = (value as { sha256?: string } | null)?.sha256;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
		}
		if (typeof digest !== "string" || !digestPattern.test(digest)) throw new Error("Invalid parameter-curve trial reference.");
		const { value, hash } = readCadEvidence(this.projectDir, join(this.folder, `pcurve-trial-${digest}.json`), MAX_PROTECTION_BYTES);
		const receipt = value as CadPcurveTrialReceipt;
		if (hash !== digest || receipt?.version !== 1 || receipt.taskId !== this.taskId || typeof receipt.sourceFile !== "string" ||
			!Number.isSafeInteger(receipt.workflowRevision) || !Value.Check(PcurveExceptionRequest, receipt.request) ||
			!cadRecordId.test(receipt.probeEvidenceId) || !cadRecordId.test(receipt.cadValidityEvidenceId) ||
			!validPcurveException(receipt.guard, receipt.guard?.sourceSha256, [receipt.guard?.bodyIndex]) ||
			!validPcurveTrial(receipt.trial, receipt.guard) || !receipt.authorization ||
			(receipt.fitPlan !== undefined && !Value.Check(PcurveFitPlan, receipt.fitPlan)) ||
			![receipt.historySha256, receipt.boundarySha256, receipt.specHash, receipt.evidenceHashes?.probe,
				receipt.evidenceHashes?.validity, receipt.authorization.conversationSha256].every(digestPattern.test.bind(digestPattern)) ||
			!Array.isArray(receipt.historicalProtections) || !receipt.historicalProtections.length ||
			receipt.historicalProtections.some(row => !row || !cadRecordId.test(row.planId) || !digestPattern.test(row.sha256))) {
			throw new Error("The parameter-curve trial receipt is invalid.");
		}
		return receipt;
	}

	writePcurveFit(value: CadPcurveFitReceipt, key: string): CadPcurveFitResult {
		const json = JSON.stringify(value);
		const digest = sha256(json);
		const name = `pcurve-fit-${digest}.json`;
		if (Buffer.byteLength(json) > MAX_PROTECTION_BYTES || !digestPattern.test(key)) {
			throw new Error("Invalid parameter-curve fit receipt size or request key.");
		}
		if (existsSync(join(this.projectDir, this.folder, name))) this.readPcurveFit(digest);
		else this.writeJson(name, json, true);
		this.writeJson(`pcurve-fit-request-${key}.json`, JSON.stringify({ sha256: digest }), false);
		this.markLatestPcurveFit(digest);
		return { receiptSha256: digest, receipt: value };
	}

	markLatestPcurveFit(digest: string) {
		if (!digestPattern.test(digest)) throw new Error("Invalid parameter-curve fit receipt reference.");
		this.writeJson("latest-pcurve-fit.json", JSON.stringify({ sha256: digest }), false);
	}

	readPcurveFitRequest(key: string) {
		if (!digestPattern.test(key)) throw new Error("Invalid parameter-curve fit request key.");
		const reference = this.fitPointer(`pcurve-fit-request-${key}.json`);
		return reference && this.readPcurveFit(reference);
	}

	readPcurveFit(digest = this.fitPointer("latest-pcurve-fit.json")): CadPcurveFitResult | undefined {
		if (digest === undefined) return;
		if (!digestPattern.test(digest)) throw new Error("Invalid parameter-curve fit receipt reference.");
		const { value, hash } = readCadEvidence(this.projectDir, join(this.folder, `pcurve-fit-${digest}.json`), MAX_PROTECTION_BYTES);
		const receipt = value as CadPcurveFitReceipt;
		if (hash !== digest || receipt?.version !== 1 || receipt.taskId !== this.taskId || typeof receipt.sourceFile !== "string" ||
			!Value.Check(PcurveFitSelection, receipt.request) || !Value.Check(PcurveFitQuery, receipt.query) ||
			!digestPattern.test(receipt.boundarySha256) || !digestPattern.test(receipt.evidenceHashes?.probe) ||
			!digestPattern.test(receipt.evidenceHashes?.validity) ||
			receipt.query.edgeIndex !== receipt.request.edgeIndex || !isDeepStrictEqual(receipt.query.faceIndices, receipt.request.faceIndices) ||
			!isDeepStrictEqual(receipt.query.target, receipt.request.target) ||
			!fitReportMatches(receipt.report, receipt.request.bodyIndex, receipt.query)) {
			throw new Error("The saved parameter-curve fit diagnostic is invalid.");
		}
		return { receiptSha256: digest, receipt };
	}

	private fitPointer(name: string) {
		try {
			const { value } = readCadEvidence(this.projectDir, join(this.folder, name), 4096);
			const digest = (value as { sha256?: string } | null)?.sha256;
			if (typeof digest !== "string" || !digestPattern.test(digest)) throw new Error("Invalid parameter-curve fit pointer.");
			return digest;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	approved(file: string): CadRepairRecord | undefined {
		const id = repairOutputId(file);
		if (!id) return;
		const record = this.read(`approved-${id}.json`);
		if (record?.stage === "candidate" && record.candidate?.outputFile === file) return record;
	}

	adopted(file: string): CadRepairRecord | undefined {
		const id = repairOutputId(file);
		if (!id) return;
		const record = this.read(`adopted-${id}.json`);
		if (record?.adoptedSpecHash && record.candidate?.outputFile === file) return record;
	}

	recoverApproved(plan: CadRepairRecord["plan"]): CadRepairRecord | undefined {
		const dir = join(this.projectDir, this.folder);
		for (const name of readdirSync(dir)) {
			const id = name.startsWith("approved-") && name.endsWith(".json") && name.slice(9, -5);
			if (!id || !cadRecordId.test(id)) continue;
			const saved = this.read(name);
			if (saved?.stage === "candidate" && saved.plan.id === plan.id && jsonHash(saved.plan) === jsonHash(plan) &&
				saved.candidate && repairOutputId(saved.candidate.outputFile) === id) return saved;
		}
	}

	saveApproved(record: CadRepairRecord): CadRepairRecord {
		const id = record.candidate && repairOutputId(record.candidate.outputFile);
		if (!id || record.stage !== "candidate") throw new Error("Invalid approved CAD candidate receipt.");
		return this.write(record, `approved-${id}.json`, true);
	}

	saveDismissed(record: CadRepairRecord): void {
		if (record.stage !== "blocked") throw new Error("Only a blocked CAD review can be archived on dismissal.");
		const name = `dismissed-${record.plan.id}.json`;
		const existing = this.read(name);
		if (existing && jsonHash(existing) === jsonHash(record)) return;
		this.write(record, name, true);
	}

	saveAdopted(record: CadRepairRecord): void {
		const id = record.candidate && repairOutputId(record.candidate.outputFile);
		if (id && record.adoptedSpecHash) {
			const name = `adopted-${id}.json`;
			const existing = this.read(name);
			if (existing && jsonHash(existing) === jsonHash(record)) return;
			this.write(record, name, true);
		}
	}

	write(record: CadRepairRecord, name = "current.json", exclusive = false): CadRepairRecord {
		const bytes = JSON.stringify(record);
		if (Buffer.byteLength(bytes) > maxRecordBytes) throw new Error("The CAD review exceeds its evidence limit.");
		this.writeJson(name, bytes, exclusive);
		return record;
	}

	private writeJson(name: string, bytes: string, exclusive: boolean): void {
		const dir = projectGeometryDirectory(this.projectDir, this.folder);
		const tmp = join(dir, `.cad-${randomUUID()}.tmp`);
		const destination = join(dir, name);
		try {
			const fd = openSync(tmp, "wx", 0o600);
			try { writeFileSync(fd, bytes); fsyncSync(fd); }
			finally { closeSync(fd); }
			if (exclusive && existsSync(destination)) throw new Error("An immutable CAD receipt already exists.");
			renameSync(tmp, destination);
			const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
			try { fsyncSync(parent); } finally { closeSync(parent); }
		} finally { rmSync(tmp, { force: true }); }
	}
}
import { validateProtectedHealingJob } from "../../../engine/cad/protected-healing.ts";
