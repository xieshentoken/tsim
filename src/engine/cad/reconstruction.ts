/** Contracts for an approved CAD reconstruction and its independent readback. */
import { isDeepStrictEqual } from "node:util";
import { ExteriorGuideTrims, validExteriorGuideTrims, verifiedExteriorGuideTrims,
	type ExteriorGuideTrimVerification } from "./reconstruction-exterior-types.ts";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { cadDigest, cadEvidenceId, cadIndex, cadNumber, cadString, parseCadValidity, validateCadValidityJob } from "./cad-validity.ts";
import { cleanSource, parseGeometryProbe, validSource, type GeometrySource } from "./diagnostics.ts";
import type { AssemblyRepairMapping } from "./overlap-repair.ts";
import { PairedConicTrims, validPairedConicScope, verifiedPairedConicScope, type PairedConicTrimVerification } from "./reconstruction-conic-types.ts";
import { PairedConicJunction, validPairedConicJunction, verifiedPairedConicJunction,
	type PairedConicJunctionVerification } from "./reconstruction-conic-junction-types.ts";
import { NaturalInterface, overlapContains, referenceApproachMatches, validNatural, verifiedNatural, type NaturalInterfaceReport } from "./reconstruction-natural-types.ts";
import { matchesPcurveRows, validPcurveException, type PcurveExceptionGuard } from "./pcurve-exception.ts";
import { fitPlanMatches, type PcurveFitPlan } from "./pcurve-fit.ts";

const index = Type.Integer({ minimum: 0 });
const point = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const pair = Type.Tuple([index, index]);
const axis = Type.Enum(["x", "y", "z"]);
const positive = Type.Number({ exclusiveMinimum: 0 });
const strict = { additionalProperties: false };
const rays = Type.Array(Type.Object({ pointMm: point, halfLengthMm: positive }, strict), { minItems: 1, maxItems: 128 });
const referenceRay = Type.Object({
	pointMm: point, halfLengthMm: positive,
	sourceCrossingsMm: Type.Object({ other: Type.Number(), authority: Type.Number(), conflict: Type.Number() }, strict),
}, strict);
const referencedRays = Type.Array(referenceRay, { minItems: 1, maxItems: 128 });
const signedJunction = Type.Object({ approach: referenceRay, zero: referenceRay, departure: referenceRay,
	nearZero: Type.Optional(referenceRay) }, strict);
const faceIndex = Type.Integer({ minimum: 1 });
const bounds = Type.Object({ min: point, max: point }, strict);
const state = Type.Enum(["inside", "outside"]);
const states = Type.Tuple([state, state]);
const Protection = Type.Object({
	contacts: Type.Optional(Type.Array(Type.Object({
		bodyIndices: pair, axis: Type.Optional(axis), positionMm: Type.Optional(Type.Number()),
		expectedFaceCount: Type.Optional(Type.Integer({ minimum: 1 })), expectedAreaMm2: Type.Optional(positive),
	}, strict), { maxItems: 64 })),
	gaps: Type.Optional(Type.Array(Type.Object({
		bodyIndices: pair, axis, rays, minSeparationMm: positive, maxSeparationMm: positive,
	}, strict), { maxItems: 32 })),
	referenceGaps: Type.Optional(Type.Array(Type.Object({
		bodyIndices: pair, axis, rays: referencedRays, minSeparationMm: positive, maxSeparationMm: positive,
		authorityBodyIndex: index, authoritativeFaceIndex: faceIndex, conflictingFaceIndex: faceIndex,
		junction: Type.Optional(signedJunction),
	}, strict), { maxItems: 32 })),
	occupancy: Type.Optional(Type.Array(Type.Object({
		bodyIndices: pair, pointMm: point, states, candidateStates: Type.Optional(states),
	}, strict), { maxItems: 512 })),
	overlapWindows: Type.Optional(Type.Array(Type.Object({
		bodyIndices: pair, rayBodyIndices: Type.Optional(pair), boundsMm: bounds, axis, rays, minPenetrationMm: positive, maxPenetrationMm: positive,
	}, strict), { maxItems: 8 })),
	naturalInterfaces: Type.Optional(Type.Array(NaturalInterface, { minItems: 1, maxItems: 8 })),
	pairedConicTrims: Type.Optional(PairedConicTrims),
	pairedConicJunction: Type.Optional(PairedConicJunction),
	exteriorGuideTrims: Type.Optional(ExteriorGuideTrims),
}, strict);
const Manifest = Type.Object({
	schemaVersion: Type.Literal(1),
	sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	bodyIndices: Type.Array(index, { minItems: 1 }),
	protection: Protection,
}, strict);
export type ReconstructionProtection = Static<typeof Protection>;
const MAX_LEGACY_PROTECTION_BYTES = 512 * 1024;
export const MAX_PROTECTION_BYTES = 2 * 1024 * 1024;
// Repairs carry the approved source witnesses plus independent native and exchanged-body measurements.
export const RECONSTRUCTION_WORKER_BYTES = 8 * 1024 * 1024;
export const RECONSTRUCTION_METADATA_BYTES = 4 * 1024 * 1024;
export const RECONSTRUCTION_FAILURE_BYTES = RECONSTRUCTION_WORKER_BYTES + MAX_PROTECTION_BYTES + 64 * 1024;

export interface ReconstructionOperation {
	bodyIndices: number[];
	cadValidityEvidenceId: string;
	geometryProbeEvidenceId: string;
	protection?: ReconstructionProtection;
	pcurveException?: PcurveExceptionGuard;
	pcurveFit?: PcurveFitPlan;
}
export interface ReconstructionEvidenceHashes { validity: string; probe: string }
export interface ReconstructionJob extends ReconstructionOperation {
	file: string;
	sourceSha256: string;
	evidenceHashes: ReconstructionEvidenceHashes;
}
type PlanarContactPatch = {
	beforeAreaMm2: number; afterAreaMm2: number; commonAreaMm2: number; integrationErrorMm2: number;
	wireCount: number; coedgeCount: number; occupancyChecks: number; maxTrimDriftMm: number;
};
type Contact = {
	bodyIndices: [number, number]; beforeFaceCount: number; afterFaceCount: number; beforeAreaMm2: number; afterAreaMm2: number;
	planarVerification?: { method: "adaptive-and-signed-boundary"; approximateAreaDifferenceMm2: number; patches: PlanarContactPatch[] };
};
type Gap = { bodyIndices: [number, number]; sampleCount: number; beforeMinMm: number; beforeMaxMm: number; afterMinMm: number; afterMaxMm: number };
type ReferenceGapRequest = NonNullable<ReconstructionProtection["referenceGaps"]>[number];
type ReferenceGap = Gap & { authorityBodyIndex: number; authoritativeFaceIndex: number; conflictingFaceIndex: number;
	duplicateSourceRayCount: number; maxCrossingDriftMm: number; junctionSourceSeparationsMm?: number[];
	junctionAfterSeparationsMm?: number[]; junctionMaxCrossingDriftMm?: number; junctionApproachTrimmed?: boolean;
	junctionObservedCrossingsMm?: [number, number][]; junctionDepartureStates?: string[];
	confirmedTrimPaddingEvents?: number;
	junctionNearZeroClassification?: "clearance" | "overlap" | "unresolved" };
type Overlap = { bodyIndices: [number, number]; boundsMm: Static<typeof bounds>; sampleCount: number; beforeMinPenetrationMm: number;
	beforeMaxPenetrationMm: number; afterMaxSeparationMm: number; removedVolumeMm3: number; afterFaceCount: number; afterAreaMm2: number };
export interface ReconstructionResult {
	schemaVersion: 4;
	strategy: "edge-surface-reconstruction";
	assembly: "xde" | "imported-instances";
	source: GeometrySource;
	outputSha256: string;
	operation: ReconstructionOperation;
	bodyMapping: AssemblyRepairMapping[];
	evidenceHashes?: ReconstructionEvidenceHashes;
	verification: {
		nativeExact: true;
		stepReadbackExact: true;
		toleranceIncrease: false;
		protectedOccurrenceCount: number;
		assemblyIdentity: { method: "step-product-and-independent-world-topology"; bodyCount: number };
		stepPreservation: { protectedRecordCount: number; protectedBytesSha256: string; removedRecordCount: number; addedRecordCount: number };
		contacts: Contact[];
		gaps: Gap[];
		referenceGaps?: ReferenceGap[];
		overlapWindows: Overlap[];
		naturalInterfaces?: NaturalInterfaceReport[];
		pairedConicTrims?: PairedConicTrimVerification;
		pairedConicJunction?: PairedConicJunctionVerification;
		exteriorGuideTrims?: ExteriorGuideTrimVerification;
		neighbouringGeometry?: Array<{ bodyIndices: [number, number]; beforeDistanceMm: number; afterDistanceMm: number }>;
		occupancy: { volumeAndBoundaryChecks: number; pointChecks: number };
		selected: Array<{ bodyIndex: number; nativeExact: true; stepReadbackExact: true; modifiedEdgeCount: number;
			modifiedSupportCount: number; nativeTolerancesPreserved: true; sourceVerticesPreserved: boolean;
			maxEdgeDisplacementMm: number; matchedToleranceEntities: number }>;
	};
	requiresRemapping: string[];
}
export type ReconstructionCandidate = ReconstructionResult & { outputFile: string; metadataFile: string; evidenceHashes: ReconstructionEvidenceHashes };

const goodPair = (pair: readonly number[], selected: number[]) =>
	pair.every(cadIndex) && pair[0] !== pair[1] && pair.some(i => selected.includes(i));
const positiveNumber = (n: unknown): n is number => cadNumber(n) && n > 0;
const unique = (values: unknown[]) => new Set(values).size === values.length;
const selection = (value: unknown): value is number[] => Array.isArray(value) && value.length > 0 && value.every(cadIndex) && unique(value);
const inside = (xyz: [number, number, number], box: Static<typeof bounds>) =>
	xyz.every((value, i) => value > box.min[i]! && value < box.max[i]!);
const samePair = (a: readonly number[], b: readonly number[]) =>
	a[0] === b[0] && a[1] === b[1] || a[0] === b[1] && a[1] === b[0];
const validEvidenceHashes = (v: ReconstructionEvidenceHashes | undefined) => !!v && cadDigest(v.validity) && cadDigest(v.probe);
const rayRoundoffMm = 1e-9;
const axisIndex = { x: 0, y: 1, z: 2 } as const;

function referencedSeparation(row: ReferenceGapRequest, ray: Static<typeof referenceRay>): number {
	const { other, authority } = ray.sourceCrossingsMm;
	return row.bodyIndices[0] === row.authorityBodyIndex ? other - authority : authority - other;
}

function validReferenceRay(row: ReferenceGapRequest, ray: Static<typeof referenceRay>) {
	const { authority, conflict } = ray.sourceCrossingsMm;
	return Object.values(ray.sourceCrossingsMm).every(value =>
		cadNumber(value) && Math.abs(value - ray.pointMm[axisIndex[row.axis]]) < ray.halfLengthMm) &&
		Math.abs(authority - conflict) > rayRoundoffMm;
}

function validJunctionDirections(separations: number[], approachTrimmed: boolean) {
	const [approach, zero, departure] = separations;
	return separations.length >= 3 && separations.every(cadNumber) &&
		(approachTrimmed ? Math.abs(approach!) <= rayRoundoffMm : approach! < -rayRoundoffMm) &&
		Math.abs(zero!) <= rayRoundoffMm && departure! > rayRoundoffMm;
}

function validReferenceGap(row: ReferenceGapRequest, selected: number[]) {
	if (!selected.includes(row.authorityBodyIndex) || !row.bodyIndices.includes(row.authorityBodyIndex) ||
		row.authoritativeFaceIndex === row.conflictingFaceIndex || row.minSeparationMm > row.maxSeparationMm) return false;
	const junction = row.junction ? junctionRays(row.junction) : [];
	if (junction.length && !(junction.every(ray => validReferenceRay(row, ray)) &&
		validJunctionDirections(junction.map(ray => referencedSeparation(row, ray)), false))) return false;
	if (row.junction?.nearZero && Math.abs(referencedSeparation(row, row.junction.nearZero)) > 1e-7) return false;
	return row.rays.every(ray => {
		const separation = referencedSeparation(row, ray);
		return validReferenceRay(row, ray) && separation > 0 &&
			separation >= row.minSeparationMm - rayRoundoffMm && separation <= row.maxSeparationMm + rayRoundoffMm;
	});
}

function validProtection(v: unknown, selected: number[]): v is ReconstructionProtection {
	if (!Value.Check(Protection, v) || Buffer.byteLength(JSON.stringify(v)) >
		(v.naturalInterfaces?.length ? MAX_PROTECTION_BYTES : MAX_LEGACY_PROTECTION_BYTES)) return false;
	if (v.pairedConicTrims && (!validPairedConicScope(v.pairedConicTrims, selected) ||
		v.overlapWindows?.length || v.naturalInterfaces?.length || v.referenceGaps?.length)) return false;
	if (v.pairedConicJunction && (!validPairedConicJunction(v.pairedConicJunction, selected) || v.pairedConicTrims ||
		v.overlapWindows?.length || v.naturalInterfaces?.length || v.referenceGaps?.length)) return false;
	if (v.exteriorGuideTrims && (!validExteriorGuideTrims(v.exteriorGuideTrims, selected) || v.pairedConicTrims || v.pairedConicJunction ||
		v.overlapWindows?.length || v.naturalInterfaces?.length || v.referenceGaps?.length)) return false;
	const observations = [...v.contacts ?? [], ...v.gaps ?? [], ...v.referenceGaps ?? [], ...v.occupancy ?? [],
		...v.overlapWindows ?? [], ...v.naturalInterfaces ?? []];
	const windows = (v.overlapWindows ?? []).map(window => ({ owners: window.bodyIndices,
		contains: (point: [number, number, number]) => inside(point, window.boundsMm) }));
	const contours = (v.naturalInterfaces ?? []).map(contour => ({ owners: contour.bodyIndices,
		contains: (point: [number, number, number]) => overlapContains(contour, point) }));
	return observations.every(row => goodPair(row.bodyIndices, selected)) &&
		(v.contacts ?? []).every(row => (row.axis === undefined) === (row.positionMm === undefined)) &&
		(v.gaps ?? []).every(row => row.minSeparationMm <= row.maxSeparationMm) &&
		(v.referenceGaps ?? []).every(row => validReferenceGap(row, selected)) &&
		(v.naturalInterfaces ?? []).every(row => validNatural(row, selected) && (row.referenceApproaches ?? []).every(approach =>
			(v.referenceGaps ?? []).filter(reference => referenceApproachMatches({ ...row, referenceApproaches: [approach] }, reference)).length === 1)) &&
		(v.overlapWindows ?? []).every(row => row.bodyIndices.every(index => selected.includes(index)) &&
			(row.rayBodyIndices === undefined || samePair(row.rayBodyIndices, row.bodyIndices)) &&
			row.minPenetrationMm <= row.maxPenetrationMm && row.boundsMm.min.every((min, i) => min < row.boundsMm.max[i]!) &&
			row.rays.every(ray => inside(ray.pointMm, row.boundsMm))) &&
		(v.occupancy ?? []).every(row => row.candidateStates === undefined ||
			isDeepStrictEqual(row.candidateStates, row.states) || (row.states.every(s => s === "inside") &&
			[...windows, ...contours].some(({ owners, contains }) => samePair(owners, row.bodyIndices) && contains(row.pointMm) &&
				row.candidateStates!.every((s, i) => s === (row.bodyIndices[i] === owners[0] ? "inside" : "outside")))));
}

export function parseProtectionManifest(value: unknown, sourceSha256: string, bodyIndices: number[]): ReconstructionProtection {
	if (!Value.Check(Manifest, value) || value.sourceSha256 !== sourceSha256 ||
		!isDeepStrictEqual(value.bodyIndices, bodyIndices) || !validProtection(value.protection, bodyIndices) ||
		!sourceBoundSpecialScopes(value.protection, sourceSha256)) {
		throw new Error("The protection JSON must identify this STEP and the same selected bodies, with valid millimetre observations.");
	}
	return value.protection;
}

const sourceBoundSpecialScopes = (protection: ReconstructionProtection | undefined, sourceSha256: string) =>
	[protection?.pairedConicTrims, protection?.pairedConicJunction, protection?.exteriorGuideTrims].every(scope => !scope || scope.sourceSha256 === sourceSha256);

function validOperation(operation: ReconstructionOperation): boolean {
	return !!operation && selection(operation.bodyIndices) &&
		cadEvidenceId(operation.cadValidityEvidenceId) && cadEvidenceId(operation.geometryProbeEvidenceId) &&
		(operation.protection === undefined || validProtection(operation.protection, operation.bodyIndices)) &&
		(operation.pcurveFit === undefined || fitPlanMatches(operation.pcurveFit, operation.protection?.exteriorGuideTrims, operation.bodyIndices)) &&
		(operation.pcurveException === undefined || (validPcurveException(operation.pcurveException,
			operation.protection?.exteriorGuideTrims?.sourceSha256 ?? "", operation.bodyIndices) &&
			matchesPcurveRows(operation.pcurveException, operation.protection?.exteriorGuideTrims)));
}

export function validateReconstructionJob(job: ReconstructionJob): void {
	validateCadValidityJob(job);
	if (!validOperation(job) || !validEvidenceHashes(job.evidenceHashes) ||
		!sourceBoundSpecialScopes(job.protection, job.sourceSha256)) {
		throw new Error("Reconstruction requires bound probe and native validity evidence for the selected source scope.");
	}
}

type Saved = { value: unknown; hash: string };
export function boundReconstructionEvidence(
	job: Pick<ReconstructionJob, "file" | "sourceSha256" | "bodyIndices" | "cadValidityEvidenceId" | "geometryProbeEvidenceId">,
	probeRecord: Saved, diagnosisRecord: Saved,
) {
	const probe = parseGeometryProbe(probeRecord.value);
	const diagnosis = parseCadValidity(diagnosisRecord.value);
	for (const [record, id] of [[probeRecord, job.geometryProbeEvidenceId], [diagnosisRecord, job.cadValidityEvidenceId]] as const) {
		const envelope = record.value as { evidenceId?: string; file?: string };
		if (envelope.evidenceId !== id || envelope.file !== job.file) {
			throw new Error("The saved reconstruction evidence belongs to a different STEP or evidence ID.");
		}
	}
	if (probe.source.sha256 !== job.sourceSha256 || diagnosis.source.sha256 !== job.sourceSha256 ||
		probe.source.sizeBytes !== diagnosis.source.sizeBytes || probe.totals.bodies !== diagnosis.assemblyBodyCount) {
		throw new Error("Probe and native validity evidence must identify the same STEP and assembly.");
	}
	const bodies = job.bodyIndices.map(index => {
		const body = probe.bodies.find(row => row.index === index);
		const native = diagnosis.bodies.find(row => row.bodyIndex === index);
		if (!body || !native || (native.standard && native.exact)) {
			throw new Error("Probe and diagnose each selected instance with a native failure before proposing reconstruction.");
		}
		return { ...body, instancePath: native.instancePath, failedFacesObserved: native.failedFacesObserved,
			coverageComplete: native.coverage.complete, identity: native.identity };
	});
	return { probe, diagnosis, bodies, evidenceHashes: { validity: diagnosisRecord.hash, probe: probeRecord.hash } };
}

const path = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 64 && v.every(s => cadString(s, 512));
const placement = (v: unknown) => Array.isArray(v) && v.length === 12 && v.every(cadNumber);
function validMapping(row: AssemblyRepairMapping, count: number) {
	return !!row && cadEvidenceId(row.instanceId) && cadIndex(row.sourceIndex) && row.sourceIndex < count &&
		cadIndex(row.candidateIndex) && row.candidateIndex < count && cadString(row.sourceName, 512) &&
		cadString(row.candidateName, 512) && path(row.sourcePath) && path(row.candidatePath) &&
		cadDigest(row.sourceFingerprint) && cadDigest(row.candidateFingerprint) &&
		positiveNumber(row.beforeVolumeMm3) && positiveNumber(row.afterVolumeMm3) &&
		placement(row.sourcePlacement) && placement(row.candidatePlacement) &&
		row.sourcePlacement.every((v, i) => Math.abs(v - row.candidatePlacement[i]!) <= (i % 4 === 3 ? 1e-9 : 1e-12));
}

function fullMapping(r: ReconstructionResult): boolean {
	const { bodyMapping, operation } = r;
	return Array.isArray(bodyMapping) && bodyMapping.length > 0 &&
		bodyMapping.every(row => validMapping(row, bodyMapping.length) &&
			(row.sourceFingerprint === row.candidateFingerprint || operation.bodyIndices.includes(row.sourceIndex))) &&
		(["sourceIndex", "candidateIndex", "instanceId", "sourcePath", "candidatePath"] as const).every(
			key => unique(bodyMapping.map(row => JSON.stringify(row[key])))) &&
		operation.bodyIndices.every(i => i < bodyMapping.length) &&
		[...operation.protection?.contacts ?? [], ...operation.protection?.gaps ?? [],
			...operation.protection?.referenceGaps ?? [], ...operation.protection?.occupancy ?? [],
			...operation.protection?.overlapWindows ?? [], ...operation.protection?.naturalInterfaces ?? []]
			.every(row => row.bodyIndices.every(i => i < bodyMapping.length));
}

function checksMatch<T extends { bodyIndices: readonly number[] }, U extends { bodyIndices: readonly number[] }>(
	rows: T[], expected: U[] | undefined, valid: (row: T, entry: U) => boolean,
) {
	return Array.isArray(rows) && rows.length === (expected?.length ?? 0) &&
		rows.every((row, i) => !!row && isDeepStrictEqual(row.bodyIndices, expected![i]!.bodyIndices) && valid(row, expected![i]!));
}

const areaRoundoffMm2 = 1e-7;

function verifiedContact(row: Contact, entry: NonNullable<ReconstructionProtection["contacts"]>[number]): boolean {
	if (!cadIndex(row.beforeFaceCount) || row.beforeFaceCount === 0 || row.afterFaceCount !== row.beforeFaceCount ||
		(entry.expectedFaceCount !== undefined && row.beforeFaceCount !== entry.expectedFaceCount) ||
		!positiveNumber(row.beforeAreaMm2) || !positiveNumber(row.afterAreaMm2) ||
		(entry.expectedAreaMm2 !== undefined && Math.abs(row.beforeAreaMm2 - entry.expectedAreaMm2) > areaRoundoffMm2)) return false;
	const proof = row.planarVerification;
	if (proof === undefined) {
		return Math.abs(row.beforeAreaMm2 - row.afterAreaMm2) <= row.beforeFaceCount * areaRoundoffMm2 &&
			(entry.expectedAreaMm2 === undefined || Math.abs(row.afterAreaMm2 - entry.expectedAreaMm2) <= areaRoundoffMm2);
	}
	if (!proof || proof.method !== "adaptive-and-signed-boundary" || entry.axis === undefined || entry.positionMm === undefined ||
		entry.expectedFaceCount === undefined || entry.expectedAreaMm2 === undefined ||
		!cadNumber(proof.approximateAreaDifferenceMm2) ||
		Math.abs(proof.approximateAreaDifferenceMm2 - (row.afterAreaMm2 - row.beforeAreaMm2)) > areaRoundoffMm2 ||
		!Array.isArray(proof.patches) || proof.patches.length !== row.beforeFaceCount) return false;
	let difference = 0, error = 0;
	for (const patch of proof.patches) {
		if (!patch) return false;
		const { beforeAreaMm2, afterAreaMm2, commonAreaMm2, integrationErrorMm2,
			wireCount, coedgeCount, occupancyChecks, maxTrimDriftMm } = patch;
		const areas = [beforeAreaMm2, afterAreaMm2, commonAreaMm2];
		if (!areas.every(positiveNumber) || !cadNumber(integrationErrorMm2) || integrationErrorMm2 < 0 ||
			integrationErrorMm2 > areaRoundoffMm2 / 8 || Math.max(...areas) - Math.min(...areas) + 2 * integrationErrorMm2 > areaRoundoffMm2 ||
			!cadIndex(wireCount) || wireCount === 0 || !cadIndex(coedgeCount) || coedgeCount < wireCount ||
			occupancyChecks !== 16 * coedgeCount || !cadNumber(maxTrimDriftMm) || maxTrimDriftMm < 0 || maxTrimDriftMm > rayRoundoffMm) return false;
		difference += afterAreaMm2 - beforeAreaMm2;
		error += integrationErrorMm2;
	}
	return Math.abs(difference) + 2 * error <= areaRoundoffMm2;
}

function verifiedGapRange(row: Gap, entry: { rays: unknown[]; minSeparationMm: number; maxSeparationMm: number }): boolean {
	return row.sampleCount === entry.rays.length && positiveNumber(row.beforeMinMm) && cadNumber(row.beforeMaxMm) &&
		row.beforeMinMm <= row.beforeMaxMm && positiveNumber(row.afterMinMm) && cadNumber(row.afterMaxMm) &&
		row.afterMinMm <= row.afterMaxMm && row.beforeMinMm >= entry.minSeparationMm - rayRoundoffMm &&
		row.beforeMaxMm <= entry.maxSeparationMm + rayRoundoffMm &&
		Math.abs(row.beforeMinMm - row.afterMinMm) <= rayRoundoffMm &&
		Math.abs(row.beforeMaxMm - row.afterMaxMm) <= rayRoundoffMm;
}

function junctionRays(junction: Static<typeof signedJunction>) {
	return [junction.approach, junction.zero, junction.departure, ...(junction.nearZero ? [junction.nearZero] : [])];
}

function verifiedJunction(row: ReferenceGap, entry: ReferenceGapRequest, protection: ReconstructionProtection | undefined) {
	const { junctionSourceSeparationsMm: source, junctionAfterSeparationsMm: after,
		junctionMaxCrossingDriftMm: drift, junctionApproachTrimmed: trimmed, junctionNearZeroClassification: nearZero,
		junctionObservedCrossingsMm: crossings, junctionDepartureStates: states } = row;
	if (!entry.junction) return [source, after, drift, trimmed, nearZero, crossings, states].every(value => value === undefined);
	const rays = junctionRays(entry.junction);
	const approach = entry.junction.approach;
	const midpoint = [...approach.pointMm] as [number, number, number];
	midpoint[axisIndex[entry.axis]] = (approach.sourceCrossingsMm.other + approach.sourceCrossingsMm.authority) / 2;
	const other = entry.bodyIndices.find(body => body !== entry.authorityBodyIndex);
	const owners = [other, entry.authorityBodyIndex];
	const authorized = (protection?.overlapWindows ?? []).some(window =>
		isDeepStrictEqual(window.bodyIndices, owners) && inside(midpoint, window.boundsMm)) ||
		(protection?.naturalInterfaces ?? []).some(contour =>
			isDeepStrictEqual(contour.bodyIndices, owners) && (overlapContains(contour, midpoint) || referenceApproachMatches(contour, entry)));
	const boundCrossings = rays.map((ray, i) => entry.bodyIndices.map(body => body === entry.authorityBodyIndex &&
		!(i === 0 && authorized) ? ray.sourceCrossingsMm.authority : ray.sourceCrossingsMm.other));
	return trimmed === authorized && Array.isArray(source) && Array.isArray(after) &&
		source.length === rays.length && after.length === rays.length &&
		Array.isArray(states) && states.length === 2 && states.every(state => state === "outside" || state === "unresolved") &&
		Array.isArray(crossings) && crossings.length === rays.length && crossings.every((pair, index) =>
			Array.isArray(pair) && pair.length === 2 && pair.every((value, side) =>
				cadNumber(value) && Math.abs(value - boundCrossings[index]![side]!) <= rayRoundoffMm)) &&
		(entry.junction.nearZero ? nearZero === "unresolved" || nearZero === "clearance" && after[3]! > rayRoundoffMm ||
			nearZero === "overlap" && after[3]! < -rayRoundoffMm : nearZero === undefined) &&
		validJunctionDirections(source, false) && validJunctionDirections(after, authorized) &&
		source.every((amount, i) => Math.abs(amount - referencedSeparation(entry, rays[i]!)) <= 2 * rayRoundoffMm) &&
		cadNumber(drift) && drift >= 0 && drift <= rayRoundoffMm;
}

function validVerification(r: ReconstructionResult): boolean {
	const { verification: v, operation, bodyMapping } = r;
	const protection = operation.protection;
	const conic = protection?.pairedConicTrims;
	const junction = protection?.pairedConicJunction;
	const exterior = protection?.exteriorGuideTrims;
	const scoped = conic ?? junction;
	return !!v && v.nativeExact === true && v.stepReadbackExact === true && v.toleranceIncrease === false &&
		(!operation.pcurveException || (Array.isArray(v.neighbouringGeometry) && operation.pcurveException.protectedBodyPairs.every(pair =>
			v.neighbouringGeometry!.some(row => isDeepStrictEqual(row.bodyIndices, pair) && cadNumber(row.beforeDistanceMm) && cadNumber(row.afterDistanceMm) &&
				row.beforeDistanceMm >= 0 && row.afterDistanceMm >= 0 && (row.beforeDistanceMm > 0) === (row.afterDistanceMm > 0) &&
				Math.abs(row.beforeDistanceMm - row.afterDistanceMm) <= rayRoundoffMm)))) &&
		v.protectedOccurrenceCount === bodyMapping.length - operation.bodyIndices.length &&
		v.assemblyIdentity?.method === "step-product-and-independent-world-topology" &&
		v.assemblyIdentity.bodyCount === bodyMapping.length &&
		cadIndex(v.stepPreservation?.protectedRecordCount) && v.stepPreservation.protectedRecordCount > 0 &&
		cadDigest(v.stepPreservation.protectedBytesSha256) &&
		cadIndex(v.stepPreservation.addedRecordCount) && v.stepPreservation.addedRecordCount > 0 &&
		cadIndex(v.stepPreservation.removedRecordCount) && v.stepPreservation.removedRecordCount > 0 &&
		!!v.occupancy && v.occupancy.volumeAndBoundaryChecks === operation.bodyIndices.length * 2 &&
		v.occupancy.pointChecks === (protection?.occupancy?.length ?? 0) &&
		verifiedPairedConicScope(v.pairedConicTrims, conic, r.source.sha256, areaRoundoffMm2) &&
		verifiedPairedConicJunction(v.pairedConicJunction, junction, r.source.sha256, rayRoundoffMm) &&
		verifiedExteriorGuideTrims(v.exteriorGuideTrims, exterior, r.source.sha256) &&
		(!operation.pcurveFit || operation.pcurveFit.targets.every(target => v.exteriorGuideTrims?.rows.some(row =>
			row.binding.targetFaceIndex === target.faceIndex && row.nativeResidualMm < target.targetMm && target.targetMm < row.sourceToleranceMm))) &&
		(!exterior || exterior.rows.every(row => {
			const mapping = bodyMapping.find(item => item.sourceIndex === row.bodyIndex);
			return mapping?.sourceName === row.sourceName && isDeepStrictEqual(mapping.sourcePath, row.instancePath);
		})) &&
		(!scoped || scoped.bodyIndices.every((index, i) => isDeepStrictEqual(
			bodyMapping.find(row => row.sourceIndex === index)?.sourcePath, scoped.instancePaths[i]))) &&
		Array.isArray(v.selected) && isDeepStrictEqual(v.selected.map(row => row?.bodyIndex), operation.bodyIndices) &&
		v.selected.every(row => row.nativeExact === true && row.stepReadbackExact === true &&
			cadIndex(row.modifiedEdgeCount) && cadIndex(row.modifiedSupportCount) && row.modifiedEdgeCount + row.modifiedSupportCount > 0 &&
			row.nativeTolerancesPreserved === true && row.sourceVerticesPreserved === !junction &&
			cadNumber(row.maxEdgeDisplacementMm) && row.maxEdgeDisplacementMm >= 0 &&
			(!conic || (row.modifiedEdgeCount === conic.boundaryPairs.length && row.modifiedSupportCount === 0)) &&
			(!exterior || (row.modifiedSupportCount === 0 && row.maxEdgeDisplacementMm === 0 &&
				row.modifiedEdgeCount === new Set(exterior.rows.filter(trim => trim.bodyIndex === row.bodyIndex).map(trim => trim.edgeIndex)).size)) &&
			(!junction || (row.modifiedEdgeCount === junction.movingCorner.incidentEdges.length && row.modifiedSupportCount === 0)) &&
			cadIndex(row.matchedToleranceEntities) && row.matchedToleranceEntities > 0) &&
		checksMatch(v.contacts, protection?.contacts, verifiedContact) &&
		checksMatch(v.gaps, protection?.gaps, verifiedGapRange) &&
		checksMatch(v.referenceGaps === undefined ? [] : v.referenceGaps, protection?.referenceGaps, (row, entry) =>
			verifiedGapRange(row, entry) && row.duplicateSourceRayCount === row.sampleCount &&
			row.authorityBodyIndex === entry.authorityBodyIndex && row.authoritativeFaceIndex === entry.authoritativeFaceIndex &&
			row.conflictingFaceIndex === entry.conflictingFaceIndex &&
			cadNumber(row.maxCrossingDriftMm) && row.maxCrossingDriftMm >= 0 && row.maxCrossingDriftMm <= rayRoundoffMm &&
			(row.confirmedTrimPaddingEvents === undefined || cadIndex(row.confirmedTrimPaddingEvents)) &&
			verifiedJunction(row, entry, protection)) &&
		checksMatch(v.naturalInterfaces === undefined ? [] : v.naturalInterfaces, protection?.naturalInterfaces, verifiedNatural) &&
		checksMatch(v.overlapWindows, protection?.overlapWindows, (row, entry) =>
			isDeepStrictEqual(row.boundsMm, entry.boundsMm) && row.sampleCount === entry.rays.length &&
			positiveNumber(row.beforeMinPenetrationMm) && cadNumber(row.beforeMaxPenetrationMm) &&
			row.beforeMinPenetrationMm <= row.beforeMaxPenetrationMm &&
			row.beforeMinPenetrationMm >= entry.minPenetrationMm - rayRoundoffMm &&
			row.beforeMaxPenetrationMm <= entry.maxPenetrationMm + rayRoundoffMm &&
			cadNumber(row.afterMaxSeparationMm) && row.afterMaxSeparationMm >= 0 && row.afterMaxSeparationMm <= rayRoundoffMm &&
			cadIndex(row.afterFaceCount) && row.afterFaceCount > 0 && positiveNumber(row.afterAreaMm2) && positiveNumber(row.removedVolumeMm3));
}

export function parseReconstruction(value: unknown): ReconstructionResult {
	const r = value as ReconstructionResult;
	const settings = ["materials", "boundaries", "interfaces", "heatSources"];
	if (!r || r.schemaVersion !== 4 || r.strategy !== "edge-surface-reconstruction" || !validSource(r.source) ||
		r.source.lengthUnit !== "mm" || !cadDigest(r.outputSha256) || r.source.sha256 === r.outputSha256 ||
		!["xde", "imported-instances"].includes(r.assembly) || !validOperation(r.operation) ||
		(r.evidenceHashes !== undefined && !validEvidenceHashes(r.evidenceHashes)) || !fullMapping(r) ||
		!validVerification(r) || !Array.isArray(r.requiresRemapping) || settings.some(key => !r.requiresRemapping.includes(key))) {
		throw new Error("Malformed reconstruction verification. No candidate was accepted.");
	}
	const { schemaVersion, strategy, assembly, source, outputSha256, operation, bodyMapping, verification, evidenceHashes } = r;
	return { schemaVersion, strategy, assembly, source: cleanSource(source), outputSha256, operation, bodyMapping,
		verification, requiresRemapping: settings, ...(evidenceHashes && { evidenceHashes }) };
}
