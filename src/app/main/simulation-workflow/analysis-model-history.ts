import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { ProjectState } from "../../../agent/project-state.ts";
import { isRunId, jsonHash, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import type { PreviousAnalysisModel } from "../../shared/simulation-workflow.ts";
import type { SimulationWorkflowDraft } from "../../shared/workflow-draft.ts";

const receiptNames = ["engineer-setup.json", "mode-intent.json", "analysis.json", "case-preparation.json", "checked-mesh.json", "execution.json"] as const;

export class AnalysisModelHistory {
	private readonly folder: string;
	private readonly state: ProjectState;
	private readonly taskId: string;

	constructor(state: ProjectState, taskId: string) {
		this.state = state;
		this.taskId = taskId;
		this.folder = `.thermal/simulation-workflow/${taskId}`;
	}

	record(draft: SimulationWorkflowDraft, adopted?: { file: string; sha256: string }) {
		const model = draft.model;
		if (!model) return;
		const file = adopted?.file ?? model.projectFile;
		const sha256 = adopted?.sha256 ?? model.sha256;
		const root = this.state.projectDir;
		const receipts = Object.fromEntries(receiptNames.flatMap(name => {
			const path = join(root, this.folder, name);
			return existsSync(path) ? [[name, readNativeJson(path).value]] : [];
		}));
		const execution = receipts["execution.json"] as { specHash?: string; sourceSha256?: string; caseName?: string; runId?: string } | undefined;
		const checked = receipts["checked-mesh.json"] as { caseId?: string; stepSha256?: string } | undefined;
		const specHash = this.state.hash();
		const fromExecution = execution && (execution.sourceSha256 === sha256 || execution.specHash === specHash);
		const runId = fromExecution && execution.caseName && isRunId(execution.caseName, execution.runId) ? execution.runId
			: this.state.lastRun?.specHash === specHash ? this.state.lastRun.runId : undefined;
		const caseId = checked?.stepSha256 === sha256 ? checked.caseId
			: fromExecution ? execution.caseName : undefined;
		const identity = jsonHash([draft.revision, file, sha256, specHash, receipts]);
		const key = `historical-analysis-${identity}`;
		const folder = `${this.folder}/model-history`;
		projectGeometryDirectory(root, folder);
		const settingsFile = `${folder}/${identity}.json`;
		const path = join(root, settingsFile);
		if (existsSync(path)) return;
		const summary: PreviousAnalysisModel = {
			id: key, revision: draft.revision, settingsFile, runId, caseId,
			model: { id: key, role: "history", name: adopted ? basename(file) : model.name, file, sha256 },
		};
		writeWorkflowRecord(path, { version: 1, taskId: this.taskId, summary, savedAt: new Date().toISOString(), draft, spec: this.state.draft, receipts });
	}

	list(): PreviousAnalysisModel[] {
		const directory = join(this.state.projectDir, this.folder, "model-history");
		if (!existsSync(directory)) return [];
		return readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
			const record = readNativeJson(join(directory, name)).value as { version: number; taskId: string; summary: PreviousAnalysisModel; savedAt: string };
			if (record.version !== 1 || record.taskId !== this.taskId || !record.summary?.model?.sha256)
				throw new Error("Invalid historical analysis model record.");
			return record;
		}).sort((a, b) => b.savedAt.localeCompare(a.savedAt)).map(record => record.summary);
	}
}
