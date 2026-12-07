import { lstatSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join, sep } from "node:path";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { parseCadRepair, type CadRepairCandidate } from "../../../engine/cad/pcurve-repair.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { CAD_EVIDENCE_AREA, isManagedRepairPath, repairOutputId } from "../../../engine/cad/repair-path.ts";
import { reconstructionJobFor, type CadRepairPlan } from "../../shared/cad-workflow.ts";
import type { CadRepairRecord, CadRepairStore } from "./cad-repair-store.ts";
import { jsonHash, readNativeJson } from "./execution-store.ts";

export function readCadEvidence(projectDir: string, file: string, maxBytes: number) {
	const path = join(projectDir, file);
	if (typeof file !== "string" || isAbsolute(file) || file.includes("\\") || file.split("/").includes("..") ||
		!path.startsWith(projectDir + sep) || realpathSync(path) !== path || lstatSync(path).size > maxBytes) {
		throw new Error("The project CAD evidence is outside the project, linked or oversized.");
	}
	return readNativeJson(path);
}

export async function verifyStepIdentity(projectDir: string, file: string, hash: string, signal?: AbortSignal): Promise<void> {
	const path = projectStepFile(projectDir, file);
	if ((await inspectedSource(path, signal)).sha256 !== hash) throw new Error("The STEP bytes changed since review. Inspect the current file again.");
	signal?.throwIfAborted();
}

export function verifyCandidateEvidence(projectDir: string, plan: CadRepairPlan, candidate: CadRepairCandidate): void {
	if (!repairOutputId(candidate.outputFile) || candidate.metadataFile !== candidate.outputFile.replace(/step$/, "json")) {
		throw new Error("The saved candidate path is invalid.");
	}
	const { value } = readCadEvidence(projectDir, candidate.metadataFile, 8 * 1024 * 1024);
	const metadata = value as { sourceFile?: unknown; outputFile?: unknown };
	let validOperation;
	if (plan.strategy === "edge-surface-reconstruction") {
		const { file: _file, sourceSha256: _source, evidenceHashes, ...operation } = reconstructionJobFor(plan);
		validOperation = candidate.schemaVersion === 4 && isDeepStrictEqual(candidate.operation, operation) &&
			isDeepStrictEqual(candidate.evidenceHashes, evidenceHashes);
	} else if (plan.strategy === "protected-healing") {
		validOperation = candidate.schemaVersion === 5 && isDeepStrictEqual(candidate.operation, plan.operation);
	} else if (plan.strategy === "pcurve-reprojection") {
		validOperation = candidate.schemaVersion === 3 && candidate.operation.bodyIndex === plan.body.index &&
			candidate.operation.cadValidityEvidenceId === plan.cadValidityEvidenceId && jsonHash(candidate.operation.boundsMm) === jsonHash(plan.boundsMm);
	} else {
		validOperation = (candidate.schemaVersion === 1 || candidate.schemaVersion === 2) &&
			candidate.operation.retainBodyIndex === plan.retain.index && candidate.operation.trimBodyIndex === plan.trim.index &&
			(plan.backend !== "assembly" || candidate.schemaVersion === 2) && jsonHash(candidate.operation.boundsMm) === jsonHash(plan.boundsMm) &&
			(!plan.measuredOverlap || (candidate.schemaVersion === 2 &&
				candidate.verification.measuredProtectionSha256 === plan.measuredOverlap.sha256));
	}
	verifyReviewEvidence(projectDir, plan);
	if (metadata.sourceFile !== plan.sourceFile || metadata.outputFile !== candidate.outputFile ||
		jsonHash(parseCadRepair(metadata)) !== jsonHash(parseCadRepair(candidate)) || candidate.source.sha256 !== plan.sourceSha256 ||
		!validOperation) {
		throw new Error("The saved repair candidate evidence differs from the reviewed plan.");
	}
}

function verifyReviewEvidence(projectDir: string, plan: CadRepairPlan): void {
	if (plan.strategy === "protected-healing") {
		const saved = readCadEvidence(projectDir, `${CAD_EVIDENCE_AREA}/evidence/${plan.cadValidityEvidenceId}.json`, PROBE_LIMITS.maxOutputBytes);
		if (saved.hash !== plan.nativeEvidenceSha256) throw new Error("The native healing evidence changed after review.");
	}
	if (plan.strategy !== "edge-surface-reconstruction") return;
	for (const [id, hash] of [[plan.probeEvidenceId, plan.evidenceHashes.probe], [plan.cadValidityEvidenceId, plan.evidenceHashes.validity]]) {
		const saved = readCadEvidence(projectDir, `${CAD_EVIDENCE_AREA}/evidence/${id}.json`, PROBE_LIMITS.maxOutputBytes);
		if (saved.hash !== hash) throw new Error("The probe or validity evidence changed since reconstruction review.");
	}
}

interface Lineage {
	file: string;
	sha256: string;
	ancestors: CadRepairCandidate[];
}

/** An incoming revision must descend through this task's approved, immutable receipts. */
export async function approvedLineage(store: CadRepairStore, source: string, hash: string, signal?: AbortSignal): Promise<Lineage> {
	const receipts: CadRepairRecord[] = [];
	const seen = new Set<string>();
	let file = source;
	let sha256 = hash;
	for (;;) {
		if (seen.has(file)) throw new Error("CAD repair lineage contains a cycle.");
		seen.add(file);
		await verifyStepIdentity(store.projectDir, file, sha256, signal);
		if (!isManagedRepairPath(file)) break;
		const receipt = store.approved(file);
		if (!receipt?.candidate || receipt.candidate.outputSha256 !== sha256) throw new Error("The source revision has no matching approval in this task.");
		verifyCandidateEvidence(store.projectDir, receipt.plan, receipt.candidate);
		receipts.push(receipt);
		file = receipt.plan.sourceFile;
		sha256 = receipt.plan.sourceSha256;
	}
	const ancestors = receipts.reverse().map((receipt, index) => {
		const claim = receipt.plan.baseline;
		if ((index === 0 && claim) || (index > 0 && (!claim || claim.file !== file || claim.sha256 !== sha256 || claim.revisions !== index))) {
			throw new Error("A saved CAD repair receipt does not match its approved baseline lineage.");
		}
		return receipt.candidate!;
	});
	return { file, sha256, ancestors };
}

export async function reviewedLineage(store: CadRepairStore, plan: CadRepairPlan, signal?: AbortSignal): Promise<Lineage> {
	verifyReviewEvidence(store.projectDir, plan);
	const lineage = await approvedLineage(store, plan.sourceFile, plan.sourceSha256, signal);
	const { baseline } = plan;
	if ((!baseline && lineage.ancestors.length) || (baseline && (baseline.file !== lineage.file ||
		baseline.sha256 !== lineage.sha256 || baseline.revisions !== lineage.ancestors.length))) {
		throw new Error("The candidate source no longer matches the reviewed CAD lineage.");
	}
	return lineage;
}
