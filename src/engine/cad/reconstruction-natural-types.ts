import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { cadIndex, cadNumber } from "./cad-validity.ts";

const strict = { additionalProperties: false };
const index = Type.Integer({ minimum: 0 });
const bodyPair = Type.Tuple([index, index]);
const amount = Type.Number();
const faceIndices = Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: 64 });
const sign = Type.Enum(["overlap", "clearance", "junction"]);
const ray = Type.Object({
	pointMm: Type.Tuple([amount, amount, amount]),
	halfLengthMm: Type.Number({ exclusiveMinimum: 0 }),
	sign,
	sourceCrossingsMm: Type.Tuple([amount, amount]),
	sourceFaceIndices: Type.Tuple([faceIndices, faceIndices]),
}, strict);
const chart = Type.Object({
	axis: Type.Enum(["x", "y", "z"]),
	rayBodyIndices: bodyPair,
	rays: Type.Array(ray, { minItems: 1, maxItems: 4096 }),
}, strict);
const referenceApproach = Type.Object({
	authorityBodyIndex: index,
	authoritativeFaceIndex: Type.Integer({ minimum: 1 }),
	conflictingFaceIndex: Type.Integer({ minimum: 1 }),
}, strict);
const faceIndex = Type.Integer({ minimum: 1 });
const guideSource = Type.Array(faceIndex, { minItems: 1, maxItems: 2 });
const uv = Type.Tuple([amount, amount]);
const xyz = Type.Tuple([amount, amount, amount]);
const chartGuide = Type.Union([
	Type.Object({ sourceFaceIndices: guideSource, fixedUvAxis: Type.Enum([0, 1]),
		stations: Type.Array(Type.Tuple([amount, amount, amount, amount, amount]), { minItems: 3, maxItems: 4096 }) }, strict),
	Type.Object({ sourceFaceIndices: guideSource,
		endpoints: Type.Tuple([Type.Tuple([amount, amount, amount, amount]), Type.Tuple([amount, amount, amount, amount])]),
		scales: uv }, strict),
]);
const atlasSchema = Type.Object({
	axis: Type.Enum(["x", "y", "z"]), carrierFaceIndex: faceIndex, sideFaceIndex: faceIndex,
	cylinderFaceIndex: faceIndex, trimSideFaceIndex: faceIndex,
	anchors: Type.Array(xyz, { minItems: 3, maxItems: 8 }),
	patchWitnessUv: Type.Tuple([uv, uv, uv]),
	guides: Type.Array(chartGuide, { minItems: 2, maxItems: 20 }),
	rim: Type.Object({ start: amount, stopBracket: uv, seedU: amount }, strict),
}, strict);
export const NaturalInterface = Type.Object({
	bodyIndices: bodyPair,
	retainedFaceIndices: faceIndices,
	trimmedFaceIndices: faceIndices,
	charts: Type.Array(chart, { minItems: 1, maxItems: 12 }),
	referenceApproaches: Type.Optional(Type.Array(referenceApproach, { minItems: 1, maxItems: 16 })),
	atlas: Type.Optional(atlasSchema),
}, strict);
type NaturalInterface = Static<typeof NaturalInterface>;
type Chart = Static<typeof chart>;
type Sign = Static<typeof sign>;
type LineSummary = { count: number; minMm: number; maxMm: number };
type Summary = Partial<Record<Sign, LineSummary>>;
type ChartReport = Pick<Chart, "axis" | "rayBodyIndices"> & {
	source: Summary;
	candidate: Summary;
	maxCrossingDriftMm: number;
	confirmedTrimPaddingEvents: number;
};
export interface NaturalInterfaceReport {
	method?: "connected-native-common" | "signed-native-ribbon";
	bodyIndices: [number, number];
	removedVolumeMm3: number;
	afterFaceCount: number;
	afterAreaMm2: number;
	charts: ChartReport[];
}

const axisIndex = { x: 0, y: 1, z: 2 } as const;
const roundoff = 1e-9;
const unique = (values: number[]) => new Set(values).size === values.length;
const separation = (sample: Static<typeof ray>) => sample.sourceCrossingsMm[1] - sample.sourceCrossingsMm[0];
const signOf = (mm: number): Sign => mm < -roundoff ? "overlap" : mm > roundoff ? "clearance" : "junction";

function validAtlas(atlas: Static<typeof atlasSchema>, retained: number[], trimmed: number[]) {
	const keptRoles = [atlas.carrierFaceIndex, atlas.sideFaceIndex, atlas.cylinderFaceIndex];
	if (!unique(keptRoles) || keptRoles.some(i => !retained.includes(i)) || !trimmed.includes(atlas.trimSideFaceIndex) ||
		new Set(atlas.anchors.map(anchor => JSON.stringify(anchor))).size !== atlas.anchors.length ||
		!(atlas.rim.start < atlas.rim.stopBracket[0] && atlas.rim.stopBracket[0] < atlas.rim.stopBracket[1])) return false;
	const guides = new Set<string>();
	let stations = 0;
	for (const row of atlas.guides) {
		const ids = row.sourceFaceIndices;
		const key = JSON.stringify([...ids].sort((a, b) => a - b));
		if (!unique(ids) || guides.has(key) || ids.some(i => !trimmed.includes(i))) return false;
		guides.add(key);
		if ("stations" in row) {
			stations += row.stations.length;
			if (row.stations.some((station, i) => !(station[1] < station[2]) ||
				i > 0 && station[0] <= row.stations[i - 1]![0])) return false;
		} else if (row.scales.some(scale => scale <= 0)) return false;
	}
	return stations <= 8192;
}

export function validNatural(request: NaturalInterface, selected: number[]) {
	const { bodyIndices: owners, retainedFaceIndices, trimmedFaceIndices } = request;
	if (owners.some(i => !selected.includes(i)) || !unique(owners) ||
		!unique(retainedFaceIndices) || !unique(trimmedFaceIndices)) return false;
	if (request.atlas && !validAtlas(request.atlas, retainedFaceIndices, trimmedFaceIndices)) return false;
	const references = request.referenceApproaches ?? [];
	if (new Set(references.map(row => `${row.authoritativeFaceIndex}/${row.conflictingFaceIndex}`)).size !== references.length ||
		references.some(row => row.authorityBodyIndex !== owners[1] || row.authoritativeFaceIndex === row.conflictingFaceIndex ||
			![row.authoritativeFaceIndex, row.conflictingFaceIndex].every(face => trimmedFaceIndices.includes(face)))) return false;
	const approved = new Map([[owners[0], new Set(retainedFaceIndices)], [owners[1], new Set(trimmedFaceIndices)]]);
	const sites = new Set<string>();
	let penetration = false;
	for (const chart of request.charts) {
		const ids = chart.rayBodyIndices;
		if (!unique(ids) || ids.some(id => !approved.has(id))) return false;
		const dim = axisIndex[chart.axis];
		for (const ray of chart.rays) {
			const site = JSON.stringify([chart.axis, ...ray.pointMm.filter((_, i) => i !== dim)]);
			if (sites.has(site) || ray.sign !== signOf(separation(ray)) ||
				!ray.sourceCrossingsMm.every(hit => Math.abs(hit - ray.pointMm[dim]!) < ray.halfLengthMm) ||
				!ray.sourceFaceIndices.every((faces, i) => unique(faces) && faces.every(face => approved.get(ids[i]!)!.has(face)))) return false;
			sites.add(site);
			penetration ||= ray.sign === "overlap";
		}
	}
	return penetration && sites.size <= 4096;
}

export function overlapContains(request: NaturalInterface, xyz: [number, number, number]) {
	return request.charts.some(chart => {
		const axis = axisIndex[chart.axis];
		return chart.rays.some(ray => ray.sign === "overlap" && ray.sourceCrossingsMm[1] < xyz[axis]! &&
			xyz[axis]! < ray.sourceCrossingsMm[0] && xyz.every((x, i) => i === axis || x === ray.pointMm[i]));
	});
}

type ReferenceIdentity = Static<typeof referenceApproach> & { bodyIndices: [number, number]; junction?: unknown };

export function referenceApproachMatches(request: NaturalInterface, reference: ReferenceIdentity) {
	return !!reference.junction && request.bodyIndices[1] === reference.authorityBodyIndex &&
		request.bodyIndices.every(index => reference.bodyIndices.includes(index)) &&
		(request.referenceApproaches ?? []).some(row => row.authorityBodyIndex === reference.authorityBodyIndex &&
			row.authoritativeFaceIndex === reference.authoritativeFaceIndex && row.conflictingFaceIndex === reference.conflictingFaceIndex);
}

function measured(summary: LineSummary | undefined, offsets: number[], target: number[]) {
	if (!offsets.length) return summary === undefined;
	return !!summary && summary.count === offsets.length && cadNumber(summary.minMm) && cadNumber(summary.maxMm) &&
		summary.minMm <= summary.maxMm && Math.abs(summary.minMm - Math.min(...target)) <= 2 * roundoff &&
		Math.abs(summary.maxMm - Math.max(...target)) <= 2 * roundoff;
}

export function verifiedNatural(report: NaturalInterfaceReport, request: NaturalInterface) {
	return (report.method === undefined || report.method === "connected-native-common" ||
		report.method === "signed-native-ribbon" && !!request.atlas) &&
		cadNumber(report.removedVolumeMm3) && report.removedVolumeMm3 > 0 &&
		cadIndex(report.afterFaceCount) && report.afterFaceCount > 0 && cadNumber(report.afterAreaMm2) && report.afterAreaMm2 > 0 &&
		Array.isArray(report.charts) && report.charts.length === request.charts.length && report.charts.every((record, i) => {
			const chart = request.charts[i]!;
			return !!record && record.axis === chart.axis && isDeepStrictEqual(record.rayBodyIndices, chart.rayBodyIndices) &&
				cadIndex(record.confirmedTrimPaddingEvents) && cadNumber(record.maxCrossingDriftMm) &&
				record.maxCrossingDriftMm >= 0 && record.maxCrossingDriftMm <= roundoff &&
				!!record.source && !!record.candidate && (["overlap", "clearance", "junction"] as const).every(sign => {
					const offsets = chart.rays.filter(ray => ray.sign === sign).map(separation);
					return measured(record.source[sign], offsets, offsets) &&
						measured(record.candidate[sign], offsets, sign === "overlap" ? offsets.map(() => 0) : offsets);
				});
		});
}
