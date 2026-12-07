import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { cadEvidenceId } from "../../../engine/cad/cad-validity.ts";
import { PROBE_LIMITS, type GeometryBodyEvidence } from "../../../engine/cad/diagnostics.ts";
import { boundLocalOverlapEvidence, parseOverlapProtection, verifyOverlapProtectionEvidence,
	type MeasuredOverlapProtection, type OverlapBounds } from "../../../engine/cad/local-overlap.ts";
import type { OverlapRepairJob } from "../../../engine/cad/overlap-repair.ts";
import type { ReconstructionProtection } from "../../../engine/cad/reconstruction.ts";
import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
import { affectedObservations, preservedGeometry, sourceObservations } from "./cad-measured-protection.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";

function loadMeasurement(projectDir: string, job: OverlapRepairJob, id: string) {
	if (!cadEvidenceId(id)) throw new Error("Use the evidence ID returned by the local Boolean measurement.");
	const evidenceFile = `${CAD_EVIDENCE_AREA}/evidence/${id}.json`;
	const { value, hash } = readCadEvidence(projectDir, evidenceFile, PROBE_LIMITS.maxOutputBytes);
	return { evidence: boundLocalOverlapEvidence(value, job, id, evidenceFile), hash };
}

function inside(inner: OverlapBounds, outer: OverlapBounds) {
	return inner.min.every((lo, i) => lo >= outer.min[i]! && inner.max[i]! <= outer.max[i]!);
}

export function generateOverlapProtection(projectDir: string, job: OverlapRepairJob, id: string,
	retain: GeometryBodyEvidence, trim: GeometryBodyEvidence, prior: ReconstructionProtection[]) {
	const { evidence, hash } = loadMeasurement(projectDir, job, id);
	if (!evidence.repairEligible || !evidence.measurement) {
		throw new Error("A clean, positive Boolean volume with all of its closed components inside the measured window is required for review.");
	}
	if ([retain, trim].some(body => evidence.occurrences.find(row => row.bodyIndex === body.index)?.cadName !== body.cadName)) {
		throw new Error("The local Boolean evidence and the probe identify different STEP occurrences.");
	}
	const components = evidence.measurement.components;
	const samePair = (indices: number[]) => indices.includes(retain.index) && indices.includes(trim.index);
	for (const scope of prior) {
		const ownership = [...scope.naturalInterfaces ?? [], ...scope.overlapWindows ?? [],
			...(scope.pairedConicJunction ? [scope.pairedConicJunction] : [])];
		if (ownership.some(row => samePair(row.bodyIndices) && row.bodyIndices[0] !== retain.index)) {
			throw new Error("The proposed trim reverses an earlier source-bound retain/trim decision.");
		}
		const windows = (scope.overlapWindows ?? []).filter(row => samePair(row.bodyIndices));
		if (windows.length && components.some(component => !windows.some(window => inside(component.boundsMm, window.boundsMm)))) {
			throw new Error("The measured overlap extends outside the earlier approved removal window for this pair.");
		}
	}
	const [{ faceIndices, edgeIndices }] = preservedGeometry([trim.index], prior);
	const referenceGaps = affectedObservations([trim.index], prior.flatMap(scope => scope.referenceGaps ?? []));
	const manifest = parseOverlapProtection({
		schemaVersion: 1, sourceSha256: job.sourceSha256, retainBodyIndex: retain.index, trimBodyIndex: trim.index,
		boundsMm: job.boundsMm, overlapEvidenceId: id, overlapEvidenceSha256: hash, volumeMm3: evidence.measurement.volumeMm3,
		components, protectedTrim: { faceIndices, edgeIndices },
		observations: { ...sourceObservations([trim.index], prior), ...(referenceGaps.length && { referenceGaps }) },
	}, job);
	verifyOverlapProtectionEvidence(manifest, evidence, hash);
	const bytes = JSON.stringify(manifest, null, 2) + "\n";
	return { bytes, measuredOverlap: { sha256: createHash("sha256").update(bytes).digest("hex"), manifest } };
}

export function verifySavedOverlapProtection(projectDir: string, job: OverlapRepairJob, protection: MeasuredOverlapProtection,
	saved: { hash: string; value: unknown }) {
	const manifest = parseOverlapProtection(saved.value, job);
	if (saved.hash !== protection.sha256 || !isDeepStrictEqual(manifest, protection.manifest)) {
		throw new Error("The protection JSON changed since the CAD review.");
	}
	const { evidence, hash } = loadMeasurement(projectDir, job, manifest.overlapEvidenceId);
	verifyOverlapProtectionEvidence(manifest, evidence, hash);
}
