import type { InspectedBody } from "./inspection-result.ts";
import type { MeshPartitionEvidence } from "./mesh-partition-evidence.ts";

type Point = [number, number, number];
export interface PartitionBodyGuidance {
	sourceIndex: number; region: string; cadName: string;
	sourceVolumeMm3: number; partitionVolumeMm3: number; volumeDifferenceMm3: number; relativeDifference: number;
	bodyBoundsMm: { minMm: Point; maxMm: Point };
	neighbours: Array<{ sourceIndex: number; cadName: string; region?: string;
		boundsMm: { minMm: Point; maxMm: Point }; windows: Array<{ minMm: Point; maxMm: Point }>;
		omittedWindowCount: number;
		basis: "source-body-bounding-box-intersection" }>;
}

/** Recommend bounded inspection windows, without claiming box overlap proves CAD contact. */
export function partitionFailureGuidance(evidence: MeshPartitionEvidence, bodies: InspectedBody[], assignments: Array<{ index: number; region: string }> = []): PartitionBodyGuidance[] {
	const regions = new Map(assignments.map(row => [row.index, row.region]));
	const result: PartitionBodyGuidance[] = [];
	for (const issue of evidence.issues) {
		if (issue.kind !== "source-volume-changed" || issue.sourceIndex === undefined || issue.sourceVolumeMm3 === undefined || issue.partitionVolumeMm3 === undefined) continue;
		const body = bodies.find(row => row.index === issue.sourceIndex);
		if (!body || (issue.sourceName && issue.sourceName !== body.cadName) || !issue.region || !Number.isFinite(issue.sourceVolumeMm3) || !Number.isFinite(issue.partitionVolumeMm3) || issue.sourceVolumeMm3 <= 0) continue;
		const neighbours: PartitionBodyGuidance["neighbours"] = [];
		for (const other of bodies) {
			if (other.index === body.index) continue;
			const minMm = body.minMm.map((value, axis) => Math.max(value, other.minMm[axis])) as Point;
			const maxMm = body.maxMm.map((value, axis) => Math.min(value, other.maxMm[axis])) as Point;
			if (minMm.some((value, axis) => value > maxMm[axis])) continue;
			// 48 mm interiors plus a 1 mm margin stay inside the local CAD tool's
			// existing 50 mm window limit. These are alternative inspection scopes.
			const counts = minMm.map((value, axis) => Math.max(1, Math.ceil((maxMm[axis]-value)/48)));
			const windows: Array<{ minMm: Point; maxMm: Point }> = [];
			outer: for (let x = 0; x < counts[0]; x++) for (let y = 0; y < counts[1]; y++) for (let z = 0; z < counts[2]; z++) {
				if (windows.length >= 96) break outer;
				const offset = [x,y,z];
				windows.push({ minMm: minMm.map((value, axis) => value + offset[axis]*(maxMm[axis]-value)/counts[axis]-1) as Point,
					maxMm: minMm.map((value, axis) => value + (offset[axis]+1)*(maxMm[axis]-value)/counts[axis]+1) as Point });
			}
			neighbours.push({ sourceIndex: other.index, cadName: other.cadName, region: regions.get(other.index), boundsMm: { minMm, maxMm }, windows, omittedWindowCount: counts.reduce((product,n)=>product*n,1)-windows.length, basis: "source-body-bounding-box-intersection" });
		}
		result.push({ sourceIndex: body.index, region: issue.region, cadName: body.cadName,
			sourceVolumeMm3: issue.sourceVolumeMm3, partitionVolumeMm3: issue.partitionVolumeMm3,
			volumeDifferenceMm3: issue.partitionVolumeMm3-issue.sourceVolumeMm3,
			relativeDifference: (issue.partitionVolumeMm3-issue.sourceVolumeMm3)/issue.sourceVolumeMm3,
			bodyBoundsMm: { minMm: body.minMm, maxMm: body.maxMm }, neighbours });
	}
	return result.sort((a,b) => Math.abs(b.relativeDifference)-Math.abs(a.relativeDifference));
}
