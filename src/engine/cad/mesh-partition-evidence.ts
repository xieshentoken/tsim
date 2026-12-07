/** Measured partition findings for the exact STEP read by the mesh worker. */
import { cadDigest, cadIndex, cadNumber, cadString } from "./cad-validity.ts";

const issueKinds = ["source-invalid-volume", "mapping-incomplete", "source-lost", "fragment-invalid-volume",
	"unowned-fragment", "ambiguous-ownership", "source-volume-changed", "region-unrepresented"] as const;
type IssueKind = typeof issueKinds[number];

interface PartitionEntity {
	sourceIndex?: number;
	sourceOrdinal?: number;
	sourceName?: string;
	region?: string;
	fragmentTag?: number;
	fragmentCount?: number;
	fragmentTags?: number[];
}

export interface MeshPartitionIssue extends PartitionEntity {
	kind: IssueKind;
	mappedSourceCount?: number;
	missingFragmentCount?: number;
	missingFragmentTags?: number[];
	survivingFragmentCount?: number;
	ownerCount?: number;
	ownerRegionCount?: number;
	ownerRegions?: string[];
	owners?: PartitionEntity[];
	sourceVolumeMm3?: number;
	partitionVolumeMm3?: number;
	fragmentVolumeMm3?: number;
	relativeDifference?: number;
	relativeTolerance?: number;
}

export interface MeshPartitionEvidence {
	schemaVersion: 1;
	method: "occt-volume-fragment-lineage";
	volumeMeasurement: "occ-default-integration";
	inputSha256: string;
	inputSizeBytes: number;
	stage: "source-volume" | "fragment-lineage";
	sourceCount: number | null;
	fragmentCount: number | null;
	issueCount: number;
	omittedIssueCount: number;
	categoryCounts: Partial<Record<IssueKind, number>>;
	issues: MeshPartitionIssue[];
	unmeasured: Array<{ check: string; reason: string; count: number; samples: PartitionEntity[]; omittedSampleCount: number }>;
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const optionalIndex = (value: unknown) => cadIndex(value) ? value : undefined;
const optionalNumber = (value: unknown) => cadNumber(value) ? value : undefined;
const optionalIndices = (value: unknown): number[] | undefined =>
	Array.isArray(value) && value.length <= 8 && value.every(cadIndex) ? value : undefined;
const optionalNames = (value: unknown): string[] | undefined =>
	Array.isArray(value) && value.length <= 8 && value.every(name => cadString(name, 256)) ? value : undefined;

function entity(row: Record<string, unknown>): PartitionEntity {
	return { sourceIndex: optionalIndex(row.sourceIndex), sourceOrdinal: optionalIndex(row.sourceOrdinal),
		sourceName: cadString(row.sourceName, 256) ? row.sourceName : undefined, region: cadString(row.region, 256) ? row.region : undefined,
		fragmentTag: optionalIndex(row.fragmentTag), fragmentCount: optionalIndex(row.fragmentCount), fragmentTags: optionalIndices(row.fragmentTags) };
}

function entities(value: unknown): PartitionEntity[] | undefined {
	if (!Array.isArray(value) || value.length > 8) return;
	const result = value.map(item => { const row = object(item); return row && entity(row); });
	return result.every(row => row !== undefined) ? result : undefined;
}

function issue(row: Record<string, unknown>): MeshPartitionIssue | undefined {
	if (!issueKinds.includes(row.kind as IssueKind)) return;
	const kind = row.kind as IssueKind;
	const owners = entities(row.owners);
	const ownerRegions = optionalNames(row.ownerRegions);
	const { ownerCount, ownerRegionCount } = row;
	if (kind === "ambiguous-ownership" && (!owners?.length || !ownerRegions?.length || !cadIndex(ownerCount) ||
		!cadIndex(ownerRegionCount) || ownerCount < owners.length || ownerRegionCount < ownerRegions.length || ownerCount < ownerRegionCount)) return;
	return { ...entity(row), kind, mappedSourceCount: optionalIndex(row.mappedSourceCount),
		missingFragmentCount: optionalIndex(row.missingFragmentCount), missingFragmentTags: optionalIndices(row.missingFragmentTags),
		survivingFragmentCount: optionalIndex(row.survivingFragmentCount), owners, ownerRegions,
		ownerCount: optionalIndex(ownerCount), ownerRegionCount: optionalIndex(ownerRegionCount),
		sourceVolumeMm3: optionalNumber(row.sourceVolumeMm3), partitionVolumeMm3: optionalNumber(row.partitionVolumeMm3),
		fragmentVolumeMm3: optionalNumber(row.fragmentVolumeMm3), relativeDifference: optionalNumber(row.relativeDifference),
		relativeTolerance: cadNumber(row.relativeTolerance) && row.relativeTolerance >= 0 ? row.relativeTolerance : undefined };
}

export function readMeshPartitionEvidence(value: unknown, input: { sha256: string; sizeBytes: number }): MeshPartitionEvidence | undefined {
	const r = object(value);
	if (!r || r.schemaVersion !== 1 || r.method !== "occt-volume-fragment-lineage" || r.volumeMeasurement !== "occ-default-integration" ||
		!cadDigest(r.inputSha256) || r.inputSha256 !== input.sha256 || r.inputSizeBytes !== input.sizeBytes ||
		(r.stage !== "source-volume" && r.stage !== "fragment-lineage") ||
		(r.sourceCount !== null && !cadIndex(r.sourceCount)) || (r.fragmentCount !== null && !cadIndex(r.fragmentCount)) ||
		!cadIndex(r.issueCount) || !r.issueCount || !cadIndex(r.omittedIssueCount) ||
		!Array.isArray(r.issues) || r.issues.length > 64 || r.issues.length + r.omittedIssueCount !== r.issueCount ||
		!Array.isArray(r.unmeasured) || r.unmeasured.length > 64) return;
	const categoryCounts: MeshPartitionEvidence["categoryCounts"] = {};
	const categories = object(r.categoryCounts);
	if (!categories) return;
	for (const [key, count] of Object.entries(categories)) {
		if (!issueKinds.includes(key as IssueKind) || !cadIndex(count) || !count) return;
		categoryCounts[key as IssueKind] = count;
	}
	if (Object.values(categoryCounts).reduce((sum, n) => sum + n, 0) !== r.issueCount) return;
	const issues: MeshPartitionIssue[] = [];
	for (const raw of r.issues) {
		const row = object(raw);
		const parsed = row && issue(row);
		if (!parsed) return;
		issues.push(parsed);
	}
	if (issueKinds.some(kind => issues.filter(row => row.kind === kind).length > (categoryCounts[kind] ?? 0))) return;
	const unmeasured: MeshPartitionEvidence["unmeasured"] = [];
	for (const raw of r.unmeasured) {
		const row = object(raw);
		const samples = entities(row?.samples);
		if (!row || !cadString(row.check, 100) || !cadString(row.reason, 400) || !cadIndex(row.count) || !samples ||
			!cadIndex(row.omittedSampleCount) || samples.length + row.omittedSampleCount !== row.count) return;
		unmeasured.push({ check: row.check, reason: row.reason, count: row.count, samples, omittedSampleCount: row.omittedSampleCount });
	}
	return { schemaVersion: 1, method: r.method, volumeMeasurement: r.volumeMeasurement, inputSha256: r.inputSha256,
		inputSizeBytes: input.sizeBytes, stage: r.stage, sourceCount: r.sourceCount, fragmentCount: r.fragmentCount,
		issueCount: r.issueCount, omittedIssueCount: r.omittedIssueCount, categoryCounts, issues, unmeasured };
}
