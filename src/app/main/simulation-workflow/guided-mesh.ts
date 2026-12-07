import { join } from "node:path";
import { meshOptionChanges } from "../../../agent/mesh-choice-settings.ts";
import type { ProjectState } from "../../../agent/project-state.ts";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { GuidedMeshView } from "../../shared/guided-mesh.ts";
import { jsonHash, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";

interface Saved extends GuidedMeshView { version: 1; selectedHash?: string; sourceSha256?: string }
export class GuidedMesh {
	private readonly folder: string;
	private readonly file: string;
	private operation?: Promise<void>;
	private state: ProjectState;
	private workflow: WorkflowDraftStore;
	private engine: Pick<SimulationEngine, "meshOptions">;
	private saveDraft: (draft: Record<string, unknown>) => void;
	constructor(state: ProjectState, workflow: WorkflowDraftStore,
		engine: Pick<SimulationEngine, "meshOptions">, saveDraft: (draft: Record<string, unknown>) => void) {
		this.state = state; this.workflow = workflow; this.engine = engine; this.saveDraft = saveDraft;
		this.folder = `.thermal/simulation-workflow/${workflow.taskId}`;
		this.file = join(state.projectDir, this.folder, "guided-mesh.json");
	}
	get busy() { return !!this.operation; }
	identity() { return jsonHash([this.workflow.get().revision, this.workflow.get().model?.sha256, this.state.hash()]); }
	private read(): Saved | undefined {
		try { const saved = readNativeJson(this.file).value as Saved; if (saved.version !== 1 || typeof saved.identity !== "string") throw new Error("Invalid guided mesh receipt."); return saved; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	private write(saved: Saved) { projectGeometryDirectory(this.state.projectDir, this.folder); writeWorkflowRecord(this.file, saved); }
	view(): GuidedMeshView {
		const current = this.identity(); const saved = this.read();
		if (saved?.selectedHash === current) return { identity: current, selected: saved.selected };
		if (saved?.identity === current) return { identity: current, report: saved.report, problem: saved.problem };
		return { identity: current };
	}
	chosen() { return !!this.view().selected; }
	async estimate() {
		if (this.operation) return this.operation;
		const identity = this.identity();
		if (this.view().report) return;
		const spec = this.state.spec();
		if (!spec || spec.geometry.kind !== "cad") throw new Error("Complete materials and operating conditions before estimating meshes.");
		const file = projectStepFile(this.state.projectDir, spec.geometry.file);
		this.operation = (async () => {
			const before = await inspectedSource(file);
			const report = await this.engine.meshOptions(spec, { diagnosticOnly: true, skipCalibration: true });
			if (this.identity() !== identity || (await inspectedSource(file)).sha256 !== before.sha256) throw new Error("The STEP or operating conditions changed during estimation. Estimate current options again.");
			this.write({ version: 1, identity, report, sourceSha256: before.sha256 });
		})().finally(() => { this.operation = undefined; });
		return this.operation;
	}
	async select(identity: string, optionId: string, cloudMesh = false) {
		const saved = this.read();
		if (saved?.selectedHash === this.identity() && saved.identity === identity && saved.selected?.id === optionId) return;
		if (this.busy || identity !== this.identity() || saved?.identity !== identity) throw new Error("Mesh options expired. Estimate the current setup again.");
		const option = saved.report?.options.find(row => row.id === optionId);
		const spec = this.state.spec();
		if (!option || !spec || spec.geometry.kind !== "cad") throw new Error("That mesh option is unavailable.");
		const source = await inspectedSource(projectStepFile(this.state.projectDir, spec.geometry.file));
		const model = this.workflow.get().model;
		if (this.identity() !== identity || source.sha256 !== saved.sourceSha256 || model?.projectFile === spec.geometry.file && source.sha256 !== model.sha256) throw new Error("The STEP or operating conditions changed. Reinspect and estimate current options.");
		this.state.applyChanges(meshOptionChanges(spec, option, cloudMesh));
		this.state.markMeshChosen(); this.saveDraft(this.state.draft);
		this.write({ version: 1, identity, selected: option, selectedHash: this.identity(), sourceSha256: source.sha256 });
	}
}
