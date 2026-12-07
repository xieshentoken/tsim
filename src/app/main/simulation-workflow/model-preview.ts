import { basename } from "node:path";
import type { WorkflowPreviewModel } from "../../shared/simulation-workflow.ts";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";
import type { CadRepairView } from "../../shared/cad-workflow.ts";
import type { WorkflowModelOption } from "../../shared/workflow-draft.ts";
import { listModels } from "../../../engine/history.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { isManagedRepairPath } from "../../../engine/cad/repair-path.ts";

export type PreviewChoice = { model: WorkflowPreviewModel } & (
	| { file: string; sha256?: string; repair?: { planId: string; candidate: boolean }; attachment?: never }
	| { attachment: WorkflowModelOption; repair?: never; file?: never; sha256?: never });

export function workflowPreviewChoices(projectDir: string, selected: WorkflowModelOption | undefined, models: WorkflowModelOption[],
	configuredFile: string | undefined, adopted: { file: string; sha256: string } | undefined, cad?: CadRepairView, history: CadProcessingEntry[] = []): PreviewChoice[] {
	const choices: PreviewChoice[] = [];
	const files = new Set<string>();
	const hashes = new Set<string>();
	const add = (role: WorkflowPreviewModel["role"], name: string, target: Omit<Extract<PreviewChoice, { file: string }>, "model">, version?: string) => {
		if (files.has(target.file) || (target.sha256 && hashes.has(target.sha256))) return;
		files.add(target.file);
		if (target.sha256) hashes.add(target.sha256);
		choices.push({ ...target, model: { id: JSON.stringify([role, target.file, version ?? target.sha256, target.repair?.planId]), name, role, file: target.file, sha256: target.sha256 } });
	};
	const snapshot = cad?.candidate;
	if (cad && snapshot && !cad.stale && cad.stage === "candidate" &&
		snapshot.outputSha256 !== (adopted?.sha256 ?? selected?.sha256)) {
		add("candidate", basename(snapshot.outputFile), { file: snapshot.outputFile, sha256: snapshot.outputSha256, repair: { planId: cad.plan.id, candidate: true } });
	}
	if (adopted) add("setup", basename(adopted.file), adopted);
	if (selected?.projectFile) {
		const alias = models.find(model => model.sha256 === selected.sha256 && model.name !== selected.name);
		const name = /^[a-f0-9-]{36}\.source\.step$/i.test(selected.name) ? alias?.name ?? selected.name : selected.name;
		add("setup", name, { file: selected.projectFile, sha256: selected.sha256 });
	}
	if (configuredFile && !selected && !isManagedRepairPath(configuredFile)) add("setup", basename(configuredFile), { file: configuredFile });
	if (cad?.plan.sourceFile) {
		add("source", basename(cad.plan.sourceFile), { file: cad.plan.sourceFile, sha256: cad.plan.sourceSha256, repair: { planId: cad.plan.id, candidate: false } });
	}
	if (cad && snapshot) {
		add("candidate", basename(snapshot.outputFile), { file: snapshot.outputFile, sha256: snapshot.outputSha256, repair: { planId: cad.plan.id, candidate: true } });
	}
	for (const attachment of models) {
		if (hashes.has(attachment.sha256) || (attachment.projectFile && files.has(attachment.projectFile))) continue;
		if (attachment.projectFile) files.add(attachment.projectFile);
		hashes.add(attachment.sha256);
		choices.push({ attachment, model: { role: "attachment", name: attachment.name, file: attachment.projectFile, sha256: attachment.sha256,
			id: JSON.stringify(["attachment", attachment.attachmentId, attachment.memberPath, attachment.sha256]) } });
	}
	if (!choices.length) for (const imported of listModels(projectDir)) add("project", basename(imported.path), { file: imported.path }, imported.modifiedAt);
	for (const { modelFile, modelSha256 } of history) {
		if (!modelFile || files.has(modelFile) || !modelSha256 || !/^[0-9a-f]{64}$/.test(modelSha256)) continue;
		try { projectStepFile(projectDir, modelFile); }
		catch { continue; } // Retain the history row even if its model can no longer be opened.
		add("history", basename(modelFile), { file: modelFile, sha256: modelSha256 });
	}
	return choices;
}
