import { randomUUID } from "node:crypto";
import { canCorrectContinuation } from "../../../collaboration/continuation.ts";
import { assertContinuationBasis } from "../../../collaboration/cad-baseline.ts";
import { Type } from "typebox";
import {
	CollaborationError, bindingOf, handoffKind, recordId, requestBinding, strictObject,
	type ErrorCode, type RequestBinding, type RequestSnapshot,
} from "../../../collaboration/contracts.ts";
import { checkJson, hashJson } from "../../../collaboration/json.ts";
import { hashBasis, openCollaboration } from "../../../collaboration/service.ts";
import { automaticStepOf } from "../../../collaboration/step-artifact.ts";
import { browserStepOf } from "../../../collaboration/browser-step.ts";
import type { RequestHistory } from "../../../collaboration/store.ts";
import type { CommitHooks } from "../../../collaboration/sidecar-fs.ts";
import type {
	CollaborationDetails, CollaborationPreview, CollaborationRequestItem, CollaborationRequestPage,
	CollaborationResult, CollaborationSelection, CollaborationTarget,
} from "../../shared/collaboration.ts";
import type { CollaborationHost } from "./host.ts";
import { savedContinuationRun, type LocalContinuationHost } from "./continuation.ts";
import { cadContacts, cadMapping } from "../../../collaboration/cad-mapping.ts";
import { automaticStepAvailability } from "./automatic-step.ts";
import { cadPickerTickets, inspectCadCandidate, originalStep, saveOriginalStep, type CadEngine } from "./cad-workflow.ts";
import { importBrowserCadModel } from "./browser-cad-model.ts";

const id = Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" });
const targetInput = strictObject({ project: Type.String({ minLength: 1, maxLength: 255 }), taskId: id });
const selectionInput = strictObject({
	target: targetInput,
	kind: handoffKind,
	instructions: Type.String({ minLength: 1, maxLength: 16_000, pattern: "\\S" }),
	settings: Type.Array(strictObject({ kind: Type.Enum(["heatSourcePower", "boundaryTemperature", "materialSlot"]), id }), { maxItems: 128 }),
	materialIds: Type.Array(id, { maxItems: 128 }),
	references: Type.Array(strictObject({
		id,
		startCharacter: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
		maxCharacters: Type.Integer({ minimum: 1, maximum: 20_000 }),
	}), { maxItems: 8 }),
	revise: Type.Optional(requestBinding),
});
const pageSize = 12;
const previewLifetime = 5 * 60 * 1000;
const localDetails: Partial<Record<ErrorCode, string>> = {
	NOT_SHARED: "This handoff or result is unavailable.",
	REVOKED: "This handoff is no longer shared. Publish a new handoff to continue.",
	REVISION_CONFLICT: "The task or handoff revision changed. Review the current state and publish a fresh revision.",
	TARGET_INACTIVE: "Return to the original project and task to use this handoff.",
	HOST_BUSY: "Wait for the current operation to finish, then refresh.",
	STORAGE_FAILED: "The collaboration record could not be read or saved. Check local storage, then refresh the result before retrying.",
	STORAGE_CORRUPT: "The saved collaboration record is damaged. Keep the local files for inspection before retrying.",
};

export function collaborationMessage(error: unknown): string {
	if (error instanceof CollaborationError) return localDetails[error.code] ?? error.detail;
	return error instanceof Error ? error.message : "The local collaboration action failed.";
}

function current(history: RequestHistory) { return history.snapshots[history.snapshots.length - 1]; }

function requestItem(history: RequestHistory): CollaborationRequestItem {
	const snapshot = current(history);
	return {
		binding: bindingOf(snapshot),
		kind: snapshot.kind,
		createdAt: snapshot.createdAt,
		status: history.status,
		candidateCount: history.candidates.length,
	};
}

interface PendingPreview {
	id: string;
	selection: CollaborationSelection;
	draftHash: string;
	baseFingerprint: string;
	expires: number;
	pendingBinding?: RequestBinding;
}

export interface LocalCadHost {
	engine(target: CollaborationTarget): CadEngine;
	pick(): Promise<string | undefined>;
	save(): Promise<string | undefined>;
}

/** Local desktop operations. The renderer never supplies a draft, its basis or a CAD file path. */
export function collaborationCoordinator(host: CollaborationHost, hooks?: CommitHooks, continuationHost?: LocalContinuationHost, cadHost?: LocalCadHost) {
	let preview: PendingPreview | undefined;
	const tickets = cadPickerTickets();
	const pendingCad = new Set<string>();
	const checkedTarget = (target: unknown) => checkJson(targetInput, target);

	function access(input: unknown) {
		const target = checkedTarget(input);
		const resolved = host.resolve(target);
		return { target, ...resolved, service: openCollaboration(resolved.context, hooks) };
	}

	function active(input: unknown) {
		const result = access(input);
		if (result.state !== "active") throw new CollaborationError("TARGET_INACTIVE");
		return result;
	}

	function audit(accessed: ReturnType<typeof access>, requestId: unknown) {
		const { service, target } = accessed;
		let local = service.getLocalHistory(requestId);
		const pending = [...local.decisions.values()].find(decision => decision.status === "applying");
		if (pending?.status === "applying") {
			const { intent } = pending;
			// Read evidence from the actual task index; never retry a checkpoint write.
			const proof = host.adoptionProof(target, intent.adoptionId);
			const matches = proof?.beforeFingerprint === intent.beforeFingerprint && proof.afterFingerprint === intent.afterFingerprint;
			service.finishAdoption(bindingOf(current(local.history)), intent, matches ? "applied" : "uncertain");
			local = service.getLocalHistory(requestId);
		}
		for (const record of local.continuations.values()) {
			if (record.finished || !continuationHost || continuationHost.isActive(record.intent.attemptId)) continue;
			const candidate = local.history.candidates.find(item => item.resultId === record.intent.resultId)!;
			const binding = bindingOf(candidate);
			const attempt = { resultId: record.intent.resultId, attemptId: record.intent.attemptId, recordedAt: new Date().toISOString() };
			const saved = savedContinuationRun(accessed.context.projectDir, record);
			if (saved && !record.runId) service.recordContinuation(binding, { kind: "continuation_run", ...attempt, runId: saved.runId });
			service.recordContinuation(binding, { kind: "continuation_finished", ...attempt, outcome: "uncertain",
				...(saved ? { runState: saved.state } : {}), message: saved
					? "A saved run was recovered after interruption. Open it to inspect the results and verification checks."
					: "The continuation was interrupted. Inspect the original task and saved case before starting another simulation." });
			local = service.getLocalHistory(requestId);
		}
		return local;
	}

	function shared(accessed: ReturnType<typeof active>, rawBinding: unknown) {
		const binding = checkJson(requestBinding, rawBinding);
		const local = accessed.service.getLocalHistory(binding.requestId);
		const snapshot = current(local.history);
		if (hashJson(binding) !== hashJson(bindingOf(snapshot))) throw new CollaborationError("REVISION_CONFLICT");
		if (local.history.status !== "published") throw new CollaborationError(local.history.status === "draft" ? "NOT_SHARED" : "REVOKED");
		return { binding, local, snapshot };
	}

	function basis(target: CollaborationTarget, snapshot: RequestSnapshot) {
		const value = host.basis(target, snapshot.shared);
		if (hashBasis(value) !== snapshot.baseFingerprint) throw new CollaborationError("REVISION_CONFLICT");
		return value;
	}

	function matchCandidate<T extends { resultId: string; requestRevision: number }>(candidates: T[], resultId: unknown, revision?: number): T {
		const id = checkJson(recordId, resultId);
		const candidate = candidates.find(item => item.resultId === id);
		if (!candidate) throw new CollaborationError("NOT_SHARED");
		if (revision !== undefined && candidate.requestRevision !== revision) throw new CollaborationError("REVISION_CONFLICT");
		return candidate;
	}

	function checkedInstructions(input: unknown): string {
		if (input === undefined) return "";
		if (typeof input !== "string" || input.length > 4000) throw new Error("Use at most 4000 characters for local continuation instructions.");
		return input.trim();
	}

	function requireContinuation(target: CollaborationTarget): LocalContinuationHost {
		if (!continuationHost) throw new Error("Simulation continuation is unavailable in this workbench.");
		continuationHost.assertReady(target);
		return continuationHost;
	}

	function cadTarget(input: unknown, rawBinding: unknown, resultId: unknown) {
		const accessed = active(input);
		host.assertCadIdle(accessed.target);
		const { binding, local, snapshot } = shared(accessed, rawBinding);
		const currentBasis = basis(accessed.target, snapshot);
		const candidate = matchCandidate(local.history.candidates, resultId, binding.requestRevision);
		if (candidate.proposal.kind !== "cad" || snapshot.kind !== "cad") throw new Error("Select a CAD revision candidate.");
		if (local.decisions.has(candidate.resultId)) throw new CollaborationError("REVISION_CONFLICT");
		return { accessed, binding, snapshot, currentBasis, candidate,
			saved: local.validations.find(item => item.validation.resultId === candidate.resultId),
			key: hashJson({ binding, resultId: candidate.resultId, contentHash: candidate.contentHash }) };
	}

	async function validateCad(input: unknown, rawBinding: unknown, resultId: unknown, manual: boolean) {
		if (!cadHost) throw new Error("CAD candidate validation is unavailable in this workbench.");
		const selected = cadTarget(input, rawBinding, resultId);
		const { accessed, binding, currentBasis, candidate, key, saved } = selected;
		const automatic = automaticStepOf(candidate.proposal);
		const browser = browserStepOf(candidate);
		if (candidate.proposal.kind !== "cad" || (candidate.proposal.cad.kind === "downloadedStep" && !automatic && !browser) !== manual) {
			throw new Error(manual ? "Choose a manual STEP download candidate." : "Use Manual import to select the downloaded STEP.");
		}
		if (saved) return saved;
		if (pendingCad.size) throw new CollaborationError("HOST_BUSY");
		pendingCad.add(key);
		const ticket = manual ? tickets.issue(key) : undefined;
		try {
			const engine = cadHost.engine(accessed.target);
			const check = () => {
				const current = cadTarget(input, rawBinding, resultId);
				if (current.key !== key || current.accessed.context.projectDir !== accessed.context.projectDir ||
					cadHost.engine(accessed.target) !== engine) throw new CollaborationError("REVISION_CONFLICT");
				return current;
			};
			const pickedFile = manual ? await cadHost.pick() : undefined;
			if (manual && !pickedFile) return undefined;
			if (ticket) tickets.consume(ticket, check().key);
			const receivedStep = automatic ? accessed.service.getAutomaticStep(binding, candidate.resultId, currentBasis) : undefined;
			const browserStep = browser?.browserJob ? accessed.service.getBrowserStepFiles(binding, browser.browserJob).candidate?.path : undefined;
			const inspected = await inspectCadCandidate({
				projectDir: accessed.context.projectDir, candidate, basis: currentBasis, engine, pickedFile, receivedStep, browserStep,
				assertCurrent: check,
			});
			const latest = check();
			return latest.accessed.service.validateCadResult(binding, candidate.resultId, latest.currentBasis, inspected);
		} finally {
			if (ticket) tickets.cancel(ticket);
			pendingCad.delete(key);
		}
	}

	const coordinator = {
		processingCad: () => pendingCad.size > 0,
		overview() {
			const tasks = host.tasks();
			return { ...tasks, options: host.options({ project: tasks.project, taskId: tasks.activeId }) };
		},
		preview(input: unknown): CollaborationPreview {
			preview = undefined;
			const selection: CollaborationSelection = checkJson(selectionInput, input);
			if (selection.revise) shared(active(selection.target), selection.revise);
			const { draft, basis } = host.build(selection);
			const id = randomUUID(), baseFingerprint = hashBasis(basis);
			preview = { id, selection, draftHash: hashJson(draft), baseFingerprint, expires: Date.now() + previewLifetime };
			return { id, draft, baseFingerprint };
		},
		publish(input: unknown): RequestBinding {
			const id = checkJson(recordId, input);
			if (!preview || preview.id !== id || Date.now() >= preview.expires) throw new Error("Preview the current sharing choices again before publishing.");
			const { selection, draftHash, baseFingerprint } = preview;
			const { service } = active(selection.target);
			const built = host.build(selection);
			if (hashBasis(built.basis) !== baseFingerprint || hashJson(built.draft) !== draftHash) {
				preview = undefined;
				throw new CollaborationError("REVISION_CONFLICT");
			}
			const snapshot = selection.revise
				? service.revise(selection.revise, built.draft, built.basis)
				: service.publish(preview.pendingBinding ??= bindingOf(service.createDraft(built.draft, built.basis)), built.basis);
			preview = undefined;
			return bindingOf(snapshot);
		},
		publishSavedDraft(input: unknown, rawBinding: unknown): RequestBinding {
			const accessed = active(input);
			host.assertCadIdle(accessed.target);
			const binding = checkJson(requestBinding, rawBinding);
			const history = accessed.service.getHistory(binding.requestId);
			const snapshot = current(history);
			if (history.status !== "draft" || snapshot.kind !== "cad") throw new CollaborationError("REVISION_CONFLICT");
			return bindingOf(accessed.service.publish(binding, basis(accessed.target, snapshot)));
		},
		list(input: unknown, offset: unknown = 0): CollaborationRequestPage {
			const { service } = access(input);
			if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new CollaborationError("VALIDATION_FAILED");
			const ids = service.listRequestIds();
			return {
				requests: ids.slice(offset, offset + pageSize).map(id => requestItem(service.getHistory(id))),
				...(offset + pageSize < ids.length ? { nextOffset: offset + pageSize } : {}),
			};
		},
		details(input: unknown, requestId: unknown): CollaborationDetails {
			const accessed = access(input);
			const local = audit(accessed, requestId);
			const { history, validations, decisions } = local;
			const snapshot = current(history);
			let blockedReason: string | undefined;
			let cadSourceAvailable = false;
			let cadAutomaticStep: CollaborationDetails["cadAutomaticStep"];
			switch (accessed.state) {
				case "archived": blockedReason = "Restore and open the original archived task to use this handoff."; break;
				case "deleted": blockedReason = "Restore and open the original deleted task to use this handoff."; break;
				case "inactive": blockedReason = "Open the original task to use this handoff."; break;
			}
			if (!blockedReason) {
				if (history.status !== "published") {
					blockedReason = history.status === "draft" ? "This draft was not published." : "This handoff is no longer shared.";
				} else {
					try {
						const taskBasis = host.basis(accessed.target, snapshot.shared);
						const fingerprint = hashBasis(taskBasis);
						cadSourceAvailable = fingerprint === snapshot.baseFingerprint && snapshot.kind === "cad" && !!originalStep(taskBasis);
						if (cadSourceAvailable) cadAutomaticStep = automaticStepAvailability(accessed.context.projectDir, taskBasis);
						if (fingerprint !== snapshot.baseFingerprint) {
							const applied = history.candidates.some(item => {
								if (item.requestRevision !== snapshot.requestRevision) return false;
								return decisions.get(item.resultId)?.status === "applied";
							});
							blockedReason = applied
								? "This revision was adopted. Preview a new revision to share the current task setup."
								: localDetails.REVISION_CONFLICT;
						}
					} catch (error) {
						if (error instanceof CollaborationError && ["STORAGE_CORRUPT", "STORAGE_FAILED"].includes(error.code)) throw error;
						blockedReason = collaborationMessage(error);
					}
				}
			}
			return {
				request: requestItem(history),
				snapshot,
				revisions: history.snapshots.map(item => ({ revision: item.requestRevision, createdAt: item.createdAt, contentHash: item.contentHash })),
				targetState: accessed.state,
				candidates: history.candidates.map(item => ({
					resultId: item.resultId,
					revision: item.requestRevision,
					kind: item.proposal.kind,
					receivedAt: item.receivedAt,
					validation: validations.find(saved => saved.validation.resultId === item.resultId)?.validation.status,
					decision: decisions.get(item.resultId)?.status ?? "none",
				})),
				blockedReason,
				cadSourceAvailable,
				cadAutomaticStep,
			};
		},
		result(input: unknown, requestId: unknown, resultId: unknown): CollaborationResult {
			const accessed = access(input);
			const local = audit(accessed, requestId);
			const candidate = matchCandidate(local.history.candidates, resultId);
			const validation = local.validations.find(item => item.validation.resultId === candidate.resultId);
			const decision = local.decisions.get(candidate.resultId)?.status ?? "none";
			const snapshot = current(local.history);
			let adoptionBlockedReason: string | undefined;
			let continuationBlockedReason: string | undefined;
			if (decision === "none" && accessed.state === "active" && local.history.status === "published" &&
				candidate.requestRevision === snapshot.requestRevision && validation?.validation.status === "ready" &&
				validation.validation.changes.length) {
				try { host.checkChanges(accessed.target, snapshot.shared, validation, candidate); }
				catch (error) { adoptionBlockedReason = collaborationMessage(error); }
			}
			const record = local.continuations.get(candidate.resultId);
			if (accessed.state === "active" && candidate.requestRevision === snapshot.requestRevision &&
				(!record || record.retryable || canCorrectContinuation(record)) && validation?.validation.status === "ready" && validation.validation.changes.length &&
				(decision === "applied" || (decision === "none" && local.history.status === "published"))) {
				try {
					requireContinuation(accessed.target);
					const adopted = local.decisions.get(candidate.resultId);
					if (adopted?.status === "applied") {
						assertContinuationBasis(host.basis(accessed.target, snapshot.shared), adopted.intent.afterFingerprint,
							candidate.proposal.kind === "cad" && canCorrectContinuation(record));
					}
				} catch (error) { continuationBlockedReason = collaborationMessage(error); }
			}
			const saved = record && savedContinuationRun(accessed.context.projectDir, record);
			const cad = validation?.validation.changes.find(change => change.kind === "cadRevision");
			const cadMappingOptions = cad && decision === "none" && accessed.state === "active" && !adoptionBlockedReason &&
				candidate.requestRevision === snapshot.requestRevision && local.history.status === "published"
				? { cadMaterials: host.mappingOptions(accessed.target), cadContacts: cadContacts(cad.bodies) } : {};
			return { candidate, validation, decision, adoptionBlockedReason, continuationBlockedReason, ...cadMappingOptions, ...(record ? { continuation: {
				attemptId: record.intent.attemptId,
				status: record.finished && record.status === "started" ? "completed" : record.status,
				stage: record.stage, active: continuationHost?.isActive(record.intent.attemptId),
				canCorrect: canCorrectContinuation(record),
				message: record.message, retryable: record.retryable, runId: record.runId,
				runState: record.runState ?? saved?.state ?? (record.runId && !record.finished ? "running" : undefined),
				runAvailable: !!saved && saved.runId === record.runId && saved.state !== "failed" && saved.state !== "diverged",
			} } : {}) };
		},
		validate(input: unknown, rawBinding: unknown, resultId: unknown) {
			const accessed = active(input);
			const { binding, snapshot } = shared(accessed, rawBinding);
			const candidate = accessed.service.getResult(binding, resultId);
			if (candidate.proposal.kind === "cad") return validateCad(input, rawBinding, resultId, false).then(report => {
				if (!report) throw new CollaborationError("VALIDATION_FAILED");
				return report;
			});
			return accessed.service.validateResult(binding, resultId, basis(accessed.target, snapshot));
		},
		importCad(input: unknown, rawBinding: unknown, resultId: unknown) {
			return validateCad(input, rawBinding, resultId, true);
		},
		async importBrowserCadModel(input: unknown, rawBinding: unknown, resultId: unknown) {
			const selected = cadTarget(input, rawBinding, resultId);
			const { accessed, binding, candidate, currentBasis, key } = selected;
			const browser = browserStepOf(candidate);
			const source = originalStep(currentBasis);
			if (!browser?.browserJob || !source) throw new Error("Choose a STEP received through the browser handoff.");
			if (pendingCad.size) throw new CollaborationError("HOST_BUSY");
			const checkTask = host.cadSelection(accessed.target);
			const retained = () => {
				const { job, candidate: file } = accessed.service.getBrowserStepFiles(binding, browser.browserJob!);
				if (job.status !== "received" || !file || job.result?.resultId !== candidate.resultId ||
					job.result.contentHash !== candidate.contentHash || job.initial.source.sha256 !== source.sha256 || browser.sha256 === source.sha256 ||
					job.returnFile?.candidate.sha256 !== browser.sha256 || job.returnFile.candidate.sizeBytes !== browser.sizeBytes ||
					file.sizeBytes !== browser.sizeBytes) throw new CollaborationError("VALIDATION_FAILED");
				return file.path;
			};
			const receivedStep = retained();
			pendingCad.add(key);
			try {
				return await importBrowserCadModel({ projectDir: accessed.context.projectDir, resultId: candidate.resultId, receivedStep,
					identity: { sha256: browser.sha256, sizeBytes: browser.sizeBytes }, assertCurrent() {
						checkTask();
						const current = cadTarget(input, binding, resultId);
						if (current.key !== key || current.accessed.context.projectDir !== accessed.context.projectDir || retained() !== receivedStep) {
							throw new CollaborationError("REVISION_CONFLICT");
						}
					} });
			} finally { pendingCad.delete(key); }
		},
		async saveCadSource(input: unknown, rawBinding: unknown) {
			if (!cadHost) throw new Error("STEP export is unavailable in this workbench.");
			const getSource = () => {
				const accessed = active(input);
				host.assertCadIdle(accessed.target);
				const { snapshot } = shared(accessed, rawBinding);
				const source = snapshot.kind === "cad" && originalStep(basis(accessed.target, snapshot));
				if (!source) throw new Error("Select a CAD handoff with an original STEP.");
				return { projectDir: accessed.context.projectDir, source };
			};
			getSource();
			const destination = await cadHost.save();
			if (!destination) return false;
			const { projectDir, source } = getSource();
			saveOriginalStep(projectDir, source, destination);
			return true;
		},
		reject(input: unknown, rawBinding: unknown, resultId: unknown) {
			const accessed = active(input);
			const { binding } = shared(accessed, rawBinding);
			accessed.service.rejectResult(binding, resultId);
		},
		adopt(input: unknown, rawBinding: unknown, resultId: unknown, reviewedWarnings: unknown, rawMapping?: unknown) {
			if (typeof reviewedWarnings !== "boolean") throw new CollaborationError("VALIDATION_FAILED");
			const accessed = active(input);
			const expected = checkJson(requestBinding, rawBinding);
			// A retry after a completed local write may return its receipt without reusing a stale basis.
			const existing = audit(accessed, expected.requestId);
			const candidate = matchCandidate(existing.history.candidates, resultId, expected.requestRevision);
			if (hashJson(bindingOf(candidate)) !== hashJson(expected)) throw new CollaborationError("REVISION_CONFLICT");
			const decision = existing.decisions.get(candidate.resultId);
			if (decision?.status === "applied" || decision?.status === "uncertain") return decision.status;
			if (decision) throw new Error("This result was rejected. Choose another candidate.");
			const { binding, snapshot } = shared(accessed, expected);
			const validation = accessed.service.validateResult(binding, candidate.resultId, basis(accessed.target, snapshot));
			if (validation.validation.status !== "ready") throw new Error("Resolve the validation issues before adopting this candidate.");
			if (!validation.validation.changes.length) throw new Error("This result is saved locally and has no settings to adopt.");
			if (!reviewedWarnings && validation.validation.issues.some(issue => issue.severity === "warning")) {
				throw new Error("Review the warnings in ThermalSim before adopting this candidate.");
			}
			const adoptionId = randomUUID();
			const mapping = rawMapping === undefined ? undefined : checkJson(cadMapping, rawMapping);
			const prepared = host.prepare(accessed.target, snapshot.shared, validation, candidate, adoptionId, mapping);
			const intent = {
				adoptionId,
				resultId: candidate.resultId,
				beforeFingerprint: hashBasis(prepared.before),
				afterFingerprint: hashBasis(prepared.after),
				validationRecordHash: validation.manifest.files["record.json"],
				reviewedWarnings,
				createdAt: new Date().toISOString(),
			};
			accessed.service.beginAdoption(binding, intent);
			try { prepared.commit(); }
			catch (cause) {
				throw new Error(`The task checkpoint could not be confirmed. Refresh the result to verify the saved state. ${collaborationMessage(cause)}`, { cause });
			}
			try { return accessed.service.finishAdoption(binding, intent, "applied"); }
			catch (cause) {
				throw new Error("The task checkpoint was saved, but its receipt could not be confirmed. Refresh the result to verify the saved state.", { cause });
			}
		},
		adoptAndContinue(input: unknown, rawBinding: unknown, resultId: unknown, reviewedWarnings: unknown, rawInstructions?: unknown, rawMapping?: unknown): void {
			const instructions = checkedInstructions(rawInstructions);
			const accessed = active(input);
			const expected = checkJson(requestBinding, rawBinding);
			const local = audit(accessed, expected.requestId);
			const candidate = matchCandidate(local.history.candidates, resultId, expected.requestRevision);
			if (hashJson(bindingOf(candidate)) !== hashJson(expected)) throw new CollaborationError("REVISION_CONFLICT");
			if (candidate.proposal.kind === "cad") throw new Error("Adopt the CAD mapping in ThermalSim before continuing the simulation.");
			if (local.continuations.has(candidate.resultId)) return;
			requireContinuation(accessed.target);
			if (coordinator.adopt(input, expected, candidate.resultId, reviewedWarnings, rawMapping) !== "applied") {
				throw new Error("The task adoption could not be confirmed. Refresh the candidate to review its status.");
			}
			coordinator.continueSimulation(input, expected, candidate.resultId, instructions);
		},
		continueSimulation(input: unknown, rawBinding: unknown, resultId: unknown, rawInstructions?: unknown, rawPreviousAttemptId?: unknown): void {
			const instructions = checkedInstructions(rawInstructions);
			const previousAttemptId = rawPreviousAttemptId === undefined ? undefined : checkJson(recordId, rawPreviousAttemptId);
			if (previousAttemptId && !instructions) throw new Error("Enter the corrected instructions before continuing.");
			const accessed = active(input);
			const binding = checkJson(requestBinding, rawBinding);
			const local = audit(accessed, binding.requestId);
			const snapshot = current(local.history);
			const candidate = matchCandidate(local.history.candidates, resultId, binding.requestRevision);
			if (hashJson(bindingOf(candidate)) !== hashJson(binding) || hashJson(bindingOf(snapshot)) !== hashJson(binding)) {
				throw new CollaborationError("REVISION_CONFLICT");
			}
			const prior = local.continuations.get(candidate.resultId);
			if (previousAttemptId) {
				if (!canCorrectContinuation(prior) || prior.intent.attemptId !== previousAttemptId) throw new CollaborationError("REVISION_CONFLICT");
			} else if (prior && !prior.retryable) return;
			const decision = local.decisions.get(candidate.resultId);
			const validation = local.validations.find(item => item.validation.resultId === candidate.resultId);
			if (decision?.status !== "applied" || !validation) throw new Error("Adopt this candidate into the original task before continuing.");
			assertContinuationBasis(host.basis(accessed.target, snapshot.shared), decision.intent.afterFingerprint,
				candidate.proposal.kind === "cad" && previousAttemptId !== undefined);
			requireContinuation(accessed.target).start({ target: accessed.target, binding, adoption: decision.intent, candidate, validation, service: accessed.service, instructions,
				shared: snapshot.shared, previousAttemptId });
		},
		revoke(input: unknown, rawBinding: unknown) {
			const accessed = access(input);
			const binding = checkJson(requestBinding, rawBinding);
			audit(accessed, binding.requestId);
			accessed.service.revoke(binding);
		},
		instructions(input: unknown, rawBinding: unknown, automaticStep = false): string {
			const accessed = active(input);
			const { binding, snapshot } = shared(accessed, rawBinding);
			basis(accessed.target, snapshot);
			return [
				"Use the authorized ThermalSim connection to open this shared handoff:",
				JSON.stringify(binding, null, 2),
				"Read only the context shared for this request. Discuss it with me, then submit a candidate for review in ThermalSim.",
				...(snapshot.kind === "cad" ? [automaticStep
					? "Call get_handoff_step with the binding above. Decode gzipBase64 with Python gzip and base64, and check the source byte count and SHA-256 before editing. Generate a separate self-contained STEP and compute its byte count and SHA-256. Call submit_handoff_step with the same binding, both file identities and the actual generated file attached to the file parameter. Keep the same idempotency key and proposal when retrying. I will validate and adopt the candidate locally."
					: "For a generated STEP, make it available for download and submit its exact size in bytes and SHA-256 with submit_cad_proposal. I will import the downloaded STEP manually in ThermalSim. A local plane split can be proposed with axis and positionMm."] : []),
			].join("\n\n");
		},
	};
	return coordinator;
}
