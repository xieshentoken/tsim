import type { CadGeometry, SimulationSpec } from "../../../spec/schema.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { AssemblyRepairMapping } from "../../../engine/cad/overlap-repair.ts";
import { FaceGroupStore, type CadFace, type FaceGroupEvidence } from "../../../engine/cad/face-groups.ts";
import { rebindFaceGroup, validateBoundFaces, type FaceCoverageLink } from "../../../engine/cad/face-revision-binding.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker-process.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";
import { jsonHash } from "./execution-store.ts";

interface FaceRevision {
	source: { sha256: string };
	outputFile: string;
	outputSha256: string;
	bodyMapping: AssemblyRepairMapping[];
	faceCorrespondence: FaceCoverageLink[];
	operation: { bodyIndex: number };
	verification: { unchangedOtherInstances: true };
}

export interface FaceRebindingRow {
	id: string;
	sourceFaces: number;
	candidateFaces: number;
	areaMm2: number;
}

export interface FaceRebindingReview {
	geometrySha256: string;
	reviewSha256: string;
	rows: FaceRebindingRow[];
	groups: Array<{ id: string; source: FaceGroupEvidence; faces: CadFace[] }>;
}

const FACE_GROUP_BYTES = 8 * 1024 * 1024;

export async function reviewFaceRebinding(project: string, geometry: CadGeometry, boundaries: SimulationSpec["boundaries"],
	candidate: FaceRevision, engine: Pick<SimulationEngine, "boundCadFaces">, opts: WorkerRunOptions): Promise<FaceRebindingReview | undefined> {
	const references = geometry.faceGroups ?? [];
	if (!references.length) return;
	if (!engine.boundCadFaces) throw new Error("Native face binding is unavailable on this installation.");
	if (new Set(references.map(ref => ref.id)).size !== references.length) throw new Error("The source has duplicate face-group IDs.");
	const sourceGroups = references.map(reference => {
		const { value, hash } = readCadEvidence(project, `.thermal/face-groups/${reference.evidenceId}.json`, FACE_GROUP_BYTES);
		const source = value as FaceGroupEvidence;
		if (hash !== reference.evidenceSha256 || source?.schemaVersion !== 1 || source.evidenceId !== reference.evidenceId ||
			source.fileSha256 !== candidate.source.sha256 || !Array.isArray(source.faces) || !source.faces.length) {
			throw new Error(`Face group '${reference.id}' is not bound to the original STEP.`);
		}
		return { reference, source };
	});
	const sourceBodies = [...new Set(sourceGroups.flatMap(({ source }) => source.faces.map(face => face.bodyIndex)))].sort((a, b) => a - b);
	const candidateBodies = sourceBodies.map(index => {
		const body = candidate.bodyMapping.find(item => item.sourceIndex === index);
		if (!body) throw new Error("A face group refers to an unresolved source assembly occurrence.");
		return body.candidateIndex;
	});
	const source = validateBoundFaces(await engine.boundCadFaces(geometry.file, candidate.source.sha256, sourceBodies, opts),
		candidate.source.sha256, sourceBodies);
	const output = validateBoundFaces(await engine.boundCadFaces(candidate.outputFile, candidate.outputSha256, candidateBodies, opts),
		candidate.outputSha256, candidateBodies);
	opts.signal?.throwIfAborted();
	const correspondence = [...candidate.faceCorrespondence];
	if (candidate.verification.unchangedOtherInstances) {
		for (const body of candidate.bodyMapping.filter(row => row.sourceIndex !== candidate.operation.bodyIndex && sourceBodies.includes(row.sourceIndex))) {
			for (const pick of source.faces.filter(row => row.face.bodyIndex === body.sourceIndex)) {
				const { face } = pick;
				const matches = output.faces.filter(target => target.face.bodyIndex === body.candidateIndex &&
					Math.abs(target.face.areaMm2 - face.areaMm2) <= 1e-7 &&
					target.face.centroidMm.every((value, i) => Math.abs(value - face.centroidMm[i]) <= 2e-6) &&
					target.face.boundsMm.every((value, i) => Math.abs(value - face.boundsMm[i]) <= 2e-6));
				if (matches.length === 1) correspondence.push({ bodyIndex: body.sourceIndex, sourceFaceIndex: pick.nativeFaceIndex,
					sourceAreaMm2: face.areaMm2, candidateFaceIndices: [matches[0].nativeFaceIndex], candidateAreasMm2: [matches[0].face.areaMm2],
					overlapAreasMm2: [face.areaMm2], orientationPreserved: true });
			}
		}
	}
	const groups = sourceGroups.map(({ reference, source: record }) => ({
		id: reference.id, source: record, faces: rebindFaceGroup(record, source, output, candidate.bodyMapping, correspondence),
	}));
	const assigned = new Map<string, string>();
	for (const boundary of boundaries) {
		if (boundary.where.kind !== "faceGroup") continue;
		const { id } = boundary.where;
		const group = groups.find(row => row.id === id);
		if (!group) throw new Error(`Boundary '${boundary.id}' is missing its candidate face group.`);
		for (const face of group.faces) {
			const key = `${face.bodyIndex}:${face.faceIndex}`;
			const previous = assigned.get(key);
			if (previous && previous !== boundary.id) {
				throw new Error(`Candidate face ${key} would carry both '${previous}' and '${boundary.id}'. Review these boundaries before adopting.`);
			}
			assigned.set(key, boundary.id);
		}
	}
	const rows = groups.map(group => ({ id: group.id, sourceFaces: group.source.faces.length,
		candidateFaces: group.faces.length, areaMm2: group.source.areaMm2 }));
	const reviewSha256 = jsonHash([candidate.source.sha256, candidate.outputSha256, references,
		groups.map(group => [group.id, group.faces.map(face => [face.bodyIndex, face.faceIndex, face.areaMm2])])]);
	return { geometrySha256: candidate.outputSha256, reviewSha256, rows, groups };
}

/** The draft switches to the new immutable group receipts only after all groups pass. */
export function saveReboundFaceGroups(project: string, geometry: CadGeometry, review?: FaceRebindingReview): CadGeometry {
	if (!review) return geometry;
	const store = new FaceGroupStore(project);
	const references = geometry.faceGroups?.map(reference => {
		const row = review.groups.find(group => group.id === reference.id);
		if (!row) throw new Error("The verified candidate face bindings are incomplete.");
		return { reference, row };
	});
	if (!references?.length || references.length !== review.groups.length) throw new Error("The named face bindings changed during adoption.");
	return { ...geometry, faceGroups: references.map(({ reference, row }) => {
		const saved = store.save({ name: row.source.name, by: "user", how: `Approved native area mapping from ${row.source.evidenceId}`,
			file: geometry.file, fileSha256: review.geometrySha256, faces: row.faces });
		return { ...reference, evidenceId: saved.evidence.evidenceId, evidenceSha256: saved.evidenceSha256 };
	}) };
}
