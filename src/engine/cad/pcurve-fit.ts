import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { isDeepStrictEqual } from "node:util";
import type { ExteriorGuideTrims } from "./reconstruction-exterior-types.ts";

const closed = { additionalProperties: false };
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const uuid = Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" });
const subshape = Type.Integer({ minimum: 1 });
const bodyIndex = Type.Integer({ minimum: 0 });
const positive = Type.Number({ exclusiveMinimum: 0 });
const distance = Type.Number({ minimum: 0 });
const xyz = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const parameters = Type.Tuple([Type.Number(), Type.Number()]);
const sides = Type.Array(subshape, { minItems: 1, maxItems: 2, uniqueItems: true });
const point = { maxDeviationMm: distance, parameter: Type.Number(), pointMm: xyz };
const Best = Type.Object({
	...point, method: Type.String({ minLength: 1, maxLength: 80 }), uv: parameters, liftedPointMm: xyz,
}, closed);
export const PCURVE_FIT_PROFILE = 1;
export const PcurveFitTarget = Type.Union([
	Type.Object({ mode: Type.Enum(["default", "auto"]) }, closed),
	Type.Object({ mode: Type.Literal("explicit"), targetMm: positive }, closed),
]);
export const PcurveFitSelection = Type.Object({
	sourceSha256: digest, bodyIndex, edgeIndex: subshape, faceIndices: sides,
	probeEvidenceId: uuid, cadValidityEvidenceId: uuid, boundaryEvidenceId: uuid,
	target: Type.Optional(PcurveFitTarget),
}, closed);
export const PcurveFitQuery = Type.Object({
	edgeIndex: subshape, faceIndices: sides,
	instancePath: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 64 }),
	target: PcurveFitTarget,
}, closed);
export const PcurveFitPlan = Type.Object({
	profileVersion: Type.Literal(PCURVE_FIT_PROFILE), edgeIndex: subshape, sourceStepEdgeEntity: subshape,
	targets: Type.Array(Type.Object({ faceIndex: subshape, targetMm: positive }, closed), { minItems: 1, maxItems: 2 }),
}, closed);
export const PcurveFitReport = Type.Object({
	profileVersion: Type.Literal(PCURVE_FIT_PROFILE), confusionMm: positive, defaultDivisor: Type.Literal(32),
	bodyIndex, edgeIndex: subshape, sourceStepEdgeEntity: Type.Optional(subshape),
	phase: Type.Enum(["binding", "fit", "native_validity", "step_readback"]),
	problem: Type.Optional(Type.String({ maxLength: 600 })),
	sides: Type.Array(Type.Object({
		faceIndex: subshape, fit: Type.Enum(["not_run", "failed", "fitted"]),
		toleranceMm: Type.Optional(positive), defaultTargetMm: Type.Optional(positive), targetMm: Type.Optional(positive),
		original: Type.Optional(Type.Object(point, closed)), parameterRange: Type.Optional(parameters),
		attempts: Type.Optional(Type.Array(Type.Object({
			method: Type.String({ minLength: 1, maxLength: 80 }),
			outcome: Type.Enum(["no_curve", "extremum_unavailable", "chart_rejected", "measured", "numeric_error"]),
			maxDeviationMm: Type.Optional(distance), reason: Type.Optional(Type.String({ maxLength: 240 })),
		}, closed), { maxItems: 8 })),
		best: Type.Optional(Best), rejectedBest: Type.Optional(Best),
		reason: Type.Optional(Type.Enum(["above_target", "above_native_limit", "no_measurable_candidate", "trim_verification"])),
		problem: Type.Optional(Type.String({ maxLength: 600 })), fittedMm: Type.Optional(distance),
		readback: Type.Optional(Type.Object({
			residualMm: Type.Union([distance, Type.Null()]), receiverToleranceMm: positive, passed: Type.Boolean(),
			witness: Type.Optional(Type.Object({ parameter: Type.Number(), pointMm: xyz, receiverFaceIndex: subshape, receiverEdgeIndex: subshape }, closed)),
		}, closed)),
	}, closed), { minItems: 1, maxItems: 2 }),
	native: Type.Optional(Type.Object({ standard: Type.Boolean(), exact: Type.Boolean(),
		failedFaceIndices: Type.Array(subshape, { maxItems: 512 }) }, closed)),
	readback: Type.Optional(Type.Object({ standard: Type.Boolean(), exact: Type.Boolean(), transportPassed: Type.Boolean(),
		failedFaceIndices: Type.Array(subshape, { maxItems: 512 }), transportIssues: Type.Array(Type.String({ maxLength: 300 }), { maxItems: 16 }),
		toleranceIncreaseCount: bodyIndex, outsideTrimDriftCount: bodyIndex,
		outsideTrimDrift: Type.Array(Type.Object({ faceIndex: subshape, edgeIndex: Type.Optional(subshape),
			reason: Type.Optional(Type.String()), normalizedTrimDriftMm: Type.Optional(distance) }, closed), { maxItems: 16 }),
	}, closed)),
}, closed);

export type PcurveFitSelection = Static<typeof PcurveFitSelection>;
export type PcurveFitQuery = Static<typeof PcurveFitQuery>;
export type PcurveFitPlan = Static<typeof PcurveFitPlan>;
export type PcurveFitReport = Static<typeof PcurveFitReport>;
export const sortedSides = (faces: number[]) => faces.every((face, i) => !i || face > faces[i - 1]!);

export function fitPlanMatches(value: unknown, scope: ExteriorGuideTrims | undefined, bodies: number[]): value is PcurveFitPlan {
	if (!Value.Check(PcurveFitPlan, value) || !scope || bodies.length !== 1 || value.targets.length !== scope.rows.length) return false;
	const faces = value.targets.map(target => target.faceIndex);
	return (scope.schemaVersion === 2) === (faces.length === 2) && sortedSides(faces) && scope.rows.every(row =>
		row.bodyIndex === bodies[0] && row.edgeIndex === value.edgeIndex && row.sourceStepEdgeEntity === value.sourceStepEdgeEntity &&
		faces.includes(row.targetFaceIndex)) && new Set(scope.rows.map(row => row.targetFaceIndex)).size === faces.length;
}

export function fitReportMatches(report: unknown, body: number, query: PcurveFitQuery): report is PcurveFitReport {
	if (!Value.Check(PcurveFitReport, report) || report.bodyIndex !== body || report.edgeIndex !== query.edgeIndex ||
		!isDeepStrictEqual(report.sides.map(side => side.faceIndex), query.faceIndices) ||
		(report.phase !== "binding" && !report.sourceStepEdgeEntity) ||
		(!!report.native !== ["native_validity", "step_readback"].includes(report.phase)) ||
		(report.readback && (report.phase !== "step_readback" || report.readback.outsideTrimDriftCount < report.readback.outsideTrimDrift.length ||
			(report.readback.transportPassed && (!report.readback.exact || !report.readback.standard || report.readback.failedFaceIndices.length ||
				report.readback.transportIssues.length || report.readback.toleranceIncreaseCount || report.readback.outsideTrimDriftCount))))) return false;
	return report.sides.every(side => {
		const { toleranceMm, targetMm, defaultTargetMm, parameterRange, best, rejectedBest, readback, fittedMm } = side;
		if (toleranceMm !== undefined) {
			if (defaultTargetMm !== Math.min(toleranceMm, report.confusionMm) / report.defaultDivisor ||
				targetMm === undefined || targetMm >= toleranceMm ||
				(query.target.mode === "explicit" && targetMm !== query.target.targetMm) ||
				(query.target.mode === "default" && targetMm !== defaultTargetMm) ||
				(query.target.mode === "auto" && targetMm < defaultTargetMm)) return false;
		}
		if ((side.fit !== "not_run" || report.native) && (!toleranceMm || !targetMm || !parameterRange)) return false;
		if (parameterRange && !(parameterRange[0] < parameterRange[1])) return false;
		if ([best, rejectedBest].some(witness => witness && (!parameterRange || witness.parameter < parameterRange[0] ||
			witness.parameter > parameterRange[1] || Math.abs(witness.maxDeviationMm -
				Math.hypot(...witness.pointMm.map((axis, i) => axis - witness.liftedPointMm[i]!))) >
				Math.max(1e-12, witness.maxDeviationMm * 1e-6)))) return false;
		if (side.fit === "fitted" ? !best || fittedMm === undefined || !(fittedMm < targetMm!) || !(best.maxDeviationMm < targetMm!)
			: fittedMm !== undefined || report.native || readback) return false;
		return !readback || (!!report.readback && ((readback.residualMm === null) === !readback.witness) && (!readback.passed ||
			(readback.residualMm !== null && readback.residualMm <= Math.min(readback.receiverToleranceMm, toleranceMm!) &&
			 readback.receiverToleranceMm <= toleranceMm! + 1e-12)));
	});
}

export function fitPlanFromReport(report: PcurveFitReport): PcurveFitPlan | undefined {
	if (!report.sourceStepEdgeEntity || report.phase !== "step_readback" || !report.native?.standard ||
		!report.native.exact || report.native.failedFaceIndices.length || !report.readback?.standard || !report.readback.exact ||
		!report.readback.transportPassed || !report.sides.every(side => side.fit === "fitted" && side.readback?.passed && side.targetMm)) return;
	return { profileVersion: report.profileVersion, edgeIndex: report.edgeIndex, sourceStepEdgeEntity: report.sourceStepEdgeEntity,
		targets: report.sides.map(side => ({ faceIndex: side.faceIndex, targetMm: side.targetMm! })) };
}
