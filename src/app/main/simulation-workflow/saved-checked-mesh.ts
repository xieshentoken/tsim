import { join } from "node:path";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import type { MeshReport } from "../../../engine/types.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import type { CheckedMeshReference } from "../../shared/simulation-workflow.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import { caseInputsHash, digestPattern, jsonHash, readNativeJson } from "./execution-store.ts";

interface SavedMeshReference {
	version: 1;
	taskId: string;
	caseId: string;
	previousAttemptId: string;
	draftRevision: number;
	stepSha256: string;
	inputsSha256: string;
}

/** A mesh-only reference for a task. Never becomes a native solver start receipt. */
export async function readSavedCheckedMesh(projectDir: string, taskId: string, execution: SimulationExecutionReceipt | undefined,
	spec: SimulationSpec | undefined, revision: number, stepSha256?: string,
	preview?: Parameters<typeof caseInputsHash>[2]): Promise<CheckedMeshReference | undefined> {
	if (execution?.stage !== "failed" || execution.run || !execution.meshFailure || spec?.geometry.kind !== "cad" || spec.geometry.format !== "step") return;
	try {
		const path = join(projectDir, ".thermal", "simulation-workflow", taskId, "checked-mesh.json");
		const row = readNativeJson(path).value as SavedMeshReference;
		if (row?.version !== 1 || row.taskId !== taskId || row.draftRevision !== revision || row.previousAttemptId !== execution.attemptId ||
			!row.stepSha256 || row.stepSha256 !== stepSha256 || !digestPattern.test(row.inputsSha256) ||
			typeof row.caseId !== "string" || !/^[\w-]{1,128}$/.test(row.caseId)) return;
		const caseDir = join(projectDir, "cases", row.caseId);
		const meta = readNativeJson(join(caseDir, ".thermal", "case.json")).value as { spec: SimulationSpec };
		if (jsonHash(meta.spec) !== jsonHash(spec)) return;
		const mesh = readNativeJson(join(caseDir, ".thermal", "mesh.json")).value as MeshReport;
		const quality = mesh.quality;
		if (mesh.checkMeshPassed !== true || mesh.problems.length || quality?.mode !== "strict" || quality.passed !== true ||
			quality.exitCode !== 0 || !quality.regions.length || quality.regions.some(region => region.status !== "passed") ||
			!Number.isSafeInteger(mesh.cells) || mesh.cells <= 0 || mesh.cells > spec.mesh.maxCells) return;
		const step = await inspectedSource(projectStepFile(projectDir, spec.geometry.file));
		if (step.sha256 !== row.stepSha256 || await caseInputsHash(caseDir, undefined, preview) !== row.inputsSha256) return;
		return { caseId: row.caseId, cells: mesh.cells, regions: quality.regions.map(region => region.name) };
	} catch {
		// Missing, stale or modified evidence must not supersede the native attempt.
		return;
	}
}
