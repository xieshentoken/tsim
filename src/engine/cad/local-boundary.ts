import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { cleanSource, validSource } from "./diagnostics.ts";
import { LocalOverlapBounds, validOverlapBounds } from "./local-overlap.ts";

const closed = { additionalProperties: false };
const edgeIndex = Type.Integer({ minimum: 1 });
const point = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
export const LocalBoundarySelection = Type.Object({
	sourceSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
	bodyIndex: Type.Integer({ minimum: 0 }),
	edgeIndices: Type.Array(edgeIndex, { minItems: 1, maxItems: 8, uniqueItems: true }),
	assessCommon: Type.Optional(Type.Boolean()),
}, closed);
const face = Type.Object({
	faceIndex: edgeIndex, surfaceKind: Type.String(), exact: Type.Boolean(), seam: Type.Boolean(),
	complete: Type.Boolean(), statuses: Type.Array(Type.String()),
	wires: Type.Array(Type.Object({ edgeIndices: Type.Array(edgeIndex),
		adjacentWireIntersection: Type.Enum(["detected", "not_detected_in_checked_edges", "unavailable"]) }, closed)),
	supportSamples: Type.Optional(Type.Object({ samples: edgeIndex, maxDistanceMm: Type.Number({ minimum: 0 }), pointMm: point }, closed)),
	curveOnSurface: Type.Optional(Type.Object({ method: Type.Literal("occt-curve-on-surface"),
		maxDeviationMm: Type.Number({ minimum: 0 }), parameter: Type.Number(), pointMm: point,
		supportDistanceAtWitnessMm: Type.Optional(Type.Number({ minimum: 0 })) }, closed)),
}, closed);
const commonSupport = Type.Union([
	Type.Object({ status: Type.Literal("unavailable"), reason: Type.String() }, closed),
	Type.Object({ status: Type.Literal("measured"), totalCurves: Type.Integer({ minimum: 0, maximum: 32 }),
		samples: Type.Literal(17), nearOriginal: Type.Array(Type.Object({ branchIndex: edgeIndex, maxDistanceMm: Type.Number({ minimum: 0 }) }, closed)) }, closed),
]);
const Result = Type.Object({
	schemaVersion: Type.Literal(1), source: Type.Unknown(), bodyIndex: Type.Integer({ minimum: 0 }), cadName: Type.String(),
	instancePath: Type.Array(Type.String(), { minItems: 1 }), identity: Type.Enum(["geometry", "label-only"]),
	standard: Type.Boolean(), exact: Type.Boolean(),
	edges: Type.Array(Type.Object({ edgeIndex, toleranceMm: Type.Number({ exclusiveMinimum: 0 }), boundsMm: LocalOverlapBounds,
		endpointsMm: Type.Array(point, { maxItems: 2 }), incidentFaces: Type.Array(face), pairedTrimTrialSupported: Type.Boolean(),
		commonSupport: Type.Optional(commonSupport) }, closed)),
}, closed);
export type LocalBoundaryJob = Static<typeof LocalBoundarySelection> & { file: string };
export type LocalBoundaryResult = Omit<Static<typeof Result>, "source"> & { source: ReturnType<typeof cleanSource> };
export type LocalBoundaryEvidence = LocalBoundaryResult & { file: string; evidenceId: string; evidenceFile: string };

export function validateLocalBoundaryJob({ file, ...selection }: LocalBoundaryJob) {
	if (typeof file !== "string" || !/\.(step|stp)$/i.test(file) || !Value.Check(LocalBoundarySelection, selection)) {
		throw new Error("Select one frozen STEP occurrence and up to eight distinct native edges.");
	}
}

export function parseLocalBoundaryResult(value: unknown, job: LocalBoundaryJob): LocalBoundaryResult {
	if (!Value.Check(Result, value) || !validSource(value.source) || value.source.sha256 !== job.sourceSha256 ||
		value.bodyIndex !== job.bodyIndex || !isDeepStrictEqual(value.edges.map(edge => edge.edgeIndex), job.edgeIndices) ||
		value.edges.some(edge => !validOverlapBounds(edge.boundsMm, true) || !commonMatches(edge, job) ||
			edge.pairedTrimTrialSupported !== (value.standard && edge.incidentFaces.length === 2 &&
				edge.incidentFaces.every(face => !face.seam && face.complete && face.curveOnSurface !== undefined &&
					face.curveOnSurface.maxDeviationMm > edge.toleranceMm)))) {
		throw new Error("The native boundary measurement differs from the selected occurrence or edges.");
	}
	return { ...value, source: cleanSource(value.source) };
}

function commonMatches(edge: LocalBoundaryResult["edges"][number], job: LocalBoundaryJob): boolean {
	const result = edge.commonSupport;
	return !!result === !!job.assessCommon && (result?.status !== "measured" ||
		(result.nearOriginal.every(row => row.branchIndex <= result.totalCurves && row.maxDistanceMm <= edge.toleranceMm) &&
		 new Set(result.nearOriginal.map(row => row.branchIndex)).size === result.nearOriginal.length));
}
