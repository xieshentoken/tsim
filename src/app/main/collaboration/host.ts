import { join } from "node:path";
import { ProjectState } from "../../../agent/project-state.ts";
import type { TaskAdoptionCheckpoint, TaskStore } from "../../../agent/task-store.ts";
import { cadMapping, type CadMapping } from "../../../collaboration/cad-mapping.ts";
import {
	CollaborationError, bindingOf, fingerprintBasis, recordIdPattern,
	type CandidateResult, type DraftInput, type FingerprintBasis,
} from "../../../collaboration/contracts.ts";
import { checkJson, hashJson } from "../../../collaboration/json.ts";
import { hashBasis, openCollaboration } from "../../../collaboration/service.ts";
import { openSidecar, type LocalTaskContext } from "../../../collaboration/sidecar-fs.ts";
import type { ValidationResult } from "../../../collaboration/validation/contracts.ts";
import type { CollaborationOptions, CollaborationSelection, CollaborationTarget, CollaborationTargetState } from "../../shared/collaboration.ts";
import { adoptCadMapping, cadMappingOptions, checkCadRevision } from "./cad-adoption.ts";
import { adoptedDraft } from "./changes.ts";
import { currentBasis, replaceDraft, selectedDraft, shareOptions } from "./snapshot.ts";

interface HostContext {
	project: string;
	state: ProjectState;
	tasks: TaskStore;
}

type Shared = DraftInput["shared"];
interface ResolvedTarget {
	context: LocalTaskContext;
	state: CollaborationTargetState;
	title: string;
}
const unavailable = () => new CollaborationError("TARGET_INACTIVE");

function draftOf(value: Record<string, unknown>): FingerprintBasis["draft"] {
	return checkJson(fingerprintBasis, {
		draft: value, relatedMaterials: {}, cadFiles: [], modelMapping: {}, selectedReferences: [],
	}).draft;
}

/** A local adapter for the selected task. The renderer cannot choose a filesystem path or mutate state directly. */
export class CollaborationHost {
	private readonly homeRoot: string;
	private readonly current: () => HostContext | undefined;
	private readonly busy: () => boolean;

	constructor(homeRoot: string, current: () => HostContext | undefined, busy: () => boolean) {
		this.homeRoot = homeRoot;
		this.current = current;
		this.busy = busy;
	}

	tasks() {
		const host = this.current();
		if (!host) throw unavailable();
		return { project: host.project, ...host.tasks.list() };
	}

	resolve(target: CollaborationTarget): ResolvedTarget {
		const host = this.current();
		if (!host || !target || target.project !== host.project || typeof target.taskId !== "string") throw unavailable();
		const projectDir = join(this.homeRoot, "projects", host.project);
		if (host.state.projectDir !== projectDir) throw unavailable();
		const context = { homeRoot: this.homeRoot, projectDir, taskId: target.taskId };
		openSidecar(context); // Also validates the local home and real project path.
		let task: ReturnType<TaskStore["get"]>;
		try { task = host.tasks.get(target.taskId); }
		catch { throw unavailable(); }
		if (task.id !== target.taskId) throw unavailable();
		const state = task.deleted ? "deleted" : task.archived ? "archived" : task.id === host.tasks.active.id ? "active" : "inactive";
		return { context, state, title: task.title };
	}

	options(target: CollaborationTarget): CollaborationOptions {
		const resolved = this.resolve(target);
		if (resolved.state !== "active") return { settings: [], materials: [], references: [] };
		const { projectDir, taskId } = resolved.context;
		return shareOptions(projectDir, taskId, draftOf(this.current()!.state.draft));
	}

	mappingOptions(target: CollaborationTarget): Array<{ id: string; name: string }> {
		const resolved = this.resolve(target);
		return resolved.state === "active" ? cadMappingOptions(draftOf(this.current()!.state.draft)) : [];
	}

	build(selection: CollaborationSelection): { draft: DraftInput; basis: FingerprintBasis } {
		const resolved = this.active(selection.target);
		const { projectDir, taskId } = resolved.context;
		const live = draftOf(this.current()!.state.draft);
		const draft = selectedDraft(projectDir, live, selection);
		return { draft, basis: currentBasis(projectDir, taskId, live, draft.shared) };
	}

	basis(target: CollaborationTarget, shared: Shared): FingerprintBasis {
		const resolved = this.resolve(target);
		if (resolved.state === "archived" || resolved.state === "deleted") throw unavailable();
		const { projectDir, taskId } = resolved.context;
		const host = this.current()!;
		const draft = resolved.state === "active" ? host.state.draft
			: host.tasks.get(taskId).draft ?? new ProjectState(projectDir, "v2512").draft;
		return currentBasis(projectDir, taskId, draftOf(draft), shared);
	}

	/** Dry run the same last-mile changes used by adoption, even while another operation is active. */
	checkChanges(target: CollaborationTarget, shared: Shared, result: ValidationResult, candidate: CandidateResult, mapping?: CadMapping): void {
		const resolved = this.resolve(target);
		if (resolved.state !== "active") throw unavailable();
		const state = this.current()!.state;
		const before = this.basis(target, shared);
		const revision = this.checkResult(before, result, candidate);
		if (revision) {
			checkCadRevision(state.projectDir, candidate, revision);
			if (mapping !== undefined) adoptCadMapping(before.draft, revision, checkJson(cadMapping, mapping));
			return;
		}
		if (mapping !== undefined) throw new CollaborationError("VALIDATION_FAILED");
		adoptedDraft(state, before, result.validation.changes, candidate);
	}

	prepare(target: CollaborationTarget, shared: Shared, result: ValidationResult, candidate: CandidateResult, adoptionId: string, mapping?: CadMapping) {
		const { context } = this.active(target);
		if (!recordIdPattern.test(adoptionId)) throw new CollaborationError("VALIDATION_FAILED");
		const host = this.current()!;
		const before = this.basis(target, shared);
		const beforeFingerprint = hashBasis(before);
		const revision = this.checkResult(before, result, candidate);
		let draft: Record<string, unknown>;
		let after: FingerprintBasis;
		if (revision) {
			if (!mapping) throw new Error("Choose the STEP materials, fixed temperatures, heat sources and contacts in ThermalSim before adopting.");
			checkCadRevision(context.projectDir, candidate, revision);
			draft = adoptCadMapping(before.draft, revision, checkJson(cadMapping, mapping));
			after = currentBasis(context.projectDir, context.taskId, draftOf(draft), shared);
			if (after.cadFiles[0]?.contentHash !== revision.sha256) throw new CollaborationError("REVISION_CONFLICT");
		} else {
			if (mapping !== undefined) throw new CollaborationError("VALIDATION_FAILED");
			draft = adoptedDraft(host.state, before, result.validation.changes, candidate);
			after = replaceDraft(before, draft, shared);
		}
		const proof: TaskAdoptionCheckpoint = {
			adoptionId, beforeFingerprint, afterFingerprint: hashBasis(after), draftHash: hashJson(draft),
		};
		const caseDir = host.state.caseDir;
		return {
			before, after,
			commit: () => {
				this.active(target);
				const current = this.current()!;
				if (current.state !== host.state || current.tasks !== host.tasks || current.state.caseDir !== caseDir ||
					hashBasis(this.basis(target, shared)) !== beforeFingerprint) {
					throw new CollaborationError("REVISION_CONFLICT");
				}
				if (revision) checkCadRevision(context.projectDir, candidate, revision);
				try {
					current.tasks.checkpointAdoption(target.taskId, draft, proof, !!revision);
				} catch (error) {
					throw new CollaborationError("STORAGE_FAILED", { cause: error });
				} finally {
					// A successful rename is visible even if the directory sync reported an error.
					if (current.tasks.active.collaborationCheckpoint?.adoptionId === adoptionId) current.state.restoreDraft(draft, revision ? undefined : caseDir);
				}
			},
		};
	}

	adoptionProof(target: CollaborationTarget, adoptionId: string): Pick<TaskAdoptionCheckpoint, "beforeFingerprint" | "afterFingerprint"> | undefined {
		this.resolve(target);
		try {
			const checkpoint = this.current()!.tasks.readAdoptionCheckpoint(target.taskId);
			const proof = checkpoint?.proof;
			if (!proof || proof.adoptionId !== adoptionId || !recordIdPattern.test(adoptionId)) return undefined;
			const digest = /^[0-9a-f]{64}$/;
			if (!digest.test(proof.beforeFingerprint) || !digest.test(proof.afterFingerprint) ||
				hashJson(checkpoint.draft) !== proof.draftHash) return undefined;
			return { beforeFingerprint: proof.beforeFingerprint, afterFingerprint: proof.afterFingerprint };
		} catch (error) { throw new CollaborationError("STORAGE_FAILED", { cause: error }); }
	}

	private checkResult(before: FingerprintBasis, result: ValidationResult, candidate: CandidateResult) {
		const { validation } = result;
		if (candidate.baseFingerprint !== hashBasis(before)) throw new CollaborationError("REVISION_CONFLICT");
		const cad = validation.changes.find(change => change.kind === "cadRevision");
		if (validation.status !== "ready" || !validation.changes.length ||
			!!cad !== (candidate.proposal.kind === "cad") || (cad && validation.changes.length !== 1) ||
			validation.issues.some(issue => issue.severity !== "warning") ||
			validation.resultId !== candidate.resultId || validation.candidateContentHash !== candidate.contentHash ||
			hashJson(bindingOf(validation)) !== hashJson(bindingOf(candidate))) {
			throw new CollaborationError("VALIDATION_FAILED");
		}
		return cad;
	}

	/** A file transfer cannot follow the user to a different task or a reopened project. */
	cadSelection(target: CollaborationTarget): () => void {
		this.active(target);
		const selected = this.current()!;
		return () => {
			this.active(target);
			const current = this.current()!;
			if (current.state !== selected.state || current.tasks !== selected.tasks) throw unavailable();
		};
	}

	assertCadIdle(target: CollaborationTarget): void { this.active(target); }

	proposeBrowserStep(target: CollaborationTarget, instructions: string) {
		const resolved = this.resolve(target);
		if (resolved.state !== "active") throw unavailable();
		const shared = { settings: [], materials: [], references: [] };
		const basis = this.basis(target, shared);
		const geometry = basis.draft.geometry;
		if (!geometry || typeof geometry !== "object" || Array.isArray(geometry) || geometry.kind !== "cad" || geometry.format !== "step" ||
			basis.cadFiles.length !== 1) throw new Error("Select a STEP source in this task before proposing a handoff.");
		const service = openCollaboration(resolved.context);
		const prior = service.listRequestIds().map(id => service.getHistory(id)).find(history => history.status === "draft" &&
			history.snapshots[0].kind === "cad" && history.snapshots[0].instructions === instructions && history.snapshots[0].baseFingerprint === hashBasis(basis));
		return { requestId: prior?.snapshots[0].requestId ?? service.createDraft({ schemaVersion: 1, kind: "cad", instructions, shared }, basis).requestId };
	}

	private active(target: CollaborationTarget): ResolvedTarget {
		const resolved = this.resolve(target);
		if (resolved.state !== "active") throw unavailable();
		if (this.busy()) throw new CollaborationError("HOST_BUSY");
		return resolved;
	}
}
