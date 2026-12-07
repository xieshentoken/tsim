/** Source-bound evidence from both OCCT BRep validity modes. */
import { isDeepStrictEqual } from "node:util";
import { cleanSource, validSource, type GeometrySource } from "./diagnostics.ts";

export interface CadValidityJob { file: string; sourceSha256: string; bodyIndices: number[]; compareDefaultStep?: boolean; includeDisplayFaces?: boolean; smallFeatureMm?: number }
export interface CadValidityCoverage { complete: boolean; reasons: string[] }
export interface CadCurveDeviation {
	method: "occt-curve-on-surface";
	maxDeviationMm: number;
	parameter: number;
	pointMm: [number, number, number];
	supportDistanceAtWitnessMm?: number;
}
/** A finite source-3D-edge witness; absence of an excess is not validity proof. */
export interface CadAnalyticSupportEvidence {
	method: "sampled-original-3d-curve-analytic-support-v1";
	supportKind: "Plane" | "Cylinder";
	status: "exceeds_saved_tolerance" | "not_detected_in_samples";
	coverage: "finite-samples-not-absence-proof";
	sampleCount: number;
	parameterRange: [number, number];
	parameter: number;
	pointMm: [number, number, number];
	closestPointMm: [number, number, number];
	distanceMm: number;
	lowerBoundMm: number;
	numericalMarginMm: number;
	toleranceMm: number;
}
export interface CadInvalidEdge {
	edgeIndex: number;
	statuses: string[];
	toleranceMm: number;
	boundsMm: number[] | null;
	seam: boolean;
	curveKind: string;
	sameParameter: boolean;
	sameRange: boolean;
	deviation?: CadCurveDeviation;
	analyticSupport?: CadAnalyticSupportEvidence;
	analyticSupportUnavailableReason?: string;
}
export interface CadInvalidFace {
	faceIndex: number;
	standard: boolean;
	exact: boolean;
	statuses: string[];
	surfaceKind: string;
	toleranceMm: number;
	boundsMm: number[] | null;
	edges: CadInvalidEdge[];
	displayTrianglesMm?: number[];
}
export interface CadBodyValidity {
	bodyIndex: number;
	name: string;
	instancePath: string[];
	identity: "geometry" | "label-only";
	signedVolumeMm3: number;
	standard: boolean;
	exact: boolean;
	nativeStatusCodesAvailable: boolean;
	faceCount: number;
	edgeCount: number;
	failedFacesObserved: number;
	relationsScanned: number;
	coverage: CadValidityCoverage;
	policy: { status: "valid" | "review_required" | "requires_reconstruction" | "pcurve_reprojection_possible"; reason: string };
	faces: CadInvalidFace[];
	topology?: { limitMm: number; complete: boolean; total: number; findings: Array<{
		kind: "free-edge" | "small-edge" | "small-face"; index: number; boundsMm: number[]; measure?: number;
	}> };
}
export type CadDefaultStepSummary = Pick<CadBodyValidity, "standard" | "exact" | "faceCount" | "edgeCount" |
	"failedFacesObserved" | "relationsScanned" | "coverage"> & { failedFaceIndices: number[] };
type CadDefaultStepWitness = Pick<CadCurveDeviation, "maxDeviationMm" | "parameter" | "pointMm"> & { toleranceMm: number };
export type CadDefaultStepBodyComparison = {
	bodyIndex: number;
	original: CadDefaultStepSummary;
	worstOriginalEdges: Array<CadDefaultStepWitness & { sourceFaceIndex: number; sourceEdgeIndex: number }>;
} & ({
	status: "compared";
	readback: CadDefaultStepSummary;
	stepSha256: string;
	stepSizeBytes: number;
	worstReadbackEdges: Array<CadDefaultStepWitness & { readbackFaceIndex: number; readbackEdgeIndex: number }>;
} | {
	status: "not-verified";
	stepSha256?: string;
	stepSizeBytes?: number;
	reason: string;
});
export interface CadDefaultStepComparison {
	method: "independent-default-ap214-no-edit";
	readbackReference: "independent-step-occurrence-face-edge-1-based";
	bodies: CadDefaultStepBodyComparison[];
}

export interface CadValidityResult {
	schemaVersion: 1;
	analysisVersion: 1;
	source: GeometrySource;
	lengthUnit: "mm";
	reference: "xde-occurrence-face-edge-1-based";
	kernelVersion: string;
	coverageScope: "selected-bodies";
	coverage: CadValidityCoverage;
	assemblyBodyCount: number;
	bodies: CadBodyValidity[];
	defaultStepComparison?: CadDefaultStepComparison;
}

const MAX_BODIES = 8;
const MAX_FACES = 2048;
const MAX_RELATIONS = 8192;
const MAX_ISSUES = 2048;
const MAX_BASELINE_FACES = 32;
const MAX_BASELINE_RELATIONS = 8;
const COVERAGE_REASONS = ["face-limit", "edge-face-limit", "unattributed-native-failure", "unavailable-bounds"];
export const cadDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const cadEvidenceId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const cadIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const cadNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const cadString = (value: unknown, size: number): value is string => typeof value === "string" && value.length > 0 && value.length <= size;
const nonnegative = (value: unknown): value is number => cadNumber(value) && value >= 0;
const boolean = (value: unknown) => typeof value === "boolean";
const vector = (value: unknown, size: number): value is number[] => Array.isArray(value) && value.length === size && value.every(cadNumber);
const bounds = (value: unknown) => value === null || (vector(value, 6) && value.slice(0, 3).every((n, i) => n <= value[i + 3]!));
const unique = <T>(values: T[]) => new Set(values).size === values.length;
const strings = (values: unknown, max: number, size: number): values is string[] =>
	Array.isArray(values) && values.length <= max && values.every(value => cadString(value, size)) && unique(values);

export function validateCadValidityJob(job: CadValidityJob): void {
	if (!job || typeof job.file !== "string" || !/\.(step|stp)$/i.test(job.file) || !cadDigest(job.sourceSha256) ||
		!Array.isArray(job.bodyIndices) || job.bodyIndices.length === 0 || job.bodyIndices.length > MAX_BODIES ||
		!job.bodyIndices.every(cadIndex) || !unique(job.bodyIndices) ||
		(job.compareDefaultStep !== undefined && !boolean(job.compareDefaultStep)) ||
		(job.includeDisplayFaces !== undefined && !boolean(job.includeDisplayFaces)) ||
		(job.smallFeatureMm !== undefined && (!cadNumber(job.smallFeatureMm) || job.smallFeatureMm <= 0 || job.smallFeatureMm > 10))) {
		throw new Error(`Specify a STEP, its source SHA-256 and one to ${MAX_BODIES} distinct body indices.`);
	}
}

function checkCoverage(value: CadValidityCoverage): boolean {
	return !!value && boolean(value.complete) && strings(value.reasons, COVERAGE_REASONS.length, 64) &&
		value.reasons.every(reason => COVERAGE_REASONS.includes(reason)) && value.complete === (value.reasons.length === 0);
}

function checkSupport(value: CadAnalyticSupportEvidence, tolerance: number, surfaceKind: string): boolean {
	return !!value && value.method === "sampled-original-3d-curve-analytic-support-v1" &&
		["Plane", "Cylinder"].includes(value.supportKind) && value.supportKind === surfaceKind &&
		value.coverage === "finite-samples-not-absence-proof" && cadIndex(value.sampleCount) && value.sampleCount > 0 && value.sampleCount <= 130 &&
		vector(value.parameterRange, 2) && value.parameterRange[0] <= value.parameterRange[1] && cadNumber(value.parameter) &&
		value.parameter >= value.parameterRange[0] && value.parameter <= value.parameterRange[1] && vector(value.pointMm, 3) && vector(value.closestPointMm, 3) &&
		nonnegative(value.distanceMm) && nonnegative(value.lowerBoundMm) && nonnegative(value.numericalMarginMm) && value.numericalMarginMm > 0 &&
		value.toleranceMm === tolerance && value.lowerBoundMm <= Math.max(0, value.distanceMm-value.numericalMarginMm) &&
		value.status === (value.lowerBoundMm > tolerance ? "exceeds_saved_tolerance" : "not_detected_in_samples");
}

function checkEdge(row: CadInvalidEdge, count: number, surfaceKind: string): boolean {
	if (!row || !cadIndex(row.edgeIndex) || row.edgeIndex < 1 || row.edgeIndex > count || !strings(row.statuses, 12, 64) ||
		row.statuses.length === 0 || !nonnegative(row.toleranceMm) || !bounds(row.boundsMm) ||
		!boolean(row.seam) || !cadString(row.curveKind, 64) || !boolean(row.sameRange) || !boolean(row.sameParameter)) return false;
	const d = row.deviation;
	if (row.analyticSupportUnavailableReason !== undefined && (!cadString(row.analyticSupportUnavailableReason, 512) || row.analyticSupport !== undefined)) return false;
	if (row.analyticSupport !== undefined && !checkSupport(row.analyticSupport, row.toleranceMm, surfaceKind)) return false;
	return d === undefined || (!!d && d.method === "occt-curve-on-surface" && nonnegative(d.maxDeviationMm) &&
		cadNumber(d.parameter) && vector(d.pointMm, 3) &&
		(d.supportDistanceAtWitnessMm === undefined || nonnegative(d.supportDistanceAtWitnessMm)));
}

function checkBody(body: CadBodyValidity, count: number): boolean {
	if (!body || !cadIndex(body.bodyIndex) || body.bodyIndex >= count || !cadString(body.name, 512) ||
		!Array.isArray(body.instancePath) || !body.instancePath.length || body.instancePath.length > 64 ||
		!body.instancePath.every(segment => cadString(segment, 512)) ||
		!["geometry", "label-only"].includes(body.identity) || !cadNumber(body.signedVolumeMm3) ||
		!boolean(body.standard) || !boolean(body.exact) || !boolean(body.nativeStatusCodesAvailable) ||
		!cadIndex(body.faceCount) || !cadIndex(body.edgeCount) || !cadIndex(body.failedFacesObserved) ||
		!cadIndex(body.relationsScanned) || body.relationsScanned > MAX_RELATIONS || !checkCoverage(body.coverage) ||
		!body.policy || !["valid", "review_required", "requires_reconstruction", "pcurve_reprojection_possible"].includes(body.policy.status) ||
		!cadString(body.policy.reason, 512) || !Array.isArray(body.faces) || body.faces.length > MAX_FACES ||
		body.faces.length !== body.failedFacesObserved || body.failedFacesObserved > body.faceCount ||
		(body.policy.status === "valid") !== (body.standard && body.exact)) return false;
	if (body.policy.status === "pcurve_reprojection_possible" && (!body.coverage.complete || body.identity !== "geometry" || !body.standard || body.exact ||
		body.faces?.some(face => face.edges.some(edge => edge.analyticSupport?.status === "exceeds_saved_tolerance")))) return false;
	return body.faces.every(row => !!row && cadIndex(row.faceIndex) && row.faceIndex > 0 && row.faceIndex <= body.faceCount &&
		boolean(row.standard) && boolean(row.exact) && !(row.exact && row.standard) && strings(row.statuses, 12, 64) && cadString(row.surfaceKind, 64) &&
		nonnegative(row.toleranceMm) && bounds(row.boundsMm) && Array.isArray(row.edges) &&
		(row.displayTrianglesMm === undefined || (body.identity === "geometry" && Array.isArray(row.displayTrianglesMm) &&
			row.displayTrianglesMm.length > 0 && row.displayTrianglesMm.length <= 5400 && row.displayTrianglesMm.length % 9 === 0 &&
			row.displayTrianglesMm.every(value => cadNumber(value) && Number.isFinite(Math.fround(value))))) &&
		row.edges.length <= MAX_ISSUES && row.edges.every(edge => checkEdge(edge, body.edgeCount, row.surfaceKind)) &&
		unique(row.edges.map(edge => edge.edgeIndex))) && unique(body.faces.map(face => face.faceIndex));
}

function baselineSummary(body: CadBodyValidity): CadDefaultStepSummary {
	const { standard, exact, faceCount, edgeCount, failedFacesObserved, relationsScanned, coverage } = body;
	return { standard, exact, faceCount, edgeCount, failedFacesObserved, relationsScanned, coverage,
		failedFaceIndices: body.faces.slice(0, MAX_BASELINE_FACES).map(face => face.faceIndex) };
}

function baselineOriginalEdges(body: CadBodyValidity): CadDefaultStepBodyComparison["worstOriginalEdges"] {
	return body.faces.flatMap(face => face.edges.flatMap(edge => {
		const d = edge.deviation;
		return d ? [{ sourceFaceIndex: face.faceIndex, sourceEdgeIndex: edge.edgeIndex, toleranceMm: edge.toleranceMm,
			maxDeviationMm: d.maxDeviationMm, parameter: d.parameter, pointMm: d.pointMm }] : [];
	})).sort((a, b) => b.maxDeviationMm - a.maxDeviationMm || a.sourceFaceIndex - b.sourceFaceIndex ||
		a.sourceEdgeIndex - b.sourceEdgeIndex).slice(0, MAX_BASELINE_RELATIONS);
}

function checkReceiverSummary(summary: CadDefaultStepSummary): boolean {
	return !!summary && boolean(summary.standard) && boolean(summary.exact) && cadIndex(summary.faceCount) &&
		cadIndex(summary.edgeCount) && cadIndex(summary.failedFacesObserved) && summary.failedFacesObserved <= summary.faceCount &&
		cadIndex(summary.relationsScanned) && summary.relationsScanned <= MAX_RELATIONS && checkCoverage(summary.coverage) &&
		Array.isArray(summary.failedFaceIndices) && summary.failedFaceIndices.length === Math.min(summary.failedFacesObserved, MAX_BASELINE_FACES) &&
		summary.failedFaceIndices.every(face => cadIndex(face) && face > 0 && face <= summary.faceCount) &&
		unique(summary.failedFaceIndices) && (!(summary.standard && summary.exact) || summary.failedFacesObserved === 0);
}

function checkDefaultStepComparison(value: CadDefaultStepComparison, bodies: CadBodyValidity[]): boolean {
	return !!value && value.method === "independent-default-ap214-no-edit" &&
		value.readbackReference === "independent-step-occurrence-face-edge-1-based" &&
		Array.isArray(value.bodies) && value.bodies.length === bodies.length && value.bodies.every((row, i) => {
			const body = bodies[i]!;
			if (!row || row.bodyIndex !== body.bodyIndex || !isDeepStrictEqual(row.original, baselineSummary(body)) ||
				!isDeepStrictEqual(row.worstOriginalEdges, baselineOriginalEdges(body))) return false;
			const hasDigest = cadDigest(row.stepSha256) && cadIndex(row.stepSizeBytes) && row.stepSizeBytes > 0;
			if (row.status === "not-verified") {
				return cadString(row.reason, 512) && !("readback" in row || "worstReadbackEdges" in row) &&
					(hasDigest || (row.stepSha256 === undefined && row.stepSizeBytes === undefined));
			}
			if (row.status !== "compared" || !hasDigest || "reason" in row || !checkReceiverSummary(row.readback) ||
				!Array.isArray(row.worstReadbackEdges) || row.worstReadbackEdges.length > MAX_BASELINE_RELATIONS) return false;
			return row.worstReadbackEdges.every((edge, rank, measured) => !!edge && Object.keys(edge).length === 6 &&
				cadIndex(edge.readbackFaceIndex) && edge.readbackFaceIndex > 0 && edge.readbackFaceIndex <= row.readback.faceCount &&
				cadIndex(edge.readbackEdgeIndex) && edge.readbackEdgeIndex > 0 && edge.readbackEdgeIndex <= row.readback.edgeCount &&
				nonnegative(edge.toleranceMm) && nonnegative(edge.maxDeviationMm) && cadNumber(edge.parameter) && vector(edge.pointMm, 3) &&
				(rank === 0 || measured[rank - 1]!.maxDeviationMm >= edge.maxDeviationMm)) &&
				unique(row.worstReadbackEdges.map(edge => `${edge.readbackFaceIndex}:${edge.readbackEdgeIndex}`));
		});
}

export function parseCadValidity(value: unknown): CadValidityResult {
	const r = value as CadValidityResult;
	const fail = () => { throw new Error("Malformed native CAD validity evidence."); };
	if (!r || r.schemaVersion !== 1 || r.analysisVersion !== 1 || r.lengthUnit !== "mm" ||
		r.reference !== "xde-occurrence-face-edge-1-based" || r.coverageScope !== "selected-bodies" || !cadString(r.kernelVersion, 64) || !validSource(r.source) ||
		r.source.lengthUnit !== "mm" || !checkCoverage(r.coverage) || !cadIndex(r.assemblyBodyCount) ||
		!Array.isArray(r.bodies) || r.bodies.length === 0 || r.bodies.length > MAX_BODIES ||
		!r.bodies.every(body => checkBody(body, r.assemblyBodyCount)) || !unique(r.bodies.map(body => body.bodyIndex))) return fail();
	const used = r.bodies.reduce((totals, body) => ({
		faces: totals.faces + body.faces.length,
		relations: totals.relations + body.relationsScanned,
		issues: totals.issues + body.faces.reduce((count, face) => count + face.edges.length, 0),
	}), { faces: 0, relations: 0, issues: 0 });
	const reasons = new Set(r.bodies.flatMap(body => body.coverage.reasons));
	for (const body of r.bodies) {
		const scan = body.topology;
		if (scan === undefined) continue;
		if (!scan || !cadNumber(scan.limitMm) || scan.limitMm <= 0 || scan.limitMm > 10 ||
			!boolean(scan.complete) || !cadIndex(scan.total) || scan.total > body.edgeCount * 2 + body.faceCount ||
			!Array.isArray(scan.findings) || scan.findings.length > Math.min(24, scan.total)) return fail();
		for (const row of scan.findings) {
			if (!row || !["free-edge", "small-edge", "small-face"].includes(row.kind) || !cadIndex(row.index) || row.index < 1 ||
				row.index > (row.kind === "small-face" ? body.faceCount : body.edgeCount) ||
				!Array.isArray(row.boundsMm) || !bounds(row.boundsMm)) return fail();
			if (row.kind === "free-edge" ? row.measure !== undefined :
				!nonnegative(row.measure) || row.measure > (row.kind === "small-face" ? scan.limitMm ** 2 : scan.limitMm)) return fail();
		}
		if (!unique(scan.findings.map(row => `${row.kind}:${row.index}`))) return fail();
	}
	if (used.faces > MAX_FACES || used.relations > MAX_RELATIONS || used.issues > MAX_ISSUES ||
		reasons.size !== r.coverage.reasons.length || !r.coverage.reasons.every(reason => reasons.has(reason))) return fail();
	const { schemaVersion, analysisVersion, source, lengthUnit, reference, kernelVersion, coverageScope, coverage,
		assemblyBodyCount, bodies, defaultStepComparison } = r;
	if (defaultStepComparison !== undefined && !checkDefaultStepComparison(defaultStepComparison, bodies)) return fail();
	return { schemaVersion, analysisVersion, source: cleanSource(source), lengthUnit, reference, kernelVersion, coverageScope, coverage,
		assemblyBodyCount, bodies, ...(defaultStepComparison && { defaultStepComparison }) };
}
