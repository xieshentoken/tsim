import { cadDigest, cadEvidenceId, type CadValidityResult } from "./cad-validity.ts";
import type { GeometryProbeResult, GeometrySource } from "./diagnostics.ts";
import type { ReconstructionJob } from "./reconstruction.ts";

type WorkloadSource = Pick<GeometrySource, "sizeBytes"> & Partial<Pick<GeometrySource, "sha256">>;
export type ReconstructionWorkload = Pick<ReconstructionJob, "bodyIndices" | "protection"> &
	Partial<Pick<ReconstructionJob, "sourceSha256" | "cadValidityEvidenceId" | "geometryProbeEvidenceId" | "evidenceHashes">> & {
	cadValidityEvidence: Pick<CadValidityResult, "assemblyBodyCount"> & {
		evidenceId?: string;
		source: WorkloadSource;
		bodies: Array<Pick<CadValidityResult["bodies"][number], "bodyIndex" | "faceCount" | "edgeCount">>;
	};
	geometryProbeEvidence?: Pick<GeometryProbeResult, "source" | "totals" | "bodies"> & { evidenceId: string };
};

const LEGACY_MINIMUM_MS = 15 * 60_000;
const LEGACY_MAXIMUM_MS = 60 * 60_000;
const POSTCUT_MAXIMUM_MS = 4 * LEGACY_MAXIMUM_MS;

function hasBoundPostcutWork(work: ReconstructionWorkload): boolean {
	const { sourceSha256, cadValidityEvidenceId, geometryProbeEvidenceId, evidenceHashes,
		cadValidityEvidence: diagnosis, geometryProbeEvidence: probe, bodyIndices, protection } = work;
	// The worker has already validated the operation and the project has read these
	// immutable evidence records. An older or incomplete workload keeps its old budget.
	const naturalCut = protection?.naturalInterfaces?.some(row => row.bodyIndices.every(index => bodyIndices.includes(index)) &&
		row.charts.some(chart => chart.rays.some(ray => ray.sign === "overlap")));
	return naturalCut === true && cadDigest(sourceSha256) && cadDigest(evidenceHashes?.validity) && cadDigest(evidenceHashes?.probe) &&
		cadEvidenceId(cadValidityEvidenceId) && diagnosis.evidenceId === cadValidityEvidenceId &&
		cadEvidenceId(geometryProbeEvidenceId) && probe?.evidenceId === geometryProbeEvidenceId &&
		diagnosis.source.sha256 === sourceSha256 && probe.source.sha256 === sourceSha256 &&
		probe.source.sizeBytes === diagnosis.source.sizeBytes && probe.totals.bodies === diagnosis.assemblyBodyCount &&
		bodyIndices.every(index => diagnosis.bodies.some(body => body.bodyIndex === index) && probe.bodies.some(body => body.index === index));
}

export function reconstructionBudget(work: ReconstructionWorkload): { fallbackMs: number; maximumMs: number } {
	const { bodyIndices, cadValidityEvidence: { bodies, assemblyBodyCount, source }, protection } = work;
	const selected = new Set(bodyIndices);
	const boundaries = bodies.reduce((sum, body) => sum + (selected.has(body.bodyIndex) ? body.faceCount + body.edgeCount : 0), 0);
	const directionalGroups = [...protection?.gaps ?? [], ...protection?.referenceGaps ?? [], ...protection?.overlapWindows ?? [],
		...(protection?.naturalInterfaces ?? []).flatMap(row => row.charts)];
	const junctions = (protection?.referenceGaps ?? []).reduce(
		(sum, group) => sum + (group.junction ? group.junction.nearZero ? 4 : 3 : 0), 0);
	const observations = directionalGroups.reduce((sum, group) => sum + group.rays.length, protection?.occupancy?.length ?? 0) + junctions;
	const estimated = boundaries * 400 + assemblyBodyCount * 750 + Math.ceil(source.sizeBytes / (2 * 1024 ** 2)) * 1000 + observations * 1000;
	// Two measured private qualification passes, across about 5,000 selected
	// faces and edges, each ran past one hour. Reserve about two additional
	// hours at that scale for the post-cut exchange and verification.
	const postcut = hasBoundPostcutWork(work) ? boundaries * 1450 : 0;
	const fallbackMs = Math.max(LEGACY_MINIMUM_MS, estimated + postcut);
	return { fallbackMs, maximumMs: postcut > 0 && fallbackMs > LEGACY_MAXIMUM_MS ? POSTCUT_MAXIMUM_MS : LEGACY_MAXIMUM_MS };
}
