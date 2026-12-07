import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { geometryEvidenceIdPattern, sha256Pattern, type SurfacePatchTarget } from "../../spec/cad-patch.ts";

const closed = { additionalProperties: false } as const;
const index = Type.Integer({ minimum: 0 });
const mm = Type.Number();
const positive = Type.Number({ exclusiveMinimum: 0 });
const path = Type.Array(Type.String({ minLength: 1, maxLength: 480 }), { minItems: 1, maxItems: 34 });
const xy = Type.Tuple([mm, mm]);
const bounds = Type.Object({ min: xy, max: xy }, closed);
const source = Type.Object({ sha256: Type.String({ pattern: sha256Pattern }), sizeBytes: Type.Integer({ minimum: 1 }),
	lengthUnit: Type.Literal("mm"), coordinateUnit: Type.Literal("mm") }, closed);
const plate = Type.Object({ bodyIndex: index, cadName: Type.String(), instancePath: path, bottomFaceIndex: Type.Integer({ minimum: 1 }), bottomZMm: mm }, closed);
const witness = Type.Object({ instancePath: path, tipFaceIndex: Type.Integer({ minimum: 1 }), coordinateMm: mm }, closed);

export const featureEnvelopeInput = Type.Object({ file: Type.String({ minLength: 1 }), marginMm: Type.Number({ minimum: 0 }) }, closed);
export const surfacePatchInput = Type.Object({ envelopeEvidenceId: Type.String({ pattern: geometryEvidenceIdPattern }) }, closed);
const featureEnvelope = Type.Object({ schemaVersion: Type.Literal(1), source, plate, pinBoundsMm: bounds, expandedBoundsMm: bounds,
	pinCount: Type.Integer({ minimum: 1 }), floorZMm: mm, tipZMm: mm, marginMm: Type.Number({ minimum: 0 }), widthMm: positive, depthMm: positive,
	areaMm2: positive, witness: Type.Object({ xMin: witness, xMax: witness, yMin: witness, yMax: witness }, closed) }, closed);
const surfacePatch = Type.Object({ schemaVersion: Type.Literal(1), source, plate, boundsMm: bounds,
	areaMm2: Type.Number({ minimum: 0 }), nominalAreaMm2: positive, eligible: Type.Boolean() }, closed);

export type FeatureEnvelopeJob = Static<typeof featureEnvelopeInput>;
export type SurfacePatchJob = Static<typeof surfacePatchInput>;
export type FeatureEnvelope = Static<typeof featureEnvelope>;
export type SurfacePatch = Static<typeof surfacePatch>;
type SavedEvidence = { file: string; evidenceId: string; evidenceFile: string };
export type FeatureEnvelopeEvidence = FeatureEnvelope & SavedEvidence;
export type SurfacePatchRecord = SurfacePatch & SavedEvidence & { envelopeEvidenceId: string };
export type SurfacePatchEvidence = SurfacePatchRecord & { where?: SurfacePatchTarget };

/** Resolved original body and rectangle for the mesher. Coordinates and area in SI. */
export interface SurfaceMeshPatch {
	name: string;
	bodyIndex: number;
	region: string;
	min: [number, number];
	max: [number, number];
	z: number;
	area: number;
	sourceSha256: string;
}

function rectangleArea(box: Static<typeof bounds>): number {
	const width = box.max[0] - box.min[0];
	const height = box.max[1] - box.min[1];
	if (!(width > 0 && height > 0 && Number.isFinite(width * height))) throw new Error("Invalid CAD rectangle bounds.");
	return width * height;
}

export function sameSurfaceArea(a: number, b: number): boolean {
	return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-6, b * 1e-7);
}

export function parseFeatureEnvelope(value: unknown): FeatureEnvelope {
	if (!Value.Check(featureEnvelope, value)) throw new Error("Malformed native feature-envelope evidence.");
	rectangleArea(value.pinBoundsMm);
	const sides = [value.witness.xMin, value.witness.yMin, value.witness.xMax, value.witness.yMax];
	const pin = [...value.pinBoundsMm.min, ...value.pinBoundsMm.max];
	const expanded = [...value.expandedBoundsMm.min, ...value.expandedBoundsMm.max];
	if (!(value.plate.bottomZMm < value.floorZMm && value.floorZMm < value.tipZMm) ||
		!sameSurfaceArea(value.areaMm2, rectangleArea(value.expandedBoundsMm)) ||
		value.widthMm !== expanded[2]! - expanded[0]! || value.depthMm !== expanded[3]! - expanded[1]! ||
		sides.some((row, i) => row.coordinateMm !== pin[i] || expanded[i] !== pin[i]! + (i < 2 ? -value.marginMm : value.marginMm))) {
		throw new Error("Native feature-envelope coordinates are inconsistent.");
	}
	return value;
}

export function parseSurfacePatch(value: unknown): SurfacePatch {
	if (!Value.Check(surfacePatch, value) || !sameSurfaceArea(value.nominalAreaMm2, rectangleArea(value.boundsMm)) ||
		(value.areaMm2 > value.nominalAreaMm2 && !sameSurfaceArea(value.areaMm2, value.nominalAreaMm2)) ||
		value.eligible !== (value.areaMm2 > 0 && sameSurfaceArea(value.areaMm2, value.nominalAreaMm2))) {
		throw new Error("Malformed native surface-patch evidence.");
	}
	return value;
}
