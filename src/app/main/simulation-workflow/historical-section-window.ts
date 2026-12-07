import { HistoricalSectionReader } from "../../../engine/foam/historical-section.ts";
import type { HistoricalSectionRequest, HistoricalSectionResponse, MeshPointMm, SectionAxis } from "../../shared/historical-section.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { caseInputsHash, digestPattern, type SimulationExecutionStore } from "./execution-store.ts";
import { historicalInputsMaxBytes, openHistoricalMesh } from "./historical-mesh-window.ts";

const coordinates: Record<SectionAxis, number> = { x: 0, y: 1, z: 2 };
const toleranceMm = 1e-7;

function validMm(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 10_000_000;
}

export function historicalSectionRequest(request: HistoricalSectionRequest): HistoricalSectionRequest {
	if (!request || typeof request !== "object" || typeof request.identity !== "string" || !digestPattern.test(request.identity) ||
		(request.axis !== "x" && request.axis !== "y" && request.axis !== "z") || !validMm(request.coordinateMm))
		throw new Error("Invalid historical mesh section or receipt identity.");
	const { identity, axis, coordinateMm } = request;
	const pointOnPlane = (point: unknown): MeshPointMm => {
		if (!Array.isArray(point) || point.length !== 3 || ![point[0], point[1], point[2]].every(validMm) ||
			Math.abs(point[coordinates[axis]] - coordinateMm) > toleranceMm)
			throw new Error("Both measurement endpoints must be finite millimetre coordinates on the displayed plane.");
		const result: MeshPointMm = [point[0], point[1], point[2]];
		result[coordinates[axis]] = coordinateMm;
		return result;
	};
	if (request.measure === undefined) return { identity, axis, coordinateMm };
	if (!request.measure || typeof request.measure !== "object") throw new Error("Invalid historical mesh measurement.");
	const fromMm = pointOnPlane(request.measure.fromMm);
	const toMm = pointOnPlane(request.measure.toMm);
	if (Math.hypot(...fromMm.map((value, i) => value - toMm[i])) <= toleranceMm)
		throw new Error("Choose two different measurement endpoints.");
	return { identity, axis, coordinateMm, measure: { fromMm, toMm } };
}

export async function loadHistoricalSectionWindow(reader: HistoricalSectionReader, store: SimulationExecutionStore, scope: WorkflowScope,
	runId: string, request: HistoricalSectionRequest, signal: AbortSignal): Promise<HistoricalSectionResponse> {
	const { identity, ...plane } = historicalSectionRequest(request);
	const saved = await openHistoricalMesh(store, scope, runId, signal);
	if (identity !== saved.identity) throw new Error("The section request belongs to a different historical mesh.");
	const response = await reader.read(saved, plane, signal, async displayedFiles => {
		if (await caseInputsHash(saved.caseDir, signal, { displayedFiles, maxBytes: historicalInputsMaxBytes }) !== saved.inputsHash)
			throw new Error("The sealed Case inputs differ from the run's accepted mesh evidence.");
	});
	await saved.verify();
	return { ...response, identity, scope, runId, axis: plane.axis, coordinateMm: plane.coordinateMm };
}
