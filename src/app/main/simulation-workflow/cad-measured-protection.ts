import { createHash } from "node:crypto";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import type { GeneratedCadProtection } from "../../../engine/cad/exterior-protection.ts";
import { parseProtectionManifest, type ReconstructionJob, type ReconstructionProtection } from "../../../engine/cad/reconstruction.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker-process.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { PcurveTrial } from "../../../engine/cad/pcurve-exception.ts";

export function preservedGeometry(bodyIndices: number[], prior: ReconstructionProtection[]) {
	const entities = new Map(bodyIndices.map(bodyIndex =>
		[bodyIndex, { faceIndices: new Set<number>(), edgeIndices: new Set<number>() }]));
	const lock = (bodyIndex: number, faces: number[], edges: number[] = []) => {
		const item = entities.get(bodyIndex);
		faces.forEach(face => item?.faceIndices.add(face));
		edges.forEach(edge => item?.edgeIndices.add(edge));
	};
	for (const protection of prior) {
		const conic = protection.pairedConicTrims;
		if (conic) for (const [side, bodyIndex] of conic.bodyIndices.entries()) {
			lock(bodyIndex, conic.facePairs.map(pair => pair.faceIndices[side]!),
				conic.boundaryPairs.map(pair => pair[side]!.edgeIndex));
		}
		const junction = protection.pairedConicJunction;
		if (junction) {
			lock(junction.bodyIndices[0], junction.retainedGuide.faceIndices, [junction.retainedGuide.edgeIndex]);
			lock(junction.bodyIndices[1], [junction.movingCorner.faceIndex, ...junction.movingCorner.incidentEdges.flatMap(edge => edge.faceIndices)],
				junction.movingCorner.incidentEdges.map(edge => edge.edgeIndex));
		}
		for (const row of protection.exteriorGuideTrims?.rows ?? []) lock(row.bodyIndex, [], [row.edgeIndex]);
		for (const row of protection.referenceGaps ?? []) lock(row.authorityBodyIndex, [row.authoritativeFaceIndex, row.conflictingFaceIndex]);
		for (const row of protection.naturalInterfaces ?? []) {
			lock(row.bodyIndices[0], row.retainedFaceIndices);
			lock(row.bodyIndices[1], row.trimmedFaceIndices);
		}
	}
	return [...entities.entries()].map(([bodyIndex, item]) => ({
		bodyIndex, faceIndices: [...item.faceIndices].sort((a, b) => a - b), edgeIndices: [...item.edgeIndices].sort((a, b) => a - b),
	}));
}

export function sourceObservations(bodyIndices: number[], prior: ReconstructionProtection[]): ReconstructionProtection {
	const contacts = affectedObservations(bodyIndices, prior.flatMap(scope => scope.contacts ?? []));
	const gaps = affectedObservations(bodyIndices, prior.flatMap(scope => scope.gaps ?? []));
	const occupancy = affectedObservations(bodyIndices, prior.flatMap(scope => (scope.occupancy ?? []).map(({ bodyIndices, pointMm, states }) =>
		({ bodyIndices, pointMm, states }))));
	return { ...(contacts.length && { contacts }), ...(gaps.length && { gaps }), ...(occupancy.length && { occupancy }) };
}

export function affectedObservations<T extends { bodyIndices: number[] }>(bodyIndices: number[], rows: T[]) {
	return [...new Map(rows.filter(row => row.bodyIndices.some(index => bodyIndices.includes(index)))
		.map(row => [JSON.stringify(row), row])).values()];
}

export async function measureCadProtection(engine: SimulationEngine, workflow: WorkflowDraftStore,
	job: Omit<ReconstructionJob, "protection"> & { pairedEdgeIndex?: number }, prior: ReconstructionProtection[], options: WorkerRunOptions,
	onPcurveTrial?: (trial: PcurveTrial) => void) {
	if (!engine.measureExteriorProtection) throw new Error("The current CAD engine cannot measure a local trim proposal.");
	const userPolicy = workflow.get().fields.find(field => field.key === "repair.ownershipPolicy");
	const policies = userPolicy?.candidates.flatMap(candidate => candidate.kind === "user" && candidate.userMessage
		? [{ messageId: candidate.userMessage.id, quote: candidate.userMessage.quote }] : []);
	const result = await engine.measureExteriorProtection({ ...job, locks: preservedGeometry(job.bodyIndices, prior) }, options);
	if (result.trial) onPcurveTrial?.(result.trial);
	const uncovered = result.bodies.find(body => !body.fits.length);
	if (uncovered) {
		const paired = job.pairedEdgeIndex;
		const findings = uncovered.deferred.filter(row => paired === undefined || row.edgeIndex === paired).slice(0, 4)
			.map(row => `edge ${row.edgeIndex}, face ${row.faceIndex}: ${row.reason}`).join(" ");
		if (paired !== undefined) throw new Error(`Body ${uncovered.bodyIndex} has no verified two-sided repair on original edge ${paired}. ${findings || "The saved diagnosis does not measure failures on both sides."}`);
		throw new Error(`Body ${uncovered.bodyIndex} has no measured one-sided trim that preserves the existing geometry. ${findings}`.trim());
	}
	const manifest = {
		schemaVersion: 1, sourceSha256: job.sourceSha256, bodyIndices: job.bodyIndices,
		protection: {
			...sourceObservations(job.bodyIndices, prior),
			exteriorGuideTrims: { schemaVersion: job.pairedEdgeIndex === undefined ? 1 : 2, sourceSha256: job.sourceSha256, rows: result.rows },
		},
	};
	const protection = parseProtectionManifest(manifest, job.sourceSha256, job.bodyIndices);
	const bytes = JSON.stringify(manifest, null, 2) + "\n";
	const generatedProtection: GeneratedCadProtection = {
		sha256: createHash("sha256").update(bytes).digest("hex"), bodies: result.bodies,
		...(policies?.length === 1 && userPolicy?.status !== "conflict" && policies[0]!.quote.length <= 1000 && { policy: policies[0] }),
	};
	return { protection, generatedProtection, bytes };
}
