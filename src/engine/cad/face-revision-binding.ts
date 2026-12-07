import type { CadFace, FaceGroupEvidence } from "./face-groups.ts";
import type { AssemblyRepairMapping } from "./overlap-repair.ts";
import { cadDigest, cadIndex, cadNumber, cadString } from "./cad-validity.ts";

export interface BoundFace {
	nativeFaceIndex: number;
	instancePath: string[];
	face: CadFace;
}

export interface BoundFaceInventory {
	sourceSha256: string;
	faces: BoundFace[];
}

/** Native directed coverage after the candidate's independent STEP readback. */
export interface FaceCoverageLink {
	bodyIndex: number;
	sourceFaceIndex: number;
	candidateFaceIndices: number[];
	sourceAreaMm2: number;
	candidateAreasMm2: number[];
	overlapAreasMm2: number[];
	orientationPreserved: true;
}

const numberList = (input: unknown, count: number): input is number[] =>
	Array.isArray(input) && input.length === count && input.every(cadNumber);
const index = (body: number, face: number) => `${body}:${face}`;
const nativeIndex = (value: unknown): value is number => cadIndex(value) && value > 0;
const unitNormal = (normal: unknown): normal is number[] => numberList(normal, 3) && Math.abs(Math.hypot(...normal) - 1) <= 1e-8;
const nearArea = (a: number, b: number) => Math.abs(a - b) <=
	Math.min(Math.max(1e-7, 1e-8 * Math.max(a, b)), 1e-6 * Math.min(a, b));
const summed = (rows: number[]) => rows.reduce((sum, area) => sum + area, 0);
const normalMatches = (a: number[], b: number[]) => a.reduce((dot, n, i) => dot + n * b[i], 0) >= 1 - 1e-9;
const pathMatches = (a: string[], b?: string[]) => !!b && a.length === b.length && a.every((item, i) => item === b[i]);

function wellFormedPlane(face: CadFace) {
	return !!face && cadIndex(face.bodyIndex) && cadIndex(face.faceIndex) && cadString(face.cadName, 512) &&
		face.surfaceType === "Plane" && cadNumber(face.areaMm2) && face.areaMm2 > 0 && unitNormal(face.normal) &&
		numberList(face.centroidMm, 3) && numberList(face.boundsMm, 6) &&
		face.boundsMm.slice(0, 3).every((value, i) => value <= face.boundsMm[i + 3]) &&
		cadNumber(face.chordMm) && face.chordMm >= 0 && Array.isArray(face.trianglesMm) && face.trianglesMm.length >= 9 &&
		face.trianglesMm.length % 9 === 0 && face.trianglesMm.every(cadNumber);
}

export function validateBoundFaces(value: BoundFaceInventory, sourceSha256: string, bodyIndices: number[]) {
	const bad = () => { throw new Error("Malformed or ambiguous native face identity response."); };
	if (!cadDigest(sourceSha256) || value?.sourceSha256 !== sourceSha256 || !Array.isArray(value.faces) || value.faces.length > 10_000) return bad();
	const native = new Set<string>(), imported = new Set<string>();
	for (const row of value.faces) {
		if (!row || !nativeIndex(row.nativeFaceIndex) || !Array.isArray(row.instancePath) || !row.instancePath.length ||
			!row.instancePath.every(value => cadString(value, 512)) || !wellFormedPlane(row.face) || !bodyIndices.includes(row.face.bodyIndex)) return bad();
		const a = index(row.face.bodyIndex, row.nativeFaceIndex);
		const b = index(row.face.bodyIndex, row.face.faceIndex);
		if (native.has(a) || imported.has(b)) return bad();
		native.add(a);
		imported.add(b);
	}
	return value;
}

/** Only mappings that cover the entire named area in both directions can become candidate face groups. */
export function rebindFaceGroup(group: FaceGroupEvidence, original: BoundFaceInventory, revised: BoundFaceInventory,
	bodies: readonly AssemblyRepairMapping[], coverage: readonly FaceCoverageLink[]): CadFace[] {
	const reject = (reason: string): never => { throw new Error(`Face group '${group.name}' needs review. ${reason}`); };
	if (group.fileSha256 !== original.sourceSha256 || !Array.isArray(group.faces) || !group.faces.length ||
		!cadNumber(group.areaMm2) || group.areaMm2 <= 0 || !group.faces.every(wellFormedPlane) ||
		new Set(group.faces.map(face => index(face.bodyIndex, face.faceIndex))).size !== group.faces.length ||
		!nearArea(summed(group.faces.map(face => face.areaMm2)), group.areaMm2)) {
		return reject("The saved planar selections do not match the current source.");
	}
	const sourceFaces = new Map(original.faces.map(row => [index(row.face.bodyIndex, row.face.faceIndex), row]));
	const candidateFaces = new Map(revised.faces.map(row => [index(row.face.bodyIndex, row.nativeFaceIndex), row]));
	const selected = new Map<string, { face: CadFace; area: number }>();
	for (const face of group.faces) {
		const source = sourceFaces.get(index(face.bodyIndex, face.faceIndex));
		const occurrence = bodies.find(row => row.sourceIndex === face.bodyIndex);
		if (!source || !occurrence || !pathMatches(source.instancePath, occurrence.sourcePath) ||
			source.face.cadName !== face.cadName || occurrence.sourceName !== face.cadName ||
			!nearArea(source.face.areaMm2, face.areaMm2) || !normalMatches(source.face.normal!, face.normal!) ||
			source.face.centroidMm.some((value, i) => Math.abs(value - face.centroidMm[i]) > 2e-6) ||
			source.face.boundsMm.some((value, i) => Math.abs(value - face.boundsMm[i]) > 2e-6)) {
			return reject("A picked face has no verified correspondence in the original CAD occurrence.");
		}
		const links = coverage.filter(row => row.bodyIndex === face.bodyIndex && row.sourceFaceIndex === source.nativeFaceIndex);
		const [link] = links;
		const count = link?.candidateFaceIndices.length ?? 0;
		if (links.length !== 1 || !link.orientationPreserved || !nearArea(link.sourceAreaMm2, face.areaMm2) ||
			!count || !link.candidateFaceIndices.every(nativeIndex) || new Set(link.candidateFaceIndices).size !== count ||
			!numberList(link.candidateAreasMm2, count) || !numberList(link.overlapAreasMm2, count) ||
			!nearArea(face.areaMm2, summed(link.overlapAreasMm2))) {
			return reject("The native repair did not verify complete forward coverage of a picked face.");
		}
		link.candidateFaceIndices.forEach((nativeFace, i) => {
			const key = index(occurrence.candidateIndex, nativeFace);
			const candidate = candidateFaces.get(key);
			const overlap = link.overlapAreasMm2[i];
			if (!candidate || !pathMatches(candidate.instancePath, occurrence.candidatePath) ||
				candidate.face.cadName !== occurrence.candidateName || !normalMatches(face.normal!, candidate.face.normal!) ||
				overlap <= 0 || !nearArea(candidate.face.areaMm2, link.candidateAreasMm2[i]) ||
				(overlap > candidate.face.areaMm2 && !nearArea(overlap, candidate.face.areaMm2))) {
				return reject("A candidate face failed occurrence, area or normal verification.");
			}
			const row = selected.get(key);
			selected.set(key, { face: candidate.face, area: (row?.area ?? 0) + overlap });
		});
	}
	if ([...selected.values()].some(row => !nearArea(row.face.areaMm2, row.area))) {
		return reject("A candidate face also covers area outside the named group, or the mapped faces overlap.");
	}
	const faces = [...selected.values()].map(row => row.face);
	if (!nearArea(summed(faces.map(face => face.areaMm2)), group.areaMm2)) return reject("The rebound group does not preserve its total area.");
	return faces;
}
