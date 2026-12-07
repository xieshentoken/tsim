import { isDeepStrictEqual } from "node:util";
import type { ExteriorGuideTrims } from "../../../engine/cad/reconstruction-exterior-types.ts";
import { cadDigest, cadEvidenceId, cadNumber } from "../../../engine/cad/cad-validity.ts";
import { RECONSTRUCTION_FAILURE_BYTES } from "../../../engine/cad/reconstruction.ts";
import type { PairedConicJunction } from "../../../engine/cad/reconstruction-conic-junction-types.ts";
import type { PairedConicGuideReadback, PairedConicTrims } from "../../../engine/cad/reconstruction-conic-types.ts";
import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
import { reconstructionJobFor, type CadReconstructionBodyCheck, type CadRepairPlan, type CadRepairView } from "../../shared/cad-workflow.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const count = (value: unknown) => Array.isArray(value) ? value.length : undefined;
const measuredCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const measuredFlag = (value: unknown) => typeof value === "boolean" ? value : undefined;

function stockReadback(value: unknown) {
	const exchange = record(value);
	if (!exchange) return;
	const neighborhoods = exchange.boundaryNeighborhoods;
	const passes = exchange.passes;
	const lastNeighborhood = Array.isArray(neighborhoods) ? record(neighborhoods.at(-1)) : record(neighborhoods);
	const finalReadback = record(exchange.finalReadback) ?? record(lastNeighborhood?.finalReadback);
	const observedPass = Array.isArray(passes) ? record(passes.at(-1)) : undefined;
	const readback = finalReadback ?? observedPass;
	if (!readback) return;
	return {
		ordinary: readback.standard,
		exact: readback.exact,
		failedFaces: count(readback.failedFaceIndices),
		unmatchedFailedFaces: count(readback.receiverOnlyFailedFaceIndices),
		failedEdges: measuredCount(readback.failedEdgeCount) ?? count(readback.measuredBoundaries),
		toleranceIncreases: count(readback.toleranceIncreases),
		transportIssues: count(readback.transportIssues),
		...(finalReadback ? { acceptedPrivateEdits: count(lastNeighborhood?.acceptedEdits) } : { observedPass: readback.pass }),
	};
}

type PairedConicApproval = PairedConicTrims | PairedConicJunction;

function sourceGuides(scope: PairedConicApproval, bodyIndex: number) {
	if ("movingCorner" in scope) return bodyIndex === scope.bodyIndices[1] ? scope.movingCorner.incidentEdges : [];
	const side = scope.bodyIndices.indexOf(bodyIndex);
	return side < 0 ? [] : scope.boundaryPairs.map(pair => pair[side]!);
}

function approvedConicReadback(value: unknown, scope: PairedConicApproval, bodyIndex: number): PairedConicGuideReadback[] | undefined {
	const stock = record(value);
	const allowed = stock?.approvedGuideReadback;
	const rejected = stock?.rejectedApprovedGuideIndices;
	if (!Array.isArray(allowed) || !Array.isArray(rejected)) return;
	const rows = allowed.map(record);
	return sourceGuides(scope, bodyIndex).flatMap(({ edgeIndex, faceIndices }) => {
		const matches = rows.filter(row => row?.edgeIndex === edgeIndex);
		if (matches.length !== 1) return [];
		const { localExactAndNoGrowth, nativeToleranceMm, receiverToleranceMm, residualsMm } = matches[0]!;
		if (typeof localExactAndNoGrowth !== "boolean" || !cadNumber(nativeToleranceMm) || nativeToleranceMm <= 0 ||
			!cadNumber(receiverToleranceMm) || receiverToleranceMm <= 0 || !Array.isArray(residualsMm) ||
			residualsMm.length !== faceIndices.length || !residualsMm.every(n => cadNumber(n) && n >= 0)) return [];
		return [{ edgeIndex, passed: localExactAndNoGrowth && !rejected.includes(edgeIndex),
			originalToleranceMm: nativeToleranceMm, observedDeviationMm: Math.max(...residualsMm), receiverToleranceMm }];
	});
}

/** Keep exact native reports on disk and show the measured partial outcome in the task. */
export function partialReconstructionFailure(details: Record<string, unknown>, approvedScope?: PairedConicApproval | ExteriorGuideTrims) {
	const assembly = record(details.reconstruction);
	if (!assembly) return;
	const { stage, identity, selected, sourceProtection, stepPreservation } = assembly;
	const protection = record(record(assembly.operation)?.protection);
	const requestScope = approvedScope && "rows" in approvedScope ? protection?.exteriorGuideTrims :
		approvedScope && "movingCorner" in approvedScope ? protection?.pairedConicJunction : protection?.pairedConicTrims;
	const scope = approvedScope && record(assembly.source)?.sha256 === approvedScope.sourceSha256 &&
		isDeepStrictEqual(approvedScope, requestScope) ? approvedScope : undefined;
	const candidatePublished = scope ? measuredFlag(assembly.candidatePublished) : undefined;
	const kernel = record(details.cadReconstruction);
	const checks = new Map<number, CadReconstructionBodyCheck>();
	const summarizeReadback = (stock: ReturnType<typeof stockReadback>) => stock && ({
		exact: measuredFlag(stock.exact), failedFaces: stock.failedFaces, unmatchedFaces: stock.unmatchedFailedFaces,
		failedEdges: measuredCount(stock.failedEdges), toleranceIncreases: stock.toleranceIncreases,
	});
	const bodies = Array.isArray(kernel?.bodies) ? kernel.bodies.map(raw => {
		const { bodyIndex, reason, sourceFailedFaceCount, failedFaceIndices, nativeTolerancesPreserved,
			modifiedFaceIndices, reconstructedEdges, reconstructedSupports, unresolved, stockExchange, exact } = record(raw) ?? {};
		const index = measuredCount(bodyIndex);
		const stock = stockReadback(stockExchange);
		if (index !== undefined) {
			const guides = scope && !("rows" in scope) ? approvedConicReadback(stockExchange, scope, index) : undefined;
			checks.set(index, {
				bodyIndex: index, nativeExact: measuredFlag(exact), nativeFailedFaces: count(failedFaceIndices),
				...(stock && { readback: summarizeReadback(stock) }),
				...(guides?.length && { approvedConicGuides: guides }),
			});
		}
		return { bodyIndex, reason, sourceFailedFaceCount, remainingFailedFaces: count(failedFaceIndices),
			nativeTolerancesPreserved, modifiedFaces: count(modifiedFaceIndices), reconstructedEdges: count(reconstructedEdges),
			reconstructedSupports: count(reconstructedSupports), unresolvedRelations: count(unresolved),
			stockReadback: stock };
	}) : undefined;
	for (const item of Array.isArray(selected) ? selected : []) {
		const body = record(item);
		const index = measuredCount(body?.bodyIndex);
		if (index !== undefined && !checks.has(index)) checks.set(index, { bodyIndex: index, nativeExact: measuredFlag(body?.nativeExact) });
	}
	const exterior = scope && "rows" in scope ? record(assembly.exteriorGuideTrims) : undefined;
	if (scope && "rows" in scope && Array.isArray(exterior?.nativeAttempts)) {
		for (const entry of exterior.nativeAttempts) {
			const attempt = record(entry);
			const index = measuredCount(attempt?.bodyIndex);
			if (index === undefined) continue;
			const measured = record(attempt?.proof)?.rows;
			if (!Array.isArray(measured)) continue;
			const received = Array.isArray(exterior.readbackAttempts)
				? exterior.readbackAttempts.map(record).filter(row => row?.bodyIndex === index) : [];
			const after = received.length === 1 ? received[0] : undefined;
			const receivedProof = record(after?.proof);
			const stock = stockReadback({ finalReadback: record(receivedProof?.stock) });
			const receivedRows = Array.isArray(receivedProof?.rows) ? receivedProof.rows.map(record) : [];
			const bindings = scope.rows.filter(row => row.bodyIndex === index);
			const trims = bindings.flatMap(({ edgeIndex, targetFaceIndex }) => {
				const found = measured.map(record).filter(row => row?.edgeIndex === edgeIndex && row?.targetFaceIndex === targetFaceIndex);
				const trial = found.length === 1 ? found[0] : undefined;
				const nativeResidualMm = trial?.nativeResidualMm, sourceToleranceMm = trial?.sourceToleranceMm;
				const matches = receivedRows.filter(row => row?.edgeIndex === edgeIndex && row?.targetFaceIndex === targetFaceIndex);
				const fresh = matches.length === 1 ? matches[0] : undefined;
				const readback = cadNumber(fresh?.readbackResidualMm) && fresh.readbackResidualMm >= 0 &&
					typeof fresh.readbackTrimPassed === "boolean"
					? { residualMm: fresh.readbackResidualMm, passed: fresh.readbackTrimPassed } : undefined;
				return cadNumber(nativeResidualMm) && nativeResidualMm >= 0 && cadNumber(sourceToleranceMm) && sourceToleranceMm > 0
					? [{ edgeIndex, targetFaceIndex, nativeResidualMm, sourceToleranceMm, ...(readback && { readback }) }] : [];
			});
			if (trims.length) checks.set(index, { ...checks.get(index), bodyIndex: index,
				nativeExact: measuredFlag(attempt?.exact), approvedExteriorTrims: trims,
				...(after && { readback: summarizeReadback(stock) ?? { exact: measuredFlag(after.exact) } }) });
		}
	}
	const postCutStock = Array.isArray(assembly.postCutStock) ? assembly.postCutStock.flatMap(raw => {
		const body = record(raw);
		const index = measuredCount(body?.bodyIndex);
		if (index === undefined) return [];
		const stock = stockReadback(body);
		if (stock) checks.set(index, { ...checks.get(index), bodyIndex: index, readback: summarizeReadback(stock) });
		return [{ bodyIndex: index, accepted: measuredFlag(body?.accepted), stockReadback: stock }];
	}) : undefined;
	return { ...(typeof stage === "string" && { stage }), ...(candidatePublished !== undefined && { candidatePublished }),
		bodyChecks: [...checks.values()],
		details: { identity, selected, sourceProtection, stepPreservation, bodies, postCutStock, ...(exterior && { exteriorGuideTrims: exterior }) } };
}

type Failure = NonNullable<CadRepairView["failure"]>;

/** Read only the failure envelope named by the exact reviewed operation. */
export function readReconstructionFailure(projectDir: string, plan: Extract<CadRepairPlan, { strategy: "edge-surface-reconstruction" }>, failure: Failure) {
	const { evidenceId, evidenceFile, evidenceSha256 } = failure;
	if (!cadEvidenceId(evidenceId) || evidenceFile !== `${CAD_EVIDENCE_AREA}/evidence/${evidenceId}.json`) {
		throw new Error("The saved review has no matching STEP readback evidence file.");
	}
	const { value, hash } = readCadEvidence(projectDir, evidenceFile, RECONSTRUCTION_FAILURE_BYTES);
	if (evidenceSha256 !== undefined && (!cadDigest(evidenceSha256) || hash !== evidenceSha256)) {
		throw new Error("The saved STEP readback evidence changed after review.");
	}
	const evidence = record(value);
	const { file, sourceSha256, ...operation } = reconstructionJobFor(plan);
	if (evidence?.schemaVersion !== 1 || evidence.status !== "blocked" || evidence.strategy !== plan.strategy ||
		evidence.phase !== failure.phase || evidence.file !== file || evidence.sourceSha256 !== sourceSha256 ||
		!isDeepStrictEqual(evidence.operation, operation)) throw new Error("The saved evidence belongs to a different CAD revision or operation.");
	return { id: evidenceId, sha256: hash, binding: evidenceSha256 ? "review-hash" as const : "saved-operation" as const,
		details: record(evidence.details) };
}

/** Old review checkpoints only saved native counts. Recover STEP measurements from their task evidence. */
export function recoverReconstructionReview(projectDir: string, plan: Extract<CadRepairPlan, { strategy: "edge-surface-reconstruction" }>, failure: Failure): Failure {
	try {
		const evidence = readReconstructionFailure(projectDir, plan, failure);
		const reconstruction = partialReconstructionFailure(evidence.details ?? {}, plan.protection?.exteriorGuideTrims ?? plan.protection?.pairedConicJunction ?? plan.protection?.pairedConicTrims);
		if (!reconstruction) throw new Error("The saved evidence has no reconstruction measurements.");
		return { ...failure, reconstruction };
	} catch (error) {
		return { ...failure, diagnosticNote: `Could not load saved STEP readback measurements. ${error instanceof Error ? error.message : String(error)}` };
	}
}
