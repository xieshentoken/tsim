import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { cadIndex, cadNumber } from "./cad-validity.ts";

const strict = { additionalProperties: false };
const index = Type.Integer({ minimum: 0 });
const entityIndex = Type.Integer({ minimum: 1 });
const point = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const interval = Type.Tuple([Type.Number(), Type.Number()]);
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const occurrencePath = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 64 });
const guide = {
	edgeIndex: entityIndex,
	faceIndices: Type.Tuple([entityIndex, entityIndex]),
	guideSha256: digest,
};

export const PairedConicJunction = Type.Object({
	schemaVersion: Type.Literal(1),
	sourceSha256: digest,
	bodyIndices: Type.Tuple([index, index]),
	instancePaths: Type.Tuple([occurrencePath, occurrencePath]),
	retainedGuide: Type.Object({ ...guide, rootInterval: interval }, strict),
	movingCorner: Type.Object({
		faceIndex: entityIndex,
		vertexIndex: entityIndex,
		originalPointMm: point,
		approvedPointMm: point,
		masterEdgeIndex: entityIndex,
		incidentEdges: Type.Array(Type.Object({ ...guide, cornerInterval: interval }, strict), { minItems: 3, maxItems: 3 }),
	}, strict),
}, strict);
export type PairedConicJunction = Static<typeof PairedConicJunction>;

export interface PairedConicJunctionVerification {
	schemaVersion: 1;
	sourceSha256: string;
	bodyIndices: PairedConicJunction["bodyIndices"];
	retainedGuide: PairedConicJunction["retainedGuide"];
	movingCorner: PairedConicJunction["movingCorner"];
	originalPointMm: [number, number, number];
	readbackPointMm: [number, number, number];
	movedVertexIndex: number;
	modifiedEdgeIndices: number[];
	unchangedOriginalVertexCount: number;
	preservedOriginalSupports: true;
	preservedOutsideCorner: true;
	preservedRetainedGuide: true;
}

const ordered = ([start, end]: readonly [number, number]) => cadNumber(start) && cadNumber(end) && start < end;
const distinctFaces = ({ faceIndices }: { faceIndices: [number, number] }) => faceIndices[0] !== faceIndices[1];

export function validPairedConicJunction(scope: PairedConicJunction, selected: number[]) {
	const [retained, moving] = scope.bodyIndices;
	const corner = scope.movingCorner;
	const incident = corner.incidentEdges;
	const master = incident.find(edge => edge.edgeIndex === corner.masterEdgeIndex);
	if (retained === moving || selected.length !== 1 || selected[0] !== moving || !master ||
		!distinctFaces(scope.retainedGuide) || !ordered(scope.retainedGuide.rootInterval) ||
		!corner.originalPointMm.every(cadNumber) || !corner.approvedPointMm.every(cadNumber) ||
		isDeepStrictEqual(corner.originalPointMm, corner.approvedPointMm) ||
		new Set(incident.map(edge => edge.edgeIndex)).size !== incident.length ||
		!incident.every(edge => distinctFaces(edge) && ordered(edge.cornerInterval))) return false;
	const [first, second] = master.faceIndices;
	return !master.faceIndices.includes(corner.faceIndex) &&
		[first, second].every(face => incident.some(edge => edge !== master &&
			edge.faceIndices.includes(face) && edge.faceIndices.includes(corner.faceIndex)));
}

const samePoint = (point: unknown, expected: [number, number, number], roundoffMm: number) =>
	Array.isArray(point) && point.length === 3 && point.every((coordinate, i) => cadNumber(coordinate) &&
		Math.abs(coordinate - expected[i]!) <= roundoffMm);

export function verifiedPairedConicJunction(result: PairedConicJunctionVerification | undefined,
	scope: PairedConicJunction | undefined, sourceSha256: string, roundoffMm: number) {
	if (!scope) return result === undefined;
	const edges = scope.movingCorner.incidentEdges.map(edge => edge.edgeIndex).sort((a, b) => a - b);
	return !!result && result.schemaVersion === 1 && result.sourceSha256 === sourceSha256 && scope.sourceSha256 === sourceSha256 &&
		isDeepStrictEqual(result.bodyIndices, scope.bodyIndices) && isDeepStrictEqual(result.retainedGuide, scope.retainedGuide) &&
		isDeepStrictEqual(result.movingCorner, scope.movingCorner) && isDeepStrictEqual(result.modifiedEdgeIndices, edges) &&
		result.movedVertexIndex === scope.movingCorner.vertexIndex &&
		samePoint(result.originalPointMm, scope.movingCorner.originalPointMm, roundoffMm) &&
		samePoint(result.readbackPointMm, scope.movingCorner.approvedPointMm, roundoffMm) &&
		cadIndex(result.unchangedOriginalVertexCount) && result.unchangedOriginalVertexCount > 0 &&
		result.preservedOriginalSupports === true && result.preservedOutsideCorner === true && result.preservedRetainedGuide === true;
}
