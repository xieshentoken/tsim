import type { MeshReport } from "../../../engine/types.ts";
import { readHistoricalMeshPreview, type HistoricalMeshValidationCache } from "../../../engine/foam/historical-mesh-preview.ts";
import { readNativeJson, jsonHash } from "./execution-store.ts";
import { historicalInputsMaxBytes } from "./historical-mesh-window.ts";
import { join } from "node:path";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import type { CheckedMeshReference, WorkflowViewportArtifact } from "../../shared/simulation-workflow.ts";
import type { HistoricalMeshSelection } from "../../shared/model-window.ts";

export function hasStrictMesh(mesh: MeshReport | undefined): mesh is MeshReport {
	const quality = mesh?.quality;
	return !!mesh?.checkMeshPassed && !mesh.problems.length && quality?.mode === "strict" &&
		quality.passed && quality.exitCode === 0 && !!quality.regions.length &&
		quality.regions.every(region => region.status === "passed");
}

export function viewportArtifact(fingerprint: string | undefined, execution: SimulationExecutionReceipt | undefined,
	checkedMesh?: CheckedMeshReference): WorkflowViewportArtifact | undefined {
	if (!execution || !fingerprint) return;
	const { stage, attemptId, run, mesh, verification, metrics } = execution;
	if (checkedMesh && stage === "failed" && !run)
		return { kind: "checked-mesh", attemptId, fingerprint, caseId: checkedMesh.caseId };
	if (execution.fingerprint !== fingerprint) return;
	if (stage === "mesh_ready" && hasStrictMesh(mesh)) return { kind: "mesh", attemptId, fingerprint };
	if (stage === "verified" && run?.state === "converged" && verification?.some(check => check.status === "pass" || check.status === "warning") &&
		!verification.some(check => check.status === "fail") && metrics?.length && metrics.every(metric => Number.isFinite(metric.value)))
		return { kind: "result", attemptId, fingerprint, runId: run.runId };
}

/** Stream the indexed native surface, retaining the digests of the exact files displayed. */
export async function readStrictWorkflowMesh(caseDir: string, signal: AbortSignal, sealed?: { mesh: MeshReport; meshHash: string },
	selection?: HistoricalMeshSelection, validationCache?: HistoricalMeshValidationCache) {
	const report = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
	const mesh = report.value as MeshReport;
	if (!hasStrictMesh(mesh) || sealed && (report.hash !== sealed.meshHash || jsonHash(mesh) !== jsonHash(sealed.mesh)))
		throw new Error("The actual mesh report differs from the accepted strict check.");
	const displayedFiles = new Map<string, string>();
	const preview = await readHistoricalMeshPreview(caseDir, mesh, signal, displayedFiles, selection, { validationCache });
	if (!preview.regions?.length || !preview.cells)
		throw new Error(preview.unavailable ?? "The verified polyMesh could not be displayed.");
	if (displayedFiles.size !== mesh.regions.length * 5) throw new Error("The preview did not verify all native mesh files.");
	const { topology, ...metadata } = preview;
	return { topology, cells: preview.cells, preview: metadata, verification: { displayedFiles, maxBytes: historicalInputsMaxBytes } };
}
