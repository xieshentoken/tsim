import { isAbsolute, join } from "node:path";
import { Value } from "typebox/value";
import type { AttachmentStore } from "../../../agent/attachments/store.ts";
import type { ProjectState } from "../../../agent/project-state.ts";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { adoptionChanges, verifyCandidate, writeLineage, type SimplifiedAdoption } from "../../../engine/cad/simplify.ts";
import type { AppUi } from "../../../engine/types.ts";
import type { DecisionLog } from "../../../workflow/decisions.ts";

export async function adoptSimplifiedGeometry(input: SimplifiedAdoption, state: ProjectState, store: WorkflowDraftStore,
	attachments: AttachmentStore, ui: AppUi, decisions: DecisionLog, signal?: AbortSignal) {
	if (!ui.reviewGeometry) throw new Error("Open the desktop task to approve the STEP candidate.");
	const project = state.projectDir;
	const priorHash = state.hash();
	const revision = store.get().revision;
	if (!/^cad\/simplified\/[A-Za-z0-9_-]+\.step$/.test(input.candidate))
		throw new Error("Choose a project simplification candidate.");
	const path = projectStepFile(project, input.candidate);
	const lineage = verifyCandidate(project, input.candidate);
	const verifySource = async () => {
		if (typeof lineage.source.file !== "string" || isAbsolute(lineage.source.file) ||
			lineage.source.file.split(/[\\/]/).includes("..") || lineage.source.file.includes("\\"))
			throw new Error("The candidate's source must be local to this project.");
		const source = await inspectedSource(join(project, lineage.source.file), signal);
		if (source.path !== join(project, lineage.source.file) || source.sha256 !== lineage.source.sha256)
			throw new Error("The model used to create the candidate changed after measurement.");
	};
	await verifySource();
	const original = store.get().model;
	if (lineage.kind !== "stlImport" && original?.projectFile !== lineage.source.file)
		throw new Error("The candidate must originate from the task's selected STEP.");
	if (lineage.kind === "stlImport" && state.draft.geometry)
		throw new Error("Open a new task to adopt an STL as a new STEP model.");
	const { changes, problems, notes } = adoptionChanges(state.draft, lineage, input);
	if (problems.length) throw new Error(problems.join(" "));
	const boundaries = state.draft.boundaries as Array<{ id: string; where?: { kind?: string } }> | undefined;
	const faceSelections = boundaries?.filter(({ where }) => where?.kind === "faceGroup" || where?.kind === "cadPatch") ?? [];
	if (faceSelections.length)
		throw new Error(`Review the source face assignments before adopting. Re-select these boundaries on the new STEP: ${faceSelections.map(item => item.id).join(", ")}.`);
	const confirmation = await ui.reviewGeometry("Adopt STEP candidate",
		[`Candidate ${input.candidate}`, lineage.summary, ...notes,
			"Review the changed geometry, body assignments and boundaries before the next mesh approval."].join("\n"));
	if (!confirmation.confirmed) return { adopted: false, feedback: confirmation.feedback };
	signal?.throwIfAborted();
	if (store.get().revision !== revision || state.hash() !== priorHash) throw new Error("The task changed during candidate review.");
	await verifySource();
	if (verifyCandidate(project, input.candidate).output.sha256 !== lineage.output.sha256)
		throw new Error("The STEP candidate changed during review.");
	const before = new Set(attachments.list().attachments.map(item => item.id));
	const imported = await attachments.import([path], signal);
	const step = imported.attachments.find(item => !before.has(item.id) && item.geometry?.sha256 === lineage.output.sha256);
	if (!step?.geometry) throw new Error(imported.errors[0]?.message ?? "The reviewed STEP could not be registered in this task.");
	const next = structuredClone(state.draft);
	for (const change of changes) Value.Pointer.Set(next, change.path, structuredClone(change.value));
	Value.Pointer.Set(next, "/geometry/file", step.geometry.projectFile);
	Value.Pointer.Delete(next, "/geometry/faceGroups");
	const assumptions = next.assumptions as unknown[];
	assumptions.push({ path: "/geometry/file", source: "inferred", rationale: `Desktop-approved STEP candidate ${input.candidate}. ${lineage.summary}` });
	writeLineage(project, { ...lineage, output: { file: step.geometry.projectFile, sha256: step.geometry.sha256 } });
	attachments.markSent([step.id]);
	await store.selectModel({ revision, attachmentId: step.id }, signal);
	state.restoreDraft(next);
	decisions.note({ stage: "geometry", kind: "user-confirmation", by: "user", summary: "Adopted the reviewed STEP candidate.",
		evidence: [input.candidate, step.geometry.sha256], specHash: state.hash() });
	return { adopted: true, model: step.geometry.projectFile, notes };
}
