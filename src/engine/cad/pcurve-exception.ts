import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { ExteriorGuideTrims } from "./reconstruction-exterior-types.ts";

const closed = { additionalProperties: false };
const index = Type.Integer({ minimum: 0 });
const subshape = Type.Integer({ minimum: 1 });
const digest = Type.String({ pattern: "^[0-9a-f]{64}$" });
const uuid = Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" });
const messageId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9_-]+$" });
const faces = Type.Tuple([subshape, subshape]);
const point = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const distance = Type.Number({ minimum: 0 });

export const PcurveExceptionRequest = Type.Object({
	userMessageId: messageId,
	boundaryEvidenceId: uuid,
	faceIndices: faces,
}, closed);
export type PcurveExceptionRequest = Static<typeof PcurveExceptionRequest>;

export const PcurveExceptionGuard = Type.Object({
	sourceSha256: digest,
	bodyIndex: index,
	instancePath: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 64 }),
	edgeIndex: subshape,
	faceIndices: faces,
	authorizationSha256: digest,
	protectedBodyPairs: Type.Array(Type.Tuple([index, index]), { maxItems: 64 }),
}, closed);
export type PcurveExceptionGuard = Static<typeof PcurveExceptionGuard>;

export function validPcurveException(guard: unknown, source: string, bodyIndices: number[], edge?: number): guard is PcurveExceptionGuard {
	return Value.Check(PcurveExceptionGuard, guard) && guard.sourceSha256 === source && bodyIndices.length === 1 &&
		guard.bodyIndex === bodyIndices[0] && (edge === undefined || guard.edgeIndex === edge) && guard.faceIndices[0] < guard.faceIndices[1] &&
		guard.protectedBodyPairs.every(([a, b]) => a < b && (a === guard.bodyIndex || b === guard.bodyIndex)) &&
		new Set(guard.protectedBodyPairs.map(pair => pair.join("/"))).size === guard.protectedBodyPairs.length;
}

export function permitsPcurve(guard: PcurveExceptionGuard | undefined, body: number, edge: number, face: number): boolean {
	return guard?.bodyIndex === body && guard.edgeIndex === edge && guard.faceIndices.includes(face);
}

export function matchesPcurveRows(guard: PcurveExceptionGuard, scope: ExteriorGuideTrims | undefined): boolean {
	return !!scope && scope.schemaVersion === 2 && scope.sourceSha256 === guard.sourceSha256 && scope.rows.length === 2 &&
		scope.rows.every(row => permitsPcurve(guard, row.bodyIndex, row.edgeIndex, row.targetFaceIndex) &&
			row.instancePath.length === guard.instancePath.length && row.instancePath.every((part, i) => part === guard.instancePath[i])) &&
		guard.faceIndices.every(face => scope.rows.some(row => row.targetFaceIndex === face));
}

const Side = Type.Object({
	faceIndex: subshape,
	fit: Type.Enum(["not_run", "failed", "fitted"]),
	beforeMm: Type.Optional(distance),
	toleranceMm: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	witnessMm: Type.Optional(point),
	supportSample: Type.Optional(Type.Object({ distanceMm: distance, pointMm: point }, closed)),
	fitTargetMm: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	fittedMm: Type.Optional(distance),
	problem: Type.Optional(Type.String({ maxLength: 600 })),
	readback: Type.Optional(Type.Object({ residualMm: Type.Union([distance, Type.Null()]), receiverToleranceMm: Type.Number({ exclusiveMinimum: 0 }), passed: Type.Boolean() }, closed)),
}, closed);

export const PcurveTrial = Type.Object({
	authorizationSha256: digest,
	phase: Type.Enum(["binding", "fit", "native_validity", "step_readback", "review_ready"]),
	fitStarted: Type.Boolean(),
	problem: Type.Optional(Type.String({ maxLength: 600 })),
	sourceStepEdgeEntity: Type.Optional(subshape),
	sides: Type.Tuple([Side, Side]),
	native: Type.Optional(Type.Object({ standard: Type.Boolean(), exact: Type.Boolean(), failedFaceIndices: Type.Array(subshape, { maxItems: 512 }) }, closed)),
	readback: Type.Optional(Type.Object({ standard: Type.Boolean(), exact: Type.Boolean(), transportPassed: Type.Boolean() }, closed)),
}, closed);
export type PcurveTrial = Static<typeof PcurveTrial>;

export function validPcurveTrial(value: unknown, guard: PcurveExceptionGuard): value is PcurveTrial {
	return Value.Check(PcurveTrial, value) && value.authorizationSha256 === guard.authorizationSha256 &&
		value.sides.every((side, i) => side.faceIndex === guard.faceIndices[i] &&
			(side.fit === "not_run" ? side.fitTargetMm === undefined && side.fittedMm === undefined && !side.readback
				: !!side.fitTargetMm && !!side.toleranceMm && side.fitTargetMm <= side.toleranceMm && (side.fit === "fitted"
					? side.fittedMm !== undefined && side.fittedMm < side.fitTargetMm : side.fittedMm === undefined && !side.readback)) &&
			(!side.readback?.passed || (side.readback.residualMm !== null && side.readback.residualMm <= Math.min(side.readback.receiverToleranceMm, side.toleranceMm!)))) &&
		value.fitStarted === value.sides.some(side => side.fit !== "not_run") &&
		(!value.fitStarted || !!value.sourceStepEdgeEntity) &&
		(!value.native || value.sides.every(side => side.fit === "fitted")) &&
		(!value.readback || !!value.native) &&
		(value.phase !== "review_ready" || (!!value.native?.standard && value.native.exact && value.native.failedFaceIndices.length === 0));
}
