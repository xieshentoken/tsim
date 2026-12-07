/** The inspection inventory is evidence, even when its geometry cannot be used for a solve. */
export interface InspectedBody {
	index: number;
	cadName: string;
	/** Raw signed OCC volume; non-positive values are retained and require an issue. */
	volumeMm3: number;
	minMm: [number, number, number];
	maxMm: [number, number, number];
	thinnestMm: number;
	boxShaped: boolean;
	/** Wetted area, mm²; absent in fixtures predating its introduction. */
	surfaceMm2?: number;
}

export interface GeometryValidityIssue {
	code: "non-positive-signed-volume";
	bodyIndex: number;
	tag: number;
	cadName: string;
	volumeMm3: number;
	severity: "error";
}

interface FailedOverlapPair {
	aIndex: number;
	bIndex: number;
	aTag: number;
	bTag: number;
	aName: string;
	bName: string;
}

export interface OverlapCheck {
	complete: boolean;
	/** Pairs for which OCC returned a finite, nonnegative result. */
	testedPairs: number;
	candidatePairs?: number;
	reason?: string;
	failedPair?: FailedOverlapPair;
}

export interface InspectResult {
	lengthUnit: "m" | "mm" | "um" | "cm" | "in" | "unknown";
	bodies: InspectedBody[];
	overlaps: Array<{ a: string; b: string; aIndex?: number; bIndex?: number; volumeMm3: number }>;
	/** Optional for legacy in-memory fixtures. Real worker/cache output must provide it. */
	geometryIssues?: GeometryValidityIssue[];
	/** Empty overlaps alone never establishes that checking was complete. */
	overlapCheck?: OverlapCheck;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const nonnegative = (value: unknown): value is number => finite(value) && value >= 0;
const integer = (value: unknown): value is number => nonnegative(value) && Number.isSafeInteger(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const vector = (value: unknown): value is [number, number, number] => Array.isArray(value) && value.length === 3 && value.every(finite);
const bad = (detail: string): never => { throw new Error(`Malformed CAD inspection output (${detail}); no inspection evidence was accepted.`); };

/** Strict boundary for actual worker responses and persisted inspection-cache values. */
export function parseInspectResult(value: unknown): InspectResult {
	if (!record(value) || typeof value.lengthUnit !== "string" || !["m", "mm", "um", "cm", "in", "unknown"].includes(value.lengthUnit)) return bad("length unit");
	if (!Array.isArray(value.bodies) || !value.bodies.length || !Array.isArray(value.overlaps) || !Array.isArray(value.geometryIssues) || !record(value.overlapCheck)) return bad("inventory or explicit geometry/check status");
	const names = new Set<string>();
	const bodies = Array.from(value.bodies).map((body: unknown, index): InspectedBody => {
		if (!record(body) || body.index !== index || !text(body.cadName) || !finite(body.volumeMm3) || !vector(body.minMm) || !vector(body.maxMm) || !nonnegative(body.thinnestMm) || typeof body.boxShaped !== "boolean") return bad(`body ${index}`);
		const minimum = body.minMm, maximum = body.maxMm;
		if (minimum.some((coordinate, axis) => coordinate > maximum[axis]) || body.surfaceMm2 !== undefined && !nonnegative(body.surfaceMm2)) return bad(`body ${index} bounds/area`);
		const minimumExtent = Math.min(...minimum.map((coordinate, axis) => maximum[axis] - coordinate));
		if (!Number.isFinite(minimumExtent) || Math.abs(body.thinnestMm - minimumExtent) > Math.max(1e-9, Math.abs(minimumExtent) * 1e-9)) return bad(`body ${index} bounding-box extent`);
		const clean: InspectedBody = {
			index, cadName: body.cadName, volumeMm3: body.volumeMm3,
			minMm: [...body.minMm], maxMm: [...body.maxMm], thinnestMm: body.thinnestMm, boxShaped: body.boxShaped,
			...(body.surfaceMm2 !== undefined ? { surfaceMm2: body.surfaceMm2 as number } : {}),
		};
		names.add(clean.cadName);
		return clean;
	});

	const issueBodies = new Set<number>(), issueTags = new Set<number>();
	const geometryIssues = Array.from(value.geometryIssues).map((issue: unknown): GeometryValidityIssue => {
		if (!record(issue) || issue.code !== "non-positive-signed-volume" || issue.severity !== "error" || !integer(issue.bodyIndex) || issue.bodyIndex >= bodies.length || !integer(issue.tag) || issue.tag === 0 || !text(issue.cadName) || !finite(issue.volumeMm3) || issue.volumeMm3 > 0) return bad("geometry issue");
		const body = bodies[issue.bodyIndex];
		if (body.cadName !== issue.cadName || body.volumeMm3 !== issue.volumeMm3 || issueBodies.has(issue.bodyIndex) || issueTags.has(issue.tag)) return bad("geometry issue identity");
		issueBodies.add(issue.bodyIndex); issueTags.add(issue.tag);
		return { code: issue.code, severity: issue.severity, bodyIndex: issue.bodyIndex, tag: issue.tag, cadName: issue.cadName, volumeMm3: issue.volumeMm3 };
	});
	if (bodies.some(body => body.volumeMm3 <= 0 && !issueBodies.has(body.index))) return bad("non-positive body without its geometry issue");

	const check = value.overlapCheck, maxPairs = bodies.length * (bodies.length - 1) / 2;
	if (typeof check.complete !== "boolean" || !integer(check.testedPairs) || check.testedPairs > maxPairs || check.candidatePairs !== undefined && (!integer(check.candidatePairs) || check.candidatePairs > maxPairs || check.candidatePairs < check.testedPairs)) return bad("overlap-check counts");
	if (check.reason !== undefined && !text(check.reason) || !check.complete && !text(check.reason)) return bad("incomplete overlap check without a reason");
	if (check.complete && (geometryIssues.length > 0 || check.candidatePairs !== undefined && check.testedPairs !== check.candidatePairs)) return bad("overlap completeness conflicts with geometry issues or unchecked pairs");
	let failedPair: FailedOverlapPair | undefined;
	if (check.failedPair !== undefined) {
		const pair = check.failedPair;
		if (!record(pair) || check.complete || !integer(check.candidatePairs) || check.testedPairs >= check.candidatePairs ||
			!integer(pair.aIndex) || !integer(pair.bIndex) || pair.aIndex >= pair.bIndex || pair.bIndex >= bodies.length ||
			!integer(pair.aTag) || !integer(pair.bTag) || !pair.aTag || !pair.bTag || pair.aTag === pair.bTag ||
			pair.aName !== bodies[pair.aIndex].cadName || pair.bName !== bodies[pair.bIndex].cadName) return bad("failed overlap pair identity");
		failedPair = { aIndex: pair.aIndex, bIndex: pair.bIndex, aTag: pair.aTag, bTag: pair.bTag,
			aName: bodies[pair.aIndex].cadName, bName: bodies[pair.bIndex].cadName };
	}

	const pairs = new Set<string>(), allNamesUnique = names.size === bodies.length;
	const overlaps = Array.from(value.overlaps).map((overlap: unknown) => {
		if (!record(overlap) || !text(overlap.a) || !text(overlap.b) || !names.has(overlap.a) || !names.has(overlap.b) || !finite(overlap.volumeMm3) || overlap.volumeMm3 <= 0) return bad("overlap pair");
		const indexed = overlap.aIndex !== undefined || overlap.bIndex !== undefined;
		if (indexed && (!integer(overlap.aIndex) || !integer(overlap.bIndex) ||
			overlap.aIndex >= overlap.bIndex || overlap.bIndex >= bodies.length ||
			bodies[overlap.aIndex].cadName !== overlap.a || bodies[overlap.bIndex].cadName !== overlap.b)) return bad("overlap body indices");
		const key = indexed ? JSON.stringify([overlap.aIndex, overlap.bIndex]) : JSON.stringify([overlap.a, overlap.b].sort());
		if ((indexed || allNamesUnique) && pairs.has(key) || allNamesUnique && overlap.a === overlap.b) return bad("duplicate or self overlap pair");
		pairs.add(key);
		return { a: overlap.a, b: overlap.b, volumeMm3: overlap.volumeMm3,
			...(indexed ? { aIndex: overlap.aIndex as number, bIndex: overlap.bIndex as number } : {}) };
	});
	if (overlaps.length > check.testedPairs) return bad("more overlaps than tested pairs");
	return {
		lengthUnit: value.lengthUnit as InspectResult["lengthUnit"], bodies, overlaps, geometryIssues,
		overlapCheck: { complete: check.complete, testedPairs: check.testedPairs,
			...(check.candidatePairs !== undefined ? { candidatePairs: check.candidatePairs as number } : {}),
			...(check.reason !== undefined ? { reason: check.reason as string } : {}),
			...(failedPair ? { failedPair } : {}),
		},
	};
}
