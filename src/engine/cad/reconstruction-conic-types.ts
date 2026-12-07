import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { cadNumber } from "./cad-validity.ts";

const strict = { additionalProperties: false };
const bodyIndex = Type.Integer({ minimum: 0 });
const entityIndex = Type.Integer({ minimum: 1 });
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const occurrencePath = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 64 });
const perimeter = Type.Array(entityIndex, { minItems: 1, maxItems: 128 });
const faceIndices = Type.Tuple([entityIndex, entityIndex]);
const guide = Type.Object({ edgeIndex: entityIndex, faceIndices, guideSha256: digest }, strict);

export const PairedConicTrims = Type.Object({
	sourceSha256: digest,
	bodyIndices: Type.Tuple([bodyIndex, bodyIndex]),
	instancePaths: Type.Tuple([occurrencePath, occurrencePath]),
	facePairs: Type.Array(Type.Object({
		faceIndices,
		edgeIndices: Type.Tuple([perimeter, perimeter]),
	}, strict), { minItems: 1, maxItems: 16 }),
	boundaryPairs: Type.Array(Type.Tuple([guide, guide]), { minItems: 1, maxItems: 64 }),
}, strict);

export type PairedConicTrims = Static<typeof PairedConicTrims>;

export interface PairedConicGuideReadback {
	edgeIndex: number;
	passed: boolean;
	originalToleranceMm: number;
	observedDeviationMm: number;
	receiverToleranceMm: number;
}

export interface PairedConicTrimVerification {
	sourceSha256: string;
	bodyIndices: PairedConicTrims["bodyIndices"];
	boundaryPairs: PairedConicTrims["boundaryPairs"];
	contacts: Array<{ faceIndices: [number, number]; contactAreaMm2: number; afterAreaMm2: number;
		areaConverged: true; afterAreaConverged: true }>;
}

export function validPairedConicScope(scope: PairedConicTrims, selected: number[]) {
	if (selected.length !== 2 || scope.bodyIndices[0] === scope.bodyIndices[1] ||
		!scope.bodyIndices.every(i => selected.includes(i))) return false;
	return scope.bodyIndices.every((_, side) => {
		const perimeterByFace = new Map(scope.facePairs.map(row => [row.faceIndices[side]!, row.edgeIndices[side]!]));
		if (perimeterByFace.size !== scope.facePairs.length ||
			[...perimeterByFace.values()].some(edges => new Set(edges).size !== edges.length)) return false;
		const guides = scope.boundaryPairs.map(row => row[side]!);
		return new Set(guides.map(row => row.edgeIndex)).size === guides.length &&
			guides.every(row => row.faceIndices[0] !== row.faceIndices[1] &&
				row.faceIndices.every(face => perimeterByFace.get(face)?.includes(row.edgeIndex)));
	});
}

export function verifiedPairedConicScope(result: PairedConicTrimVerification | undefined, scope: PairedConicTrims | undefined,
	sourceSha256: string, areaRoundoffMm2: number) {
	if (!scope) return result === undefined;
	return !!result && sourceSha256 === scope.sourceSha256 && result.sourceSha256 === sourceSha256 &&
		isDeepStrictEqual(result.bodyIndices, scope.bodyIndices) &&
		isDeepStrictEqual(result.boundaryPairs, scope.boundaryPairs) &&
		Array.isArray(result.contacts) && result.contacts.length === scope.facePairs.length &&
		result.contacts.every((row, i) => !!row && isDeepStrictEqual(row.faceIndices, scope.facePairs[i]!.faceIndices) &&
			row.areaConverged === true && row.afterAreaConverged === true &&
			cadNumber(row.contactAreaMm2) && row.contactAreaMm2 > 0 &&
			cadNumber(row.afterAreaMm2) && row.afterAreaMm2 > 0 &&
			Math.abs(row.contactAreaMm2 - row.afterAreaMm2) <= areaRoundoffMm2);
}
