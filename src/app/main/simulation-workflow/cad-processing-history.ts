import { lstatSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SimulationSpec } from "../../../spec/schema.ts";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";
import type { WorkflowModel } from "../../shared/workflow-draft.ts";
import type { CheckedMeshReference } from "../../shared/simulation-workflow.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";
import { geometryHistory } from "./cad-history-geometry.ts";
import { meshHistory, type MeshHistoryCache } from "./cad-history-mesh.ts";
import { repairHistory, RepairHistoryCache } from "./cad-history-repairs.ts";

function heatingAssignments(entries: CadProcessingEntry[], spec?: SimulationSpec, sourceSha256?: string): CadProcessingEntry[] {
	if (spec?.geometry.kind !== "cad" || !sourceSha256) return [];
	const file = spec.geometry.file;
	const assignments: CadProcessingEntry[] = [];
	for (const { id, where, condition } of spec.boundaries) {
		if (where.kind !== "cadPatch" || condition.kind !== "surfacePower") continue;
		const preview = entries.find(item => item.kind === "surface" && item.id === where.evidenceId &&
			item.evidence?.sha256 === where.evidenceSha256 && item.sourceFile === file && item.sourceSha256 === sourceSha256);
		if (!preview?.evidence) continue;
		assignments.push({ id: `heating-boundary:${id}:${preview.id}`, kind: "setup",
			title: "Heating surface assigned", detail: `Boundary ${id} uses the measured surface for ${Number(condition.powerW.toPrecision(8))} W of total power in the current setup.`,
			stepEffect: "unchanged", evidence: { ...preview.evidence, facts: [
				{ label: "Boundary", value: id }, { label: "Surface evidence", value: preview.id }, ...(preview.evidence.facts ?? []),
			] } });
	}
	return assignments;
}

export class CadProcessingHistory {
	private readonly repairCache = new RepairHistoryCache();
	private readonly meshCache: MeshHistoryCache = new Map();
	private entries: CadProcessingEntry[] = [];

	get records(): CadProcessingEntry[] { return this.entries; }

	refresh(projectDir: string, taskId: string, model: WorkflowModel | undefined, spec?: SimulationSpec,
		manager?: SessionManager, checkedMesh?: CheckedMeshReference, activeSha256?: string) {
		const geometry = geometryHistory(projectDir, taskId, manager);
		const repairs = repairHistory(projectDir, taskId, this.repairCache);
		const baseline: CadProcessingEntry[] = model ? [{ id: `selected-step:${model.attachmentId}:${model.sha256}`,
			kind: "source", title: "Selected STEP", detail: model.name, stepEffect: "source",
			modelFile: model.projectFile, modelSha256: model.sha256,
			evidence: { file: `.thermal/workflow-drafts/${taskId}.json`, facts: [
				{ label: "STEP SHA-256", value: model.sha256 }, { label: "Model file", value: model.projectFile },
			] } }] : [];
		const sources = geometry.flatMap<CadProcessingEntry>(entry => entry.kind === "revision" && entry.sourceFile &&
			/\.(step|stp)$/i.test(entry.sourceFile) && entry.sourceSha256 ? [{
				id: `source:${entry.sourceSha256}:${entry.sourceFile}`, kind: "source", title: "Source STEP for revision",
				detail: entry.sourceFile, stepEffect: "source", modelFile: entry.sourceFile,
				modelSha256: entry.sourceSha256, evidence: entry.evidence,
			}] : []);
		const meshSource = activeSha256 ?? model?.sha256;
		const items = [...heatingAssignments(geometry, spec, meshSource), ...geometry, ...repairs, ...sources,
			...(meshSource ? meshHistory(projectDir, taskId, meshSource, checkedMesh, this.meshCache) : [])];
		items.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
		const seen = new Set<string>();
		this.entries = [...baseline, ...items].filter(entry => {
			const key = entry.kind === "source" && entry.modelFile ? JSON.stringify([entry.modelFile, entry.modelSha256]) : entry.id;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		return this.entries;
	}

	/** Renderer selects a displayed entry by id. File names come only from validated task receipts. */
	evidenceFile(projectDir: string, id: string): string {
		const evidence = this.entries.find(entry => entry.id === id)?.evidence;
		const file = evidence?.file;
		if (!file || !/\.jsonl?$/i.test(basename(file)) || file.includes("\\") || file.split("/").some(part => !part || part === "." || part === ".."))
			throw new Error("This evidence is no longer available in the current task.");
		const path = join(realpathSync(projectDir), file);
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path) throw new Error("The selected evidence must be a local project file.");
		if (evidence.sha256 && readCadEvidence(realpathSync(projectDir), file, 8 * 1024 * 1024).hash !== evidence.sha256)
			throw new Error("The saved evidence changed. Refresh the history before opening it.");
		return path;
	}
}
