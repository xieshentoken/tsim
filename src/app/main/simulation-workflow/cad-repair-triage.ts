/** Summarize measurements already bound to the current CAD review. */
import { isDeepStrictEqual } from "node:util";
import { cadIndex, cadNumber, cadString, type CadBodyValidity } from "../../../engine/cad/cad-validity.ts";
import { PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { readMeshPartitionEvidence } from "../../../engine/cad/mesh-partition-evidence.ts";
import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
import { boundReconstructionEvidence } from "../../../engine/cad/reconstruction.ts";
import { reconstructionJobFor, type CadRepairView } from "../../shared/cad-workflow.ts";
import type { CadRepairTriage, CadTriageFinding, CadTriageOccurrence, CadTriageStage } from "../../shared/cad-repair-triage.ts";
import { readReconstructionFailure } from "./cad-reconstruction-review.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";
import type { CadRepairRecord } from "./cad-repair-store.ts";

const maximumDisplayedPerOccurrence = 8;
const object = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value)
	? value.flatMap(item => { const row = object(item); return row ? [row] : []; }) : [];
const positiveIndex = (value: unknown): number | undefined => cadIndex(value) && value > 0 ? value : undefined;
const valueMm = (value: unknown): number | undefined => cadNumber(value) && value >= 0 ? value : undefined;
const flag = (value: unknown): boolean | undefined => typeof value === "boolean" ? value : undefined;
const point = (value: unknown): number[] | undefined =>
	Array.isArray(value) && value.length === 3 && value.every(cadNumber) ? value : undefined;
const indices = (value: unknown): number[] | undefined =>
	Array.isArray(value) && value.length <= 64 && value.every(i => positiveIndex(i)) ? value : undefined;
const count = (value: unknown): number | undefined => Array.isArray(value) ? value.length : undefined;

function summarize(findings: CadTriageFinding[]) {
	const measurements = findings.flatMap(row => row.observedDeviationMm ?? []);
	const supportExcess=(row:CadTriageFinding)=>row.analyticSupport ? row.analyticSupport.lowerBoundMm-row.analyticSupport.toleranceMm : 0;
	const sorted = [...findings].sort((a, b) => +(b.approvedTrim ?? false) - +(a.approvedTrim ?? false) ||
		supportExcess(b) - supportExcess(a) ||
		(b.observedDeviationMm ?? -1) - (a.observedDeviationMm ?? -1));
	return { maxMeasuredDeviationMm: measurements.length ? Math.max(...measurements) : undefined,
		reportedFindings: findings.length, omittedFindings: Math.max(0, findings.length - maximumDisplayedPerOccurrence),
		findings: sorted.slice(0, maximumDisplayedPerOccurrence) };
}

function originalOccurrence(body: CadBodyValidity): CadTriageOccurrence {
	const { bodyIndex } = body;
	const findings = body.faces.flatMap((face): CadTriageFinding[] => face.edges.length
		? face.edges.map(edge => ({ kind: "edge", bodyIndex, faceIndices: [face.faceIndex], edgeIndex: edge.edgeIndex,
			originalToleranceMm: edge.toleranceMm, observedDeviationMm: edge.deviation?.maxDeviationMm,
			...(edge.analyticSupport?.status==="exceeds_saved_tolerance" && {analyticSupport:edge.analyticSupport}),
			witnessMm: edge.deviation?.pointMm, boundsMm: edge.boundsMm ?? undefined, statuses: edge.statuses }))
		: [{ kind: "face", bodyIndex, faceIndices: [face.faceIndex], originalToleranceMm: face.toleranceMm,
			boundsMm: face.boundsMm ?? undefined, statuses: face.statuses }]);
	return { bodyIndex, cadName: body.name, instancePath: body.instancePath, standard: body.standard, exact: body.exact,
		failedFacesObserved: body.failedFacesObserved, relationsScanned: body.relationsScanned,
		coverageComplete: body.coverage.complete, coverageReasons: body.coverage.reasons, ...summarize(findings) };
}

type ReconstructionPlan = Extract<CadRepairView["plan"], { strategy: "edge-surface-reconstruction" }>;
type Failure = NonNullable<CadRepairView["failure"]>;

function approvedGuides(plan: ReconstructionPlan, bodyIndex: number) {
	const corner = plan.protection?.pairedConicJunction;
	if (corner?.bodyIndices[1] === bodyIndex) return corner.movingCorner.incidentEdges;
	const scope = plan.protection?.pairedConicTrims;
	const side = scope?.bodyIndices.indexOf(bodyIndex);
	return side === 0 || side === 1 ? scope!.boundaryPairs.map(pair => pair[side]) : [];
}

function readbackOccurrence(plan: ReconstructionPlan, stock: Record<string, unknown>, bodyIndex: number,
	original: CadBodyValidity | undefined, nativeCorner?: Record<string, unknown>,
	exteriorFindings: CadTriageFinding[] = []): CadTriageOccurrence | undefined {
	const neighbors = stock.boundaryNeighborhoods;
	const finalNeighbor = Array.isArray(neighbors) ? object(neighbors.at(-1)) : object(neighbors);
	const lastPass = rows(stock.passes).at(-1);
	const measured = object(stock.finalReadback) ?? object(finalNeighbor?.finalReadback) ?? lastPass;
	if (!measured || (flag(measured.standard) === undefined && flag(measured.exact) === undefined)) return;
	const findings: CadTriageFinding[] = [...exteriorFindings];
	const approved = approvedGuides(plan, bodyIndex);
	for (const guide of approved) {
		const matches = rows(stock.approvedGuideReadback).filter(row => row.edgeIndex === guide.edgeIndex);
		if (matches.length !== 1) continue;
		const item = matches[0]!;
		const residuals = Array.isArray(item.residualsMm) && item.residualsMm.length === guide.faceIndices.length &&
			item.residualsMm.every(n => valueMm(n) !== undefined) ? item.residualsMm as number[] : undefined;
		const anchors = Array.isArray(item.anchorsMm) && item.anchorsMm.length === 2 && item.anchorsMm.every(point)
			? item.anchorsMm as number[][] : undefined;
		const originalTolerances = original?.faces.flatMap(face => face.edges.filter(edge => edge.edgeIndex === guide.edgeIndex)
			.map(edge => edge.toleranceMm)) ?? [];
		const boundOriginalTolerance = nativeCorner?.preservedOriginalSupports === true ? valueMm(
			rows(nativeCorner.incidentTrims).find(trim => trim.edgeIndex === guide.edgeIndex)?.originalEdgeToleranceMm) : undefined;
		findings.push({ kind: "edge", bodyIndex, approvedTrim: true, faceIndices: guide.faceIndices, edgeIndex: guide.edgeIndex,
			receiverEdgeIndex: positiveIndex(item.receiverEdgeIndex), anchorPointsMm: anchors,
			observedDeviationMm: residuals && Math.max(...residuals), stagedToleranceMm: valueMm(item.nativeToleranceMm),
			originalToleranceMm: originalTolerances.length === 0 ? boundOriginalTolerance : Math.max(...originalTolerances),
			receiverToleranceMm: valueMm(item.receiverToleranceMm),
			statuses: typeof item.localExactAndNoGrowth === "boolean"
				? [item.localExactAndNoGrowth ? "Approved trim passed the recorded readback check" : "Approved trim failed the recorded readback check"] : undefined });
	}
	for (const row of rows(measured.measuredBoundaries)) {
		const edgeIndex = positiveIndex(row.edgeIndex);
		if (!edgeIndex || findings.some(f => f.edgeIndex === edgeIndex && f.approvedTrim)) continue;
		findings.push({ kind: "edge", bodyIndex, edgeIndex, receiverEdgeIndex: positiveIndex(row.receiverEdgeIndex),
			faceIndices: indices(row.incidentFaceIndices), observedDeviationMm: valueMm(row.maxReceiverResidualMm),
			stagedToleranceMm: valueMm(row.stagedToleranceMm), receiverToleranceMm: valueMm(row.receiverToleranceMm),
			witnessMm: point(row.pointMm), statuses: cadString(row.category, 80) ? [row.category] : undefined });
	}
	for (const row of rows(measured.toleranceIncreases)) {
		const index = positiveIndex(row.index);
		if (!index || (row.kind !== "edge" && row.kind !== "vertex" && row.kind !== "face")) continue;
		findings.push({ kind: row.kind, bodyIndex, ...(row.kind === "vertex" ? { vertexIndex: index } :
			row.kind === "edge" ? { edgeIndex: index } : { faceIndices: [index] }),
			stagedToleranceMm: valueMm(row.stagedToleranceMm), receiverToleranceMm: valueMm(row.receiverToleranceMm),
			statuses: ["Tolerance increase observed in this readback"] });
	}
	const unknownFaces = count(measured.unattributedFaceIndices);
	const failed = cadIndex(measured.failedEdgeCount) ? measured.failedEdgeCount : undefined;
	const reportedMeasuredBoundaryCount = count(measured.measuredBoundaries);
	return { bodyIndex, cadName: original?.name, instancePath: original?.instancePath,
		standard: flag(measured.standard), exact: flag(measured.exact), failedFacesObserved: count(measured.failedFaceIndices),
		failedFaceIndices: indices(measured.failedFaceIndices),
		failedEdgesObserved: failed, coverageComplete: unknownFaces === 0 && failed !== undefined &&
			reportedMeasuredBoundaryCount !== undefined && failed === reportedMeasuredBoundaryCount ? true : undefined,
		coverageReasons: [...(unknownFaces ? ["Some failing faces have no attributed relation."] : []),
			...(failed !== undefined && reportedMeasuredBoundaryCount !== undefined && failed > reportedMeasuredBoundaryCount
				? ["The saved readback contains a bounded list of the failing edges."] : [])],
		...summarize(findings) };
}

function exteriorReadback(plan: ReconstructionPlan, body: CadBodyValidity, attempts: Record<string, unknown>[]): CadTriageOccurrence | undefined {
	const approved = plan.protection?.exteriorGuideTrims?.rows.filter(row => row.bodyIndex === body.bodyIndex);
	const matches = attempts.filter(attempt => attempt.bodyIndex === body.bodyIndex);
	if (!approved?.length || matches.length !== 1) return;
	const attempt = matches[0]!;
	const proof = object(attempt.proof);
	const received = rows(proof?.rows);
	let passed = 0;
	const findings = approved.flatMap((binding): CadTriageFinding[] => {
		const matched = received.filter(row => row.edgeIndex === binding.edgeIndex && row.targetFaceIndex === binding.targetFaceIndex);
		const row = matched.length === 1 ? matched[0]! : undefined;
		if (!row || row.sourceCurveSha256 !== binding.sourceCurveSha256 ||
			!isDeepStrictEqual(row.sourceTrimsSha256, binding.sourceTrimsSha256) ||
			!isDeepStrictEqual(row.sourceSupportsSha256, binding.sourceSupportsSha256) ||
			!isDeepStrictEqual(row.endpointAnchorsMm, binding.endpointAnchorsMm)) return [];
		const residual = valueMm(row.readbackResidualMm), tolerance = valueMm(row.sourceToleranceMm);
		const accepted = flag(row.readbackTrimPassed);
		if (residual === undefined || !tolerance || accepted === undefined || (accepted && residual > tolerance)) return [];
		if (accepted) passed++;
		return [{ kind: "edge", bodyIndex: body.bodyIndex, edgeIndex: binding.edgeIndex, faceIndices: [binding.targetFaceIndex],
			approvedTrim: true, observedDeviationMm: residual, originalToleranceMm: tolerance,
			receiverEdgeIndex: positiveIndex(row.receiverEdgeIndex), receiverToleranceMm: valueMm(row.readbackToleranceMm),
			anchorPointsMm: binding.endpointAnchorsMm,
			statuses: [accepted ? "Approved trim passed the recorded readback check" : "Approved trim failed the recorded readback check"] }];
	});
	const stock = object(proof?.stock);
	const finalReadback = { ...stock, standard: flag(attempt.ordinary), exact: flag(attempt.exact) };
	const occurrence = readbackOccurrence(plan, { finalReadback }, body.bodyIndex, body, undefined, findings);
	return occurrence && { ...occurrence, approvedTrimReadback: { approved: approved.length, checked: findings.length, passed } };
}

function exchangeTriage(projectDir: string, plan: ReconstructionPlan, bodies: CadBodyValidity[], failure?: Failure)
	: { stage: CadTriageStage; publication?: boolean } {
	const unknown = (reason: string) => ({ stage: { status: "unknown" as const, reason } });
	if (!failure?.evidenceId) return unknown("This attempt has no saved default STEP exchange measurement.");
	try {
		const { details, ...evidence } = readReconstructionFailure(projectDir, plan, failure);
		const assembly = object(details?.reconstruction);
		const native = object(details?.cadReconstruction);
		const allowed = new Set(plan.bodies.map(body => body.index));
		const observed = new Map<number, CadTriageOccurrence>();
		for (const [group, postcut] of [[rows(native?.bodies), false], [rows(assembly?.postCutStock), true]] as const) {
			for (const item of group) {
				if (!cadIndex(item.bodyIndex) || !allowed.has(item.bodyIndex)) continue;
				const stock = postcut ? item : object(item.stockExchange);
				const original = bodies.find(body => body.bodyIndex === item.bodyIndex);
				const corner = plan.protection?.pairedConicJunction?.bodyIndices[1] === item.bodyIndex
					? object(native?.nativeJunction) : undefined;
				const stage = stock && readbackOccurrence(plan, stock, item.bodyIndex, original, corner);
				if (stage) observed.set(item.bodyIndex, stage);
			}
		}
		const exterior = rows(object(assembly?.exteriorGuideTrims)?.readbackAttempts);
		for (const body of bodies) {
			if (!allowed.has(body.bodyIndex)) continue;
			const readback = exteriorReadback(plan, body, exterior);
			if (readback) observed.set(body.bodyIndex, readback);
		}
		const stage: CadTriageStage = observed.size
			? { status: "observed", evidence, occurrences: [...observed.values()], uncheckedOccurrences: allowed.size - observed.size,
				reason: "These results describe what was observed after default STEP readback." }
			: { status: "unknown", evidence, reason: "The saved attempt contains no measured default STEP readback result." };
		return { stage, publication: flag(assembly?.candidatePublished) };
	} catch {
		return unknown("The saved STEP exchange evidence could not be bound to this review and source.");
	}
}

export function unknownCadTriage(source: ReconstructionPlan, reason: string): CadRepairTriage {
	const unknown: CadTriageStage = { status: "unknown", reason };
	return { sourceSha256: source.sourceSha256, workflowRevision: source.workflowRevision, reviewId: source.id,
		original: unknown, exchange: unknown, partition: unknown };
}

function partitionTriage(projectDir: string, record: CadRepairRecord, currentSpecHash: string, candidateSize?: number): CadRepairTriage["partition"] {
	const unknown: CadTriageStage = { status: "unknown", reason: "No verified partition receipt is linked to this revision." };
	const { mesh, candidate } = record;
	const path = mesh?.evidenceFile;
	if (!candidate || candidateSize === undefined || !path || !record.meshEvidenceSha256 || record.meshSpecHash !== currentSpecHash ||
		!/^\.thermal\/mesh-preparations\/mesh-[A-Za-z0-9]+\/preparation\.json$/.test(path)) return unknown;
	try {
		const saved = readCadEvidence(projectDir, path, PROBE_LIMITS.maxOutputBytes);
		const row = object(saved.value);
		if (!row || row.schemaVersion !== 1 || saved.hash !== record.meshEvidenceSha256 || row.sourceFile !== candidate.outputFile ||
			row.sourceSha256 !== candidate.outputSha256 || !isDeepStrictEqual(row.meshPartition, mesh.meshPartition)) return unknown;
		const details = object(row.meshPartition);
		if (!details && record.stage === "mesh_verified" && mesh.status === "mesh_verified" &&
			mesh.mesh?.quality?.mode === "strict" && mesh.mesh.quality.passed) {
			return { status: "observed", evidence: { id: path, sha256: saved.hash, binding: "review-hash" },
				reason: "The saved strict mesh checks passed. The receipt has no individual partition findings." };
		}
		const partition = readMeshPartitionEvidence(details, {
			sha256: candidate.outputSha256, sizeBytes: candidateSize,
		});
		if (!partition) return unknown;
		return { status: "observed", partition, evidence: { id: path, sha256: saved.hash, binding: "review-hash" } };
	} catch {
		return unknown;
	}
}

export function savedCadTriage(projectDir: string, plan: ReconstructionPlan, record: CadRepairRecord, specHash: string, candidateSize?: number) {
	const read = (id: string) => readCadEvidence(projectDir, `${CAD_EVIDENCE_AREA}/evidence/${id}.json`, PROBE_LIMITS.maxOutputBytes);
	const { diagnosis, evidenceHashes } = boundReconstructionEvidence(reconstructionJobFor(plan), read(plan.probeEvidenceId), read(plan.cadValidityEvidenceId));
	if (!isDeepStrictEqual(evidenceHashes, plan.evidenceHashes)) throw new Error("The saved original CAD measurements changed after review.");
	const expected = new Set([...plan.bodies.map(body => body.index), ...plan.protection?.pairedConicJunction?.bodyIndices ?? []]);
	const bodies = diagnosis.bodies.filter(body => expected.has(body.bodyIndex));
	const exchange = exchangeTriage(projectDir, plan, bodies, record.failure);
	return {
		sourceSha256: plan.sourceSha256, workflowRevision: plan.workflowRevision, reviewId: plan.id,
		original: { status: "observed", evidence: { id: plan.cadValidityEvidenceId, sha256: evidenceHashes.validity, binding: "review-hash" },
			occurrences: bodies.map(originalOccurrence), uncheckedOccurrences: diagnosis.assemblyBodyCount - bodies.length },
		exchange: { ...exchange.stage, noEditBaseline: diagnosis.defaultStepComparison },
		partition: partitionTriage(projectDir, record, specHash, candidateSize), publication: exchange.publication,
	} satisfies CadRepairTriage;
}
