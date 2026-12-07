import { memoryGB } from "../../engine/estimate.ts";

export interface LocalCloudCapacity {
	availableRamBytes?: number;
	freeDiskBytes?: number;
	observedAt: string;
}

export interface CloudCapacityInput {
	cells?: number;
	cellBasis?: "accepted" | "estimated";
	rectilinear?: boolean;
	cores?: number;
	local?: LocalCloudCapacity;
	targetMemoryGiB?: number;
	requestedMemoryGiB?: number;
	inputBytes?: number;
	fullResultBytes?: number;
	previewPoints?: number;
}

export interface CloudCapacityStage {
	id: "local-mesh" | "remote-solve" | "local-view";
	title: string;
	verdict: "exceeds" | "within-estimate" | "unknown";
	details: string[];
}

export interface CloudCapacityAssessment { stages: CloudCapacityStage[] }

const GIB = 2 ** 30;
const count = (n: number | undefined): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const bytes = (n: number | undefined): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const positive = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
function size(n: number): string {
	return n < 2 ** 20 ? `${Math.ceil(n / 1024)} KiB`
		: n < GIB ? `${(n / 2 ** 20).toFixed(1)} MiB` : `${(n / GIB).toFixed(2)} GiB`;
}

/** Solver convention uses decimal GB. The blockMesh estimate adds a fixed allowance and a per-cell working set. */
export function estimateCloudJobMemoryGiB(kind: "mesh" | "solve", cells: number, cores: number): number {
	const decimalGB = kind === "mesh" ? 0.5 + cells * 2e-6 : memoryGB(cells, cores);
	return Math.ceil(decimalGB * 1e9 / GIB * 100) / 100;
}

function assessMesh(input: CloudCapacityInput): CloudCapacityStage {
	const stage: CloudCapacityStage = { id: "local-mesh", title: "Local meshing", verdict: "unknown", details: [] };
	if (input.cellBasis === "accepted" && count(input.cells)) {
		stage.verdict = "within-estimate";
		stage.details.push(`Reuse the accepted ${input.cells.toLocaleString("en")} cells. No local remeshing is needed for this solve.`);
		return stage;
	}
	if (count(input.cells) && input.rectilinear) {
		const expected = estimateCloudJobMemoryGiB("mesh", input.cells, 1);
		stage.details.push(`Box grid estimate for ${input.cells.toLocaleString("en")} cells: ${expected.toFixed(2)} GiB. This working-set heuristic includes 0.5 GB fixed plus 2 kB per cell.`);
		if (bytes(input.local?.availableRamBytes)) stage.verdict = expected * GIB > input.local.availableRamBytes ? "exceeds" : "within-estimate";
	} else if (count(input.cells)) {
		// Closed 3D polyhedra have at least four face incidences/cell. A face has at most two
		// owners and at least three point labels. Count just face vertices + one owner label/face.
		const minimum = input.cells * 2 * (3 + 1) * 4;
		stage.details.push(`At ${input.cells.toLocaleString("en")} estimated cells, face connectivity alone needs at least ${size(minimum)} with 32-bit labels. Points, intermediate meshes and checks need additional memory.`);
		if (bytes(input.local?.availableRamBytes) && minimum > input.local.availableRamBytes) stage.verdict = "exceeds";
	} else stage.details.push("Select a mesh resolution to estimate its cell count.");
	stage.details.push("The peak for CAD preparation and mesh generation is unknown.");
	if (bytes(input.local?.availableRamBytes)) stage.details.push(`Unused local RAM at the last check: ${size(input.local.availableRamBytes)}. Reclaimable memory is excluded.`);
	return stage;
}

function assessSolve(input: CloudCapacityInput): CloudCapacityStage {
	const stage: CloudCapacityStage = { id: "remote-solve", title: "Remote solver", verdict: "unknown", details: [] };
	if (!count(input.cells) || !count(input.cores)) {
		stage.details.push("Select a mesh and CPU count to estimate solver memory.");
		return stage;
	}
	const required = estimateCloudJobMemoryGiB("solve", input.cells, input.cores);
	stage.details.push(`Estimated OpenFOAM memory: ${required.toFixed(2)} GiB for ${input.cores} CPU process(es). Mesh generation and reconstruction have separate peaks.`);
	const target = input.targetMemoryGiB, request = input.requestedMemoryGiB;
	if (positive(target)) stage.details.push(`Target capacity at connection: ${target} GiB.`);
	else stage.details.push("Connect the intended runtime to check its capacity.");
	if (positive(request)) stage.details.push(`Requested allocation: ${request} GiB.`);
	if ((positive(target) && required > target) || (positive(request) && required > request)) stage.verdict = "exceeds";
	else if (positive(target) && positive(request)) stage.verdict = request > target ? "exceeds" : "within-estimate";
	if (bytes(input.inputBytes)) stage.details.push(`Frozen input for upload: ${size(input.inputBytes)}.`);
	return stage;
}

function assessView(input: CloudCapacityInput): CloudCapacityStage {
	const stage: CloudCapacityStage = { id: "local-view", title: "Local result viewing", verdict: "unknown", details: [] };
	if (count(input.previewPoints)) stage.details.push(`The preview contains ${input.previewPoints.toLocaleString("en")} sampled temperatures. It can be opened independently of the full fields.`);
	else stage.details.push("A bounded temperature preview can be viewed before downloading full fields.");
	const disk = input.local?.freeDiskBytes;
	if (bytes(disk)) stage.details.push(`Available on the local project volume: ${size(disk)}.`);
	if (count(input.fullResultBytes)) {
		stage.details.push(`Full return payload: ${size(input.fullResultBytes)}. Chunk cache, assembly and the imported Case can require additional disk space.`);
		if (bytes(disk) && input.fullResultBytes > disk) stage.verdict = "exceeds";
	} else stage.details.push("Full download size becomes available from the remote result.");
	stage.details.push("Full-field rendering also needs CPU and graphics memory. Its peak has not been measured for this Case.");
	return stage;
}

/** Independent estimates. An unknown peak never becomes a capacity approval. */
export function assessCloudCapacity(input: CloudCapacityInput): CloudCapacityAssessment {
	return { stages: [assessMesh(input), assessSolve(input), assessView(input)] };
}
