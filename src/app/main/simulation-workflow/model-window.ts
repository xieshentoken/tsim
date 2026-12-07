import { join } from "node:path";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { meshPreviewEvidenceHash } from "../../../engine/foam/mesh-preview-evidence.ts";
import { meshWindowProblems, readPolyMeshPreview } from "../../../engine/foam/mesh-preview.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import type { AnalysisWorkflowReceipt } from "../../shared/analysis-workflow.ts";
import type { CloudResidentMesh } from "../../shared/cloud-job.ts";
import type { GuidedRepairView } from "../../shared/guided-repair.ts";
import type { CadProblem, CurrentMeshWindowPayload, HistoricalMeshSelection, MeshWindowSummary, ModelWindowSource } from "../../shared/model-window.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { caseInputsHash, jsonHash, readNativeJson, type ExecutionRecord } from "./execution-store.ts";
import { hasStrictMesh, readStrictWorkflowMesh } from "./viewport-artifact.ts";
import type { HistoricalMeshValidationCache } from "../../../engine/foam/historical-mesh-preview.ts";

export function modelWindowCad(source: ModelWindowSource, guided?: GuidedRepairView, analysis?: AnalysisWorkflowReceipt): CadProblem[] {
	if (guided?.sourceFile === source.file && guided.sourceSha256 === source.sha256) {
		if (guided.inspectionProblems?.length) return guided.inspectionProblems;
		if (guided.pairs.length) return guided.pairs.slice(0, 24).map(pair => ({ id: pair.id, bodyIndices: [pair.a.index, pair.b.index],
			message: `${pair.a.cadName} ↔ ${pair.b.cadName} · ${pair.volumeMm3.toPrecision(6)} mm³ overlap`, detail: "Source-bound native body pair" }));
		if (guided.status === "blocked") return [{ id: "guided-inspection", message: guided.message, detail: (guided.diagnosticDetail ?? "The saved check has no verified location.").slice(0, 600) }];
	}
	if (analysis && !["stale", "checking", "cancelled"].includes(analysis.stage) && analysis.basis.sourceFile === source.file &&
		analysis.basis.sourceSha256 === source.sha256 && analysis.basis.draftRevision === source.revision)
		return analysis.findings.filter(row => row.area === "geometry" && row.severity !== "info").slice(0, 24).map(row => ({
			id: row.id, message: row.message, bodyIndices: row.location?.bodyIndices,
			detail: row.location?.bodyIndices ? row.location.detail
				: typeof row.evidence?.detail === "string" ? row.evidence.detail : "The saved finding has no verified location.",
		}));
	return [];
}

export function meshWindowSummary(scope: WorkflowScope, source: ModelWindowSource, setup: { hash: string; spec: SimulationSpec } | undefined,
	record: ExecutionRecord | undefined, remotePending: boolean, remote?: CloudResidentMesh, receivingMesh = false): MeshWindowSummary {
	const fingerprint = setup?.hash;
	const identity = jsonHash([scope, source, fingerprint, record?.attemptId, record?.stage, record?.updatedAt, record?.meshHash, record?.meshPreviewHash,
		remotePending, remote?.receiptSha256, receivingMesh]);
	if (remotePending && remote && remote.specHash === fingerprint && remote.revision === source.revision)
		return { identity, status: "remote", cells: remote.cells, target: remote.targetLabel, check: "passed",
			message: "The checked polyMesh is retained on the remote runtime. The local receipt contains the cell count and check status." };
	if (remotePending || receivingMesh) return { identity, status: "preparing", message: "The current mesh operation has not published a local mesh." };
	if (!record) return { identity, status: "unmeshed", message: "The current task has no mesh attempt." };
	if (!setup || record.fingerprint !== fingerprint || record.specHash !== jsonHash(setup.spec) || setup.spec.geometry.kind !== "cad" ||
		setup.spec.geometry.file !== source.file || record.meshFailure?.sourceSha256 && record.meshFailure.sourceSha256 !== source.sha256)
		return { identity, status: "stale", message: "No saved mesh matches this STEP revision and setup." };
	const { attemptId, caseName, stage, meshFailure, mesh: report } = record;
	if (stage === "preparing") return { identity, attemptId, status: "preparing", message: "Mesh preparation is in progress." };
	if (record.runId || record.importedCloud || !["mesh_ready", "failed"].includes(stage))
		return { identity, attemptId, status: "no-grid", message: "The current execution is past mesh review." };
	const problems = meshWindowProblems(meshFailure, report);
	const quality = report?.quality;
	const check = quality ? (quality.passed ? "passed" : quality.regions.some(row => row.status === "failed") ? "failed" : "incomplete")
		: report?.regions.length ? (report.checkMeshPassed ? "standard" : "standard-failed") : undefined;
	const caseId = meshFailure?.caseDirectory === `cases/${caseName}` || record.caseHash ? caseName : undefined;
	if (stage === "failed" && report?.regions.length && !record.meshPreviewHash)
		return { identity, attemptId, caseId, status: "no-grid", check, problems: problems.map(row => ({ ...row,
			detail: `Saved historical evidence · ${row.detail}` })),
			message: "No bounded, sealed polyMesh is available for this failed attempt. Saved diagnostic ranges retain their original precision." };
	if (!caseId || !report?.regions.length)
		return { identity, attemptId, caseId, status: "no-grid", check, problems,
			message: (stage === "failed" ? `Final polyMesh unavailable. ${record.message}` : "Final polyMesh unavailable.").slice(0, 700) };
	return { identity, attemptId, caseId, status: "local", cells: quality?.regions.every(row => row.cells !== undefined) ? report.cells : undefined,
		check, problems, message: stage === "failed" ? record.message.slice(0, 700) : "The current Case has a saved OpenFOAM mesh." };
}

export async function loadModelWindowMesh(projectDir: string, source: ModelWindowSource, summary: MeshWindowSummary, record: ExecutionRecord,
	signal?: AbortSignal, selection?: HistoricalMeshSelection, validationCache?: HistoricalMeshValidationCache): Promise<CurrentMeshWindowPayload> {
	if (summary.status !== "local" || summary.attemptId !== record.attemptId || summary.caseId !== record.caseName || !record.mesh)
		throw new Error("The mesh request no longer matches a local Case in this task.");
	const verifyStep = async () => {
		if ((await inspectedSource(projectStepFile(projectDir, source.file), signal)).sha256 !== source.sha256)
			throw new Error("The STEP changed since this mesh attempt was recorded.");
	};
	const caseDir = join(projectDir, "cases", record.caseName);
	const verifyReceipts = () => {
		const meta = readNativeJson(join(caseDir, ".thermal", "case.json"));
		const mesh = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
		if (!record.caseHash || meta.hash !== record.caseHash || jsonHash((meta.value as { spec: unknown }).spec) !== record.specHash ||
			record.meshHash && mesh.hash !== record.meshHash || jsonHash(mesh.value) !== jsonHash(record.mesh))
			throw new Error("The saved Case or mesh report no longer matches the current attempt.");
	};
	const displayedFiles = new Map<string, string>();
	const verifyFailedMesh = async () => {
		if (record.stage === "failed" && (!record.meshPreviewHash ||
			await meshPreviewEvidenceHash(caseDir, record.mesh!, signal, displayedFiles) !== record.meshPreviewHash))
			throw new Error("The failed Case topology or diagnostic labels changed after mesh checking.");
	};
	await verifyStep();
	verifyReceipts();
	await verifyFailedMesh();
	if (record.stage === "mesh_ready" && hasStrictMesh(record.mesh)) {
		if (!record.meshHash || !record.inputsHash) throw new Error("The strict mesh is missing its original Case seals.");
		const native = await readStrictWorkflowMesh(caseDir, signal ?? new AbortController().signal,
			{ mesh: record.mesh, meshHash: record.meshHash }, selection, validationCache);
		if (await caseInputsHash(caseDir, signal, native.verification) !== record.inputsHash)
			throw new Error("The saved Case inputs changed after mesh verification.");
		verifyReceipts();
		await verifyStep();
		return { ...native.preview, topology: native.topology, identity: summary.identity };
	}
	if (selection !== undefined) throw new Error("Region and patch viewing requires a currently accepted strict mesh.");
	const result = await readPolyMeshPreview(caseDir, record.mesh, record.meshFailure, signal, displayedFiles);
	if (result.bundle && record.stage === "mesh_ready" && (!record.inputsHash || await caseInputsHash(caseDir, signal, { displayedFiles, maxBytes: 256 * 1024 * 1024 }) !== record.inputsHash))
		throw new Error("The saved Case inputs changed after mesh verification.");
	verifyReceipts();
	await verifyFailedMesh();
	await verifyStep();
	return { identity: summary.identity, ...result };
}
