import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { cadNumber } from "./cad-validity.ts";

const strict = { additionalProperties: false };
const oneBased = Type.Integer({ minimum: 1 });
const worldPoint = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const guideRow = Type.Object({
	bodyIndex: Type.Integer({ minimum: 0 }),
	sourceName: Type.String({ minLength: 1, maxLength: 512 }),
	instancePath: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 64 }),
	edgeIndex: oneBased,
	sourceStepEdgeEntity: oneBased,
	incidentFaceIndices: Type.Tuple([oneBased, oneBased]),
	targetFaceIndex: oneBased,
	endpointAnchorsMm: Type.Tuple([worldPoint, worldPoint]),
	sourceCurveSha256: digest,
	sourceTrimsSha256: Type.Tuple([digest, digest]),
	sourceSupportsSha256: Type.Tuple([digest, digest]),
}, strict);

export const ExteriorGuideTrims = Type.Object({
	schemaVersion: Type.Enum([1, 2]),
	sourceSha256: digest,
	rows: Type.Array(guideRow, { minItems: 1 }),
}, strict);
export type ExteriorGuideTrims = Static<typeof ExteriorGuideTrims>;
export type ExteriorGuideTrimRow = ExteriorGuideTrims["rows"][number];

export interface ExteriorGuideTrimVerification {
	schemaVersion: 1 | 2;
	sourceSha256: string;
	rows: Array<{
		binding: ExteriorGuideTrimRow;
		sourceToleranceMm: number;
		sourceResidualMm: number;
		nativeResidualMm: number;
		readbackResidualMm: number;
		preserved3dGuide: true;
		preservedSupports: true;
		preservedVertices: true;
		preservedTopology: true;
		preservedOtherTrims: true;
		preservedMaterial: true;
	}>;
}

export function validExteriorGuideTrims(scope: ExteriorGuideTrims, selected: number[]) {
	if (scope.schemaVersion === 2) {
		const [left, right] = scope.rows;
		if (scope.rows.length !== 2 || !left || !right || left.bodyIndex !== right.bodyIndex ||
			left.edgeIndex !== right.edgeIndex || left.sourceStepEdgeEntity !== right.sourceStepEdgeEntity ||
			left.targetFaceIndex === right.targetFaceIndex) return false;
	}
	const edgeIds = new Set<string>();
	const rawIds = new Set<string>();
	const instances = new Map<number, [string, string[]]>();
	for (const row of scope.rows) {
		const first = row.incidentFaceIndices[0], second = row.incidentFaceIndices[1];
		const side = scope.schemaVersion === 2 ? row.targetFaceIndex : 0;
		const key = `${row.bodyIndex}:${row.edgeIndex}:${side}`;
		const raw = `${row.sourceStepEdgeEntity}:${side}`;
		const occurrence: [string, string[]] = [row.sourceName, row.instancePath];
		if (!selected.includes(row.bodyIndex) || edgeIds.has(key) || rawIds.has(raw) ||
			first >= second || !row.incidentFaceIndices.includes(row.targetFaceIndex) ||
			row.endpointAnchorsMm.some(point => !point.every(cadNumber)) ||
			(instances.has(row.bodyIndex) && !isDeepStrictEqual(instances.get(row.bodyIndex), occurrence))) return false;
		edgeIds.add(key);
		rawIds.add(raw);
		instances.set(row.bodyIndex, occurrence);
	}
	return selected.every(index => instances.has(index));
}

export function verifiedExteriorGuideTrims(proof: ExteriorGuideTrimVerification | undefined, scope: ExteriorGuideTrims | undefined,
	sourceSha256: string) {
	if (!scope) return proof === undefined;
	return !!proof && proof.schemaVersion === scope.schemaVersion && proof.sourceSha256 === sourceSha256 && sourceSha256 === scope.sourceSha256 &&
		Array.isArray(proof.rows) && proof.rows.length === scope.rows.length && proof.rows.every((row, i) =>
			!!row && isDeepStrictEqual(row.binding, scope.rows[i]) &&
			cadNumber(row.sourceToleranceMm) && row.sourceToleranceMm > 0 &&
			cadNumber(row.sourceResidualMm) && row.sourceResidualMm > row.sourceToleranceMm &&
			[row.nativeResidualMm, row.readbackResidualMm].every(value => cadNumber(value) && value >= 0 && value <= row.sourceToleranceMm) &&
			row.preserved3dGuide === true && row.preservedSupports === true && row.preservedVertices === true &&
			row.preservedTopology === true && row.preservedOtherTrims === true && row.preservedMaterial === true);
}
