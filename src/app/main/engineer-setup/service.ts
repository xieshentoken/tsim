import type { ChatMaterialInput } from "./chat-material.ts";
import { emptyEngineerSettings } from "../../shared/engineer-setup.ts";
import { prefillNativeMaterials } from "./prefill.ts";
import { readEngineerInput } from "./input.ts";
/** Owns the task-local GUI setup receipt; all computation uses the existing native engine. */
import { constants, copyFileSync, lstatSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { Value } from "typebox/value";
import { SimulationSpec, type SolidMaterial } from "../../../spec/schema.ts";
import { validateSpec } from "../../../spec/validate.ts";
import type { ProjectState } from "../../../agent/project-state.ts";
import type { AttachmentStore } from "../../../agent/attachments/store.ts";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { isManagedRepairPath } from "../../../engine/cad/repair-path.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { jsonHash, readNativeJson, writeWorkflowRecord } from "../simulation-workflow/execution-store.ts";
import type { EngineerAssignment, EngineerSettings, EngineerSetupInput, EngineerSetupView } from "../../shared/engineer-setup.ts";
import type { RegistryMaterialPreview, RegistryMaterialTarget } from "../../shared/registry-materials.ts";
import { nativeMaterialChanges } from "./chat-setup-review.ts";
import { compileEngineerSetup, inputProblems, inventory } from "./compile.ts";

interface Saved extends EngineerSetupView { version: 1; taskId: string; localPhysicsHash?: string; confirmedPhysicsHash?: string; source: { kind: "project" | "attachment"; file: string; attachmentId?: string } }
export class EngineerSetup {
	private readonly folder: string;
	private readonly file: string;
	private readonly projectDir: string;
	private state: ProjectState;
	private workflow: WorkflowDraftStore;
	private attachments: AttachmentStore;
	private engine: Pick<SimulationEngine, "inspectGeometry">;
	private persistDraft: (draft: Record<string, unknown>) => void;
	constructor(state: ProjectState, workflow: WorkflowDraftStore, attachments: AttachmentStore,
		engine: Pick<SimulationEngine, "inspectGeometry">, persistDraft: (draft: Record<string, unknown>) => void) {
		this.projectDir = realpathSync(state.projectDir);
		this.state = state; this.workflow = workflow; this.attachments = attachments; this.engine = engine; this.persistDraft = persistDraft;
		this.folder = `.thermal/simulation-workflow/${workflow.taskId}`;
		this.file = join(this.projectDir, this.folder, "engineer-setup.json");
	}
	private read(): Saved | undefined {
		try {
			if (lstatSync(this.file).size > 16 * 1024 * 1024) throw new Error("The saved GUI setup receipt exceeds its local size limit.");
			const saved = readNativeJson(this.file).value as Saved;
			if (saved.version !== 1 || saved.taskId !== this.workflow.taskId || !/^[a-f0-9]{64}$/.test(saved.modelSha256) || !Array.isArray(saved.assignments)) throw new Error("Invalid saved GUI setup receipt.");
			return saved;
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	private write(saved: Saved) { projectGeometryDirectory(this.projectDir, this.folder); writeWorkflowRecord(this.file, saved); }
	modeIntent(): EngineerSettings["mode"] | undefined {
		try {
			const saved = readNativeJson(join(this.projectDir, this.folder, "mode-intent.json")).value as { version?: unknown; taskId?: unknown; mode?: unknown };
			if (saved.version !== 1 || saved.taskId !== this.workflow.taskId || !["conduction", "stationaryAir"].includes(String(saved.mode))) throw new Error("Invalid task-local thermal mode selection.");
			return saved.mode as EngineerSettings["mode"];
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	setModeIntent(mode: EngineerSettings["mode"]) {
		if (mode !== "conduction" && mode !== "stationaryAir") throw new Error("Choose a supported local thermal mode.");
		projectGeometryDirectory(this.projectDir, this.folder);
		writeWorkflowRecord(join(this.projectDir, this.folder, "mode-intent.json"), { version: 1, taskId: this.workflow.taskId, mode });
		const saved = this.read();
		if (saved && !saved.adoptedFile && saved.modelSha256 === this.workflow.get().model?.sha256 && saved.settings?.mode !== mode) {
			this.write({ ...saved, settings: { ...(saved.settings ?? emptyEngineerSettings(saved.inspection?.lengthUnit)), mode, gasConfirmed: false },
				localPhysicsHash: saved.localPhysicsHash ?? saved.confirmedPhysicsHash, confirmedSpecHash: undefined, confirmedPhysicsHash: undefined });
		}
	}
	private physicsHash(draft = this.state.draft) { const { mesh: _mesh, execution: _execution, ...physics } = draft; return jsonHash(physics); }
	confirmed() { const saved = this.read(); return saved?.modelSha256 === this.workflow.get().model?.sha256 && saved?.confirmedPhysicsHash === this.physicsHash(); }
	usesLocalDraft() {
		const saved = this.read();
		return !!saved && saved.modelSha256 === this.workflow.get().model?.sha256 &&
			(saved.localPhysicsHash ?? saved.confirmedPhysicsHash) === this.physicsHash();
	}
	/** Called only by the native independently verified, explicitly approved CAD adoption. */
	reviewedAdoption(previousDraft: Record<string, unknown>) {
		const saved = this.read(), model = this.workflow.get().model;
		if (model?.origin !== "gui" || saved?.modelSha256 !== model.sha256 || saved.confirmedPhysicsHash !== this.physicsHash(previousDraft)) return;
		const spec = this.state.spec();
		if (spec?.geometry.kind !== "cad" || !isManagedRepairPath(spec.geometry.file)) throw new Error("A reviewed CAD adoption must select its managed candidate.");
		this.write({ ...saved, adoptedFile: spec.geometry.file, confirmedSpecHash: this.state.hash(),
			confirmedPhysicsHash: this.physicsHash(), localPhysicsHash: this.physicsHash() });
	}
	view(): EngineerSetupView | undefined {
		const model = this.workflow.get().model;
		if (model?.origin !== "gui") return;
		const saved = this.read();
		if (!saved || saved.modelSha256 !== model.sha256) return { modelSha256: model.sha256, assignments: [], problems: ["Inspect the selected STEP before setting materials."] };
		return { ...saved, problems: saved.settings ? inputProblems(saved.inspection, { assignments: saved.assignments, settings: saved.settings }) : ["Assign each component and confirm the operating conditions."] };
	}
	async bindProject(revision: number, file: string, source: Saved["source"] = { kind: "project", file }, onProgress?: WorkerRunOptions["onProgress"]) {
		if (revision !== this.workflow.get().revision) throw new Error("The task model changed. Refresh before choosing a STEP.");
		if (isManagedRepairPath(file)) throw new Error("Adopt repaired STEP through the independent CAD review first.");
		const original = projectStepFile(this.projectDir, file);
		if (lstatSync(original).nlink !== 1) throw new Error("Select an independent regular STEP file, not a hard link.");
		const identity = await inspectedSource(original);
		if (this.workflow.get().model?.sha256 === identity.sha256) {
			await this.workflow.verifyModel();
			return;
		}
		// Task-owned immutable-by-digest copy keeps the selection independent of a pending chat draft.
		const folder = `cad/analysis/${this.workflow.taskId}`;
		projectGeometryDirectory(this.projectDir, folder);
		const snapshot = `${folder}/${identity.sha256}.step`;
		try { copyFileSync(original, join(this.projectDir, snapshot), constants.COPYFILE_EXCL); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		const copied = await inspectedSource(projectStepFile(this.projectDir, snapshot));
		if (copied.sha256 !== identity.sha256 || (await inspectedSource(original)).sha256 !== identity.sha256) throw new Error("STEP bytes changed during intake; select the file again.");
		const prior = this.read();
		await this.workflow.selectLocalModel({ revision, file: snapshot, name: basename(file), sha256: identity.sha256 });
		if (prior?.modelSha256 !== identity.sha256 || prior.adoptedFile) this.write({ version: 1, taskId: this.workflow.taskId, modelSha256: identity.sha256, assignments: [], problems: [], source });
		return this.inspect(onProgress);
	}
	async bindAttachment(revision: number, attachmentId: string, onProgress?: WorkerRunOptions["onProgress"]) {
		const file = this.attachments.list().attachments.find(a => a.id === attachmentId);
		if (!file?.geometry) throw new Error("Choose a STEP attachment from the current task.");
		if (file.status === "pending") await this.attachments.prepare([attachmentId]);
		else await this.attachments.readSentSource(attachmentId);
		return this.bindProject(revision, file.geometry.projectFile, { kind: "attachment", attachmentId, file: file.geometry.projectFile }, onProgress);
	}
	async inspect(onProgress?: WorkerRunOptions["onProgress"]) {
		const model = await this.workflow.verifyModel();
		const saved = this.read();
		if (model.origin !== "gui" || saved?.modelSha256 !== model.sha256) throw new Error("Select a STEP for the current analysis first.");
		try {
			const report = await this.engine.inspectGeometry(model.projectFile, { includeBodyInventory: true, onProgress });
			await this.workflow.verifyModel();
			let prefill = saved.prefill, prefillProblem: string | undefined;
			let initial = inventory(report);
			const spec = this.state.spec();
			if (!saved.assignments.length && spec?.geometry.kind === "cad" && !isManagedRepairPath(spec.geometry.file) && !validateSpec(spec).some(i => i.level === "error")) {
				try {
					const identity = await inspectedSource(projectStepFile(this.projectDir, spec.geometry.file));
					if (identity.sha256 === model.sha256) { initial = prefillNativeMaterials(spec, report); prefill = { specHash: this.state.hash(), file: spec.geometry.file, stepSha256: identity.sha256 }; }
				} catch (error) { prefillProblem = `Native materials were not reused because their STEP identity could not be verified: ${error instanceof Error ? error.message : String(error)}`; }
			}
			const existing = new Map(saved.assignments.map(a => [a.cadName, a]));
			const mode = this.modeIntent(), changedMode = !!mode && saved.settings?.mode !== mode;
			const settings = mode ? { ...(saved.settings ?? emptyEngineerSettings(report.lengthUnit)), mode, ...(changedMode && { gasConfirmed: false }) } : saved.settings;
			this.write({ ...saved, settings, ...(changedMode && { localPhysicsHash: saved.localPhysicsHash ?? saved.confirmedPhysicsHash, confirmedSpecHash: undefined, confirmedPhysicsHash: undefined }), inspection: report, inspectedAt: new Date().toISOString(), inspectionError: undefined,
				prefill, prefillProblem, assignments: initial.map(a => existing.get(a.cadName) ?? a) });
			return report.overlapCheck?.complete === false
				? { incomplete: report.overlapCheck.reason || "The native CAD kernel could not complete the overlap checks." } : {};
		} catch (error) {
			const failure = error instanceof Error ? error.message : String(error);
			this.write({ ...saved, inspection: undefined, inspectionError: failure, confirmedSpecHash: undefined, confirmedPhysicsHash: undefined });
			return { failure };
		}
	}
	async applyChatMaterial(input: ChatMaterialInput, command: string, evidenceId: string, nativeFile?: string) {
		const model = await this.workflow.verifyModel(), saved = this.read();
		if (model.origin !== "gui" || model.sha256 !== input.stepSha256 || saved?.modelSha256 !== model.sha256 || !saved.inspection) throw new Error("This command does not match the current inspected STEP. Insert a fresh material template from its component review.");
		const material: SolidMaterial = { kind: "solid", name: input.name.trim(), conductivity: { kind: "isotropic", wPerMK: input.conductivity.value }, densityKgPerM3: input.density.value, specificHeatJPerKgK: input.specificHeat.value,
			source: { kind: "measured", method: input.source.trim(), note: `User-provided literal /material command ${evidenceId}; task ${this.workflow.taskId}; STEP SHA-256 ${model.sha256}. Explicit SI units retained in the local command evidence. Pending human confirmation.` } };
		const receipt = { id: evidenceId, command, taskId: this.workflow.taskId, modelSha256: model.sha256, components: input.components };
		if (nativeFile) {
			if (input.stationaryAir || isManagedRepairPath(nativeFile)) throw new Error("This material command cannot change the analysis mode or a frozen CAD mapping. Review those changes separately.");
			if ((await inspectedSource(projectStepFile(this.projectDir, nativeFile))).sha256 !== model.sha256) throw new Error("The native STEP changed before material assignment.");
			const changes = nativeMaterialChanges(this.state.draft, saved.inspection, input.components, `chatMaterial_${evidenceId.replaceAll("-", "")}`, material);
			this.state.applyChanges(changes);
			this.persistDraft(this.state.draft);
			this.write({ ...saved, chatMaterialEvidence: [...(saved.chatMaterialEvidence ?? []).slice(-63), receipt] });
			return `Saved '${material.name}' for ${input.components.join(", ")} in the native task settings. Review the updated Simulation Setup before confirming.`;
		}
		for (const name of input.components) if (saved.assignments.filter(a => a.cadName === name).length !== 1) throw new Error(`Component '${name}' does not uniquely match the inspected current STEP. Use exact component names from Simulation Setup.`);
		const assignments = saved.assignments.map(a => input.components.includes(a.cadName) ? { ...a, registry: undefined, status: "assigned" as const, stationaryAir: input.stationaryAir ?? false,
			material } : a);
		await this.save(this.workflow.get().revision, model.sha256, { assignments, settings: saved.settings ?? emptyEngineerSettings(saved.inspection.lengthUnit) }, false);
		const next = this.read()!;
		this.write({ ...next, chatMaterialEvidence: [...(next.chatMaterialEvidence ?? []).slice(-63), receipt] });
		return `Saved user-provided material '${input.name}' for ${input.components.join(", ")} in this task's partial setup. Review the source and SI values, then confirm materials and thermal conditions. Existing native physics settings were not changed; nothing was approved or started.`;
	}
	private registryTarget(target: RegistryMaterialTarget) {
		const active = this.workflow.get();
		const saved = this.read();
		const rows = saved?.assignments.filter(item => item.id === target.component);
		const row = rows?.length === 1 ? rows[0] : undefined;
		if (target.taskId !== this.workflow.taskId || active.revision !== target.revision || active.model?.origin !== "gui" ||
			active.model.sha256 !== target.sha256 || saved?.modelSha256 !== target.sha256 || !saved.inspection ||
			saved.adoptedFile || !row || row.status !== "missing" || row.material ||
			saved.inspection.bodies.filter(body => body.cadName === row.cadName).length !== 1) {
			throw new Error("This component is no longer missing material in the current STEP. Refresh the setup.");
		}
		return { saved, row };
	}

	async checkRegistryTarget(target: RegistryMaterialTarget): Promise<void> {
		this.registryTarget(target);
		await this.workflow.verifyModel();
		this.registryTarget(target);
	}

	async applyRegistryMaterial(target: RegistryMaterialTarget, preview: RegistryMaterialPreview, checkTask: () => void): Promise<EngineerAssignment> {
		await this.checkRegistryTarget(target);
		checkTask();
		const { saved, row } = this.registryTarget(target);
		const next: EngineerAssignment = { ...row, status: "assigned", material: structuredClone(preview.material),
			registry: structuredClone(preview.source), stationaryAir: false };
		const assignments = saved.assignments.map(item => item.id === row.id ? next : item);
		const settings = saved.settings ?? emptyEngineerSettings(saved.inspection!.lengthUnit);
		this.write({ ...saved, assignments, settings, problems: inputProblems(saved.inspection, { assignments, settings }),
			localPhysicsHash: saved.localPhysicsHash ?? saved.confirmedPhysicsHash, confirmedSpecHash: undefined, confirmedPhysicsHash: undefined });
		return next;
	}

	async save(revision: number, sha256: string, input: EngineerSetupInput, confirm: boolean) {
		const draft = this.workflow.get();
		if (revision !== draft.revision || draft.model?.origin !== "gui" || draft.model.sha256 !== sha256) throw new Error("The selected STEP changed. Review the current component list.");
		await this.workflow.verifyModel();
		const saved = this.read();
		if (saved?.modelSha256 !== sha256 || !saved.inspection) throw new Error("Inspect the selected STEP before saving materials.");
		if (saved.adoptedFile) throw new Error("The independently adopted repaired STEP is active. Rebind a model explicitly before replacing its reviewed baseline setup.");
		input = readEngineerInput(input);
		// Provenance comes only from the stored snapshot, and follows only unchanged material values.
		const prior = new Map(saved.assignments.map(row => [row.id, row]));
		input.assignments = input.assignments.map(({ registry: _claimedRegistry, ...row }) => {
			const previous = prior.get(row.id);
			return previous?.registry && previous.cadName === row.cadName && row.status === "assigned" && row.material &&
				JSON.stringify(row.material) === JSON.stringify(previous.material)
				? { ...row, registry: previous.registry } : row;
		});
		const problems = inputProblems(saved.inspection, input);
		if (confirm) {
			if (problems.length) throw new Error(problems.join("\n"));
			const spec = compileEngineerSetup(this.state.draft, draft.model.projectFile, saved.inspection, input);
			if (!Value.Check(SimulationSpec, spec)) throw new Error("The reviewed settings do not match the native simulation contract.");
			const errors = validateSpec(spec).filter(i => i.level === "error");
			if (errors.length) throw new Error(errors.map(i => `${i.path}: ${i.message}`).join("\n"));
			this.state.restoreDraft(spec as unknown as Record<string, unknown>);
			this.persistDraft(this.state.draft);
		}
		this.write({ ...saved, assignments: structuredClone(input.assignments), settings: structuredClone(input.settings), problems,
			localPhysicsHash: confirm ? this.physicsHash() : saved.localPhysicsHash ?? saved.confirmedPhysicsHash,
			confirmedSpecHash: confirm ? this.state.hash() : undefined, confirmedPhysicsHash: confirm ? this.physicsHash() : undefined });
		this.setModeIntent(input.settings.mode);
	}
}
