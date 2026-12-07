import { join } from "node:path";
import type { CaseMeta } from "../../../engine/analysis.ts";
import { inspectedSource, sameInspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { readHistoricalMeshPreview } from "../../../engine/foam/historical-mesh-preview.ts";
import type { MeshReport } from "../../../engine/types.ts";
import type { HistoricalMeshSelection, HistoricalMeshWindow } from "../../shared/model-window.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { importedCloudAuthority } from "./cloud-solve.ts";
import { caseInputsHash, digestPattern, jsonHash, readNativeJson, savedWorkflowRun, type ExecutionRecord, type SimulationExecutionStore } from "./execution-store.ts";

/** Historical evidence is independent of both the current draft and mutable solver outputs. */
export const historicalInputsMaxBytes = 2 * 1024 * 1024 * 1024;

function meshAccepted(mesh: MeshReport | undefined): mesh is MeshReport {
	if (mesh?.checkMeshPassed !== true || !Array.isArray(mesh.regions) || !mesh.regions.length ||
		!Array.isArray(mesh.problems) || mesh.problems.length || !Number.isSafeInteger(mesh.cells) || mesh.cells <= 0 ||
		mesh.regions.some(region => !region || typeof region.name !== "string" || !Number.isSafeInteger(region.cells) || region.cells <= 0))
		return false;
	const quality = mesh.quality;
	return !quality || quality.mode === "strict" && quality.passed === true && quality.exitCode === 0 &&
		Array.isArray(quality.regions) && quality.regions.length === mesh.regions.length && mesh.regions.every(region =>
			quality.regions.some(row => row?.name === region.name && row.status === "passed" &&
				(row.cells === undefined || row.cells === region.cells)));
}

function historicalRun(record: ExecutionRecord | undefined): record is ExecutionRecord & {
	runId: string; inputsHash: string; caseHash: string; meshHash: string; savedRunHash: string; mesh: MeshReport;
} {
	return !!(record?.runId && record.savedRunHash && record.caseHash && record.meshHash && record.inputsHash &&
		["verified", "failed", "uncertain"].includes(record.stage) && meshAccepted(record.mesh));
}

function receiptIdentity(record: ExecutionRecord): string {
	// A missing runtime can change the reconciliation stage or message. The original seals still identify the same mesh.
	return jsonHash([record.attemptId, record.caseName, record.runId, record.fingerprint, record.specHash,
		record.savedRunHash, record.caseHash, record.meshHash, record.inputsHash, record.sourceSha256, record.importedCloud, record.mesh]);
}

export function listHistoricalMeshRunIds(store: SimulationExecutionStore): string[] {
	const current = store.read();
	const records = store.archivedRuns().filter(record => record.attemptId !== current?.attemptId);
	if (current) records.push(current);
	return records.filter(historicalRun).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(record => record.runId);
}

export async function openHistoricalMesh(store: SimulationExecutionStore, scope: WorkflowScope, runId: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	if (scope.taskId !== store.taskId) throw new Error("This saved mesh belongs to a different task.");
	const record = store.readRun(runId);
	if (!historicalRun(record)) throw new Error("No saved run and accepted mesh receipt match this run in the current task.");
	const caseDir = store.caseDir(record);
	const verifyReceipts = () => {
		const saved = savedWorkflowRun(caseDir, record);
		if (!saved || saved.runId !== runId || record.stage === "verified" && saved.state !== "converged")
			throw new Error("The saved result is unavailable or belongs to a different run.");
		if (!(record.importedCloud ? importedCloudAuthority(caseDir, record) : store.hasClaim(record)))
			throw new Error("No saved solver start or cloud import links this run to the accepted Case.");
		const caseFile = readNativeJson(join(caseDir, ".thermal", "case.json"));
		const meshFile = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
		const meta = caseFile.value as CaseMeta & { receivedCover?: { stepSha256: string } };
		if (caseFile.hash !== record.caseHash || meshFile.hash !== record.meshHash ||
			!meta?.spec?.geometry || jsonHash(meta.spec) !== record.specHash || jsonHash(meshFile.value) !== jsonHash(record.mesh))
			throw new Error("The saved Case or mesh acceptance report differs from the run receipt.");
		return meta;
	};
	const meta = verifyReceipts();
	const geometry = meta.spec.geometry;
	const coverSha = meta.receivedCover?.stepSha256;
	const sourceSha = record.sourceSha256 ?? coverSha;
	if ((sourceSha !== undefined && !digestPattern.test(sourceSha)) || (coverSha !== undefined && coverSha !== sourceSha))
		throw new Error("The geometry identity differs between the saved Case and run receipt.");
	const historySource: HistoricalMeshWindow["source"] = geometry.kind === "cad"
		? { kind: geometry.format, file: geometry.file }
		: { kind: geometry.kind };
	const step = geometry.kind === "cad" && geometry.format === "step" && sourceSha !== undefined ? geometry.file : undefined;
	if (sourceSha && !step) throw new Error("The saved STEP digest has no matching geometry source.");
	const source = step ? await inspectedSource(projectStepFile(store.projectDir, step), signal) : undefined;
	if (source && source.sha256 !== sourceSha) throw new Error("The historical STEP changed after mesh verification.");
	if (source) historySource.sha256 = source.sha256;

	const receiptHash = receiptIdentity(record);
	const verify = async () => {
		if (source && step && !sameInspectedSource(source, await inspectedSource(projectStepFile(store.projectDir, step), signal)))
			throw new Error("The historical STEP changed during mesh preview.");
		verifyReceipts();
		const latest = store.readRun(runId);
		if (!historicalRun(latest) || receiptIdentity(latest) !== receiptHash)
			throw new Error("The saved workflow run changed during mesh preview.");
		signal?.throwIfAborted();
	};
	return { caseDir, caseId: record.caseName, report: record.mesh, inputsHash: record.inputsHash, source: historySource,
		identity: jsonHash([scope, runId, receiptHash]), verify };
}

export async function loadHistoricalMeshWindow(store: SimulationExecutionStore, scope: WorkflowScope, runId: string,
	signal?: AbortSignal, selection?: HistoricalMeshSelection): Promise<HistoricalMeshWindow> {
	const saved = await openHistoricalMesh(store, scope, runId, signal);
	const displayedFiles = new Map<string, string>();
	const result = await readHistoricalMeshPreview(saved.caseDir, saved.report, signal, displayedFiles, selection);
	if (!result.regions) throw new Error(result.unavailable ?? "The historical Case has no verified polyMesh inventory.");
	if (displayedFiles.size !== saved.report.regions.length * 5)
		throw new Error("The historical mesh reader did not verify every region's native polyMesh files.");
	if (await caseInputsHash(saved.caseDir, signal, { displayedFiles, maxBytes: historicalInputsMaxBytes }) !== saved.inputsHash)
		throw new Error("The sealed Case inputs differ from the run's accepted mesh evidence.");
	await saved.verify();
	return { scope, runId, caseId: saved.caseId, source: saved.source, mesh: { ...result, identity: saved.identity } };
}
