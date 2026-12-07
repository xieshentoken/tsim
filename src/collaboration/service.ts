import { randomUUID } from "node:crypto";
import { applyBrowserStep, browserStepChange, browserStepOf, type BrowserStepChange } from "./browser-step.ts";
import {
	CollaborationError, bindingOf, candidateSubmission, draftInput, fingerprintBasis, maxCandidates,
	maxExplanationBytes, receiptOf, recordId, requestBinding, schemaVersion, strictObject,
	type CandidateResult, type CandidateSubmission, type FingerprintBasis, type Receipt, type RequestBinding, type RequestSnapshot,
} from "./contracts.ts";
import { Type } from "typebox";
import { adoptionIntent, applyDecision, hasAdoptionForRevision, hasPendingDecision, type AdoptionIntent } from "./decision.ts";
import { applyContinuation, continuationChange, type ContinuationRecord } from "./continuation.ts";
import { checkJson, hashJson } from "./json.ts";
import type { BrowserStepArtifact, CommitHooks, LocalTaskContext, StepArtifact } from "./sidecar-fs.ts";
import { automaticStepBytes, automaticStepOf, identifyStepBytes, stepBytesMatch } from "./step-artifact.ts";
import { openCollaborationStore, type RequestHistory } from "./store.ts";
import { evaluateCandidate } from "./validation/check.ts";
import type { ValidationResult } from "./validation/contracts.ts";
import { cadEvidenceMatches, cadRevision, maxAutomaticStepBytes, maxCadCandidateBytes, type AutomaticStepIdentity } from "./cad.ts";

export type { LocalTaskContext } from "./sidecar-fs.ts";

const attempts = 8;
const referenceSelection = strictObject({
	referenceId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
	excerptIndex: Type.Integer({ minimum: 0, maximum: 63 }),
});

function sortIdentified<T>(entries: T[], idOf: (entry: T) => string): T[] {
	if (new Set(entries.map(idOf)).size !== entries.length) throw new CollaborationError("VALIDATION_FAILED");
	return entries.toSorted((left, right) => {
		const a = idOf(left), b = idOf(right);
		return a < b ? -1 : a > b ? 1 : 0;
	});
}

function normalizedBasis(input: unknown): FingerprintBasis {
	const basis = checkJson(fingerprintBasis, input);
	return {
		...basis,
		cadFiles: sortIdentified(basis.cadFiles, file => file.fileId),
		selectedReferences: sortIdentified(basis.selectedReferences, reference => reference.referenceId),
	};
}

export function hashBasis(input: unknown): string {
	return hashJson(normalizedBasis(input));
}

function latest(history: RequestHistory): RequestSnapshot {
	return history.snapshots[history.snapshots.length - 1];
}

function checkVersion(current: RequestBinding, expected: RequestBinding): void {
	if (expected.requestRevision !== current.requestRevision || expected.baseFingerprint !== current.baseFingerprint) {
		throw new CollaborationError("REVISION_CONFLICT");
	}
}

function checkBaseline(current: RequestBinding, baseline: unknown): FingerprintBasis {
	const normalized = normalizedBasis(baseline);
	if (hashJson(normalized) !== current.baseFingerprint) throw new CollaborationError("REVISION_CONFLICT");
	return normalized;
}

function sharedVersion(history: RequestHistory, expected: RequestBinding): RequestSnapshot {
	if (history.status === "draft") throw new CollaborationError("NOT_SHARED");
	if (history.status === "cancelled" || history.status === "closed") throw new CollaborationError("REVOKED");
	const current = latest(history);
	checkVersion(current, expected);
	return current;
}

function sharedResult(history: RequestHistory, expected: RequestBinding, id: string) {
	const current = sharedVersion(history, expected);
	const candidate = history.candidates.find(item => item.resultId === id);
	if (!candidate) throw new CollaborationError("NOT_SHARED");
	checkVersion(candidate, expected);
	return { current, candidate };
}

function matchCadSource(basis: FingerprintBasis, sha256: string): void {
	if (basis.cadFiles.length !== 1 || basis.cadFiles[0].contentHash !== sha256) {
		throw new CollaborationError("REVISION_CONFLICT");
	}
}

/** Local handoff API. The host supplies the task selection and baseline outside any remote payload. */
export function openCollaboration(context: LocalTaskContext, hooks?: CommitHooks) {
	if (!context || typeof context.homeRoot !== "string" || typeof context.projectDir !== "string" || typeof context.taskId !== "string") {
		throw new CollaborationError("TARGET_INACTIVE");
	}
	// Identifiers are stable within this isolated home and never decoded into filesystem paths.
	const projectId = hashJson({ project: context.projectDir });
	const taskId = hashJson({ projectId, task: context.taskId });
	const scope = Object.freeze({ projectId, taskId });
	const store = openCollaborationStore(context, scope, hooks);
	type Change = Parameters<typeof store.append>[2];
	type Loaded = NonNullable<ReturnType<typeof store.read>>;

	function checkedScope(input: RequestBinding): void {
		if (input.projectId !== projectId || input.taskId !== taskId) throw new CollaborationError("UNAUTHORIZED");
	}
	function load(requestId: string) {
		const loaded = store.read(requestId);
		if (!loaded) throw new CollaborationError("NOT_SHARED");
		return loaded;
	}
	function binding(input: unknown): RequestBinding {
		const value = checkJson(requestBinding, input);
		checkedScope(value);
		return value;
	}
	function mutate<T>(requestId: string, decide: (history: RequestHistory, loaded: Loaded) => { change?: Change; result: T; step?: StepArtifact; browserStep?: BrowserStepArtifact }): T {
		for (let attempt = 0; attempt < attempts; attempt++) {
			const previous = load(requestId);
			const { change, result, step, browserStep } = decide(previous.history, previous);
			if (!change || store.append(requestId, previous, change, step, browserStep)) return result;
		}
		throw new CollaborationError("HOST_BUSY");
	}
	function snapshot(requestId: string, requestRevision: number, input: unknown, baseline: unknown): RequestSnapshot {
		const draft = checkJson(draftInput, input);
		const basis = normalizedBasis(baseline);
		const sharedReferences = sortIdentified(draft.shared.references.map(({ referenceId, contentHash }) => ({ referenceId, contentHash })),
			reference => reference.referenceId);
		if (hashJson(sharedReferences) !== hashJson(basis.selectedReferences)) throw new CollaborationError("VALIDATION_FAILED");
		const body = {
			...draft, ...scope, requestId, requestRevision,
			createdAt: new Date().toISOString(),
			baseFingerprint: hashJson(basis),
		};
		return { ...body, contentHash: hashJson(body) };
	}

	function validateResult(input: unknown, resultId: unknown, currentBasis: unknown, rawCad?: unknown): ValidationResult {
		const expected = binding(input);
		const id = checkJson(recordId, resultId);
		for (let attempt = 0; attempt < attempts; attempt++) {
			const loaded = load(expected.requestId);
			const { current, candidate } = sharedResult(loaded.history, expected, id);
			const basis = checkBaseline(current, currentBasis);
			const prior = loaded.validations.find(item => item.validation.resultId === id);
			if (prior) return prior;
			let cad;
			if (candidate.proposal.kind === "cad") {
				const proposal = candidate.proposal;
				cad = checkJson(cadRevision, rawCad);
				const sourceHash = basis.cadFiles[0]?.contentHash;
				if (current.kind !== "cad" || loaded.decisions.has(id) ||
					(proposal.cad.kind === "axisPlaneSplit" && basis.cadFiles.length !== 1) ||
					!cadEvidenceMatches({ ...candidate, proposal }, cad, sourceHash) || cad.sha256 === sourceHash) {
					throw new CollaborationError("VALIDATION_FAILED");
				}
			} else if (rawCad !== undefined) throw new CollaborationError("VALIDATION_FAILED");
			const validation = evaluateCandidate(current, candidate, basis, cad);
			const saved = store.appendValidation(expected.requestId, loaded, validation);
			if (saved) return saved;
		}
		throw new CollaborationError("HOST_BUSY");
	}
	function end(input: unknown, kind: "closed" | "cancelled") {
		const expected = binding(input);
		return mutate(expected.requestId, (history, loaded) => {
			checkVersion(latest(history), expected);
			if (hasPendingDecision(loaded.decisions)) throw new CollaborationError("HOST_BUSY");
			if (history.status === kind) return { result: kind };
			if (history.status === "cancelled" || history.status === "closed") throw new CollaborationError("REVOKED");
			if (history.status === "draft" && kind === "closed") throw new CollaborationError("NOT_SHARED");
			return { change: { kind }, result: kind };
		});
	}
	function getShared(input: unknown): RequestSnapshot {
		const expected = binding(input);
		return sharedVersion(load(expected.requestId).history, expected);
	}

	function checkedSubmission(input: unknown): CandidateSubmission {
		const submission = checkJson(candidateSubmission, input);
		checkedScope(submission);
		if (Buffer.byteLength(submission.proposal.markdown) > maxExplanationBytes) throw new CollaborationError("VALIDATION_FAILED");
		const cad = submission.proposal.kind === "cad" && submission.proposal.cad;
		if (cad && cad.kind === "downloadedStep" && (cad.browserJob || cad.sizeBytes > maxCadCandidateBytes)) throw new CollaborationError("VALIDATION_FAILED");
		return submission;
	}

	function submissionBasis(submission: CandidateSubmission, currentBasis: unknown, history: RequestHistory): FingerprintBasis {
		const current = sharedVersion(history, bindingOf(submission));
		const basis = checkBaseline(current, currentBasis);
		if (submission.proposal.kind === "cad" && (current.kind !== "cad" ||
			(submission.proposal.cad.kind === "axisPlaneSplit" && basis.cadFiles.length !== 1))) {
			throw new CollaborationError("VALIDATION_FAILED");
		}
		return basis;
	}

	function priorReceipt(submission: CandidateSubmission, contentHash: string, history: RequestHistory): Receipt | undefined {
		const prior = history.candidates.find(item => item.idempotencyKey === submission.idempotencyKey);
		if (!prior) return undefined;
		if (prior.contentHash !== contentHash || prior.requestRevision !== submission.requestRevision) {
			throw new CollaborationError("IDEMPOTENCY_CONFLICT");
		}
		return receiptOf(prior);
	}

	function automaticSource(current: RequestSnapshot, currentBasis: unknown, loaded: Loaded) {
		const source = loaded.automaticSources.get(current.requestRevision);
		if (current.kind !== "cad" || !source) throw new CollaborationError("NOT_SHARED");
		matchCadSource(checkBaseline(current, currentBasis), source.sha256);
		return source;
	}

	function checkAutomaticSubmission(submission: CandidateSubmission, currentBasis: unknown, loaded: Loaded) {
		const auto = automaticStepOf(submission.proposal);
		if (!auto || auto.step.sizeBytes > maxAutomaticStepBytes) throw new CollaborationError("VALIDATION_FAILED");
		const current = sharedVersion(loaded.history, bindingOf(submission));
		const source = automaticSource(current, currentBasis, loaded);
		if (source.sha256 !== auto.source.sourceSha256 || source.sizeBytes !== auto.source.sourceSizeBytes ||
			source.sha256 === auto.step.sha256) throw new CollaborationError("VALIDATION_FAILED");
		return auto;
	}

	function submitCandidate(input: unknown, currentBasis: unknown, bytes?: Buffer): Receipt {
		const submission = checkedSubmission(input);
		const contentHash = hashJson(submission.proposal);
		if (!bytes && automaticStepOf(submission.proposal)) throw new CollaborationError("VALIDATION_FAILED");
		return mutate(submission.requestId, (history, loaded) => {
			if (bytes) {
				const { step } = checkAutomaticSubmission(submission, currentBasis, loaded);
				if (!stepBytesMatch(bytes, step)) throw new CollaborationError("VALIDATION_FAILED");
			} else submissionBasis(submission, currentBasis, history);
			const prior = priorReceipt(submission, contentHash, history);
			if (prior) return { result: prior };
			if (history.candidates.length >= maxCandidates) throw new CollaborationError("LIMIT_EXCEEDED");
			const candidate: CandidateResult = {
				...submission, resultId: randomUUID(), contentHash,
				status: "received", receivedAt: new Date().toISOString(),
			};
			return {
				change: { kind: "received", candidate },
				result: receiptOf(candidate),
				...(bytes ? { step: { name: "received.step" as const, bytes } } : {}),
			};
		});
	}

	return {
		scope,
		getBrowserSteps(input: unknown) {
			const expected = binding(input);
			const loaded = load(expected.requestId);
			const snapshot = loaded.history.snapshots.find(item => item.requestRevision === expected.requestRevision);
			if (!snapshot || hashJson(bindingOf(snapshot)) !== hashJson(expected)) throw new CollaborationError("REVISION_CONFLICT");
			return [...loaded.browserJobs.values()].filter(job => job.initial.binding.requestRevision === expected.requestRevision);
		},
		getBrowserStepFiles(input: unknown, nonce: string) {
			const expected = binding(input);
			const loaded = load(expected.requestId);
			const job = loaded.browserJobs.get(nonce);
			if (!job || hashJson(job.initial.binding) !== hashJson(expected)) throw new CollaborationError("NOT_SHARED");
			return { job, source: loaded.browserSources.get(nonce)!, candidate: job.result && loaded.browserCandidates.get(job.result.resultId) };
		},
		recordBrowserStep(input: unknown, rawChange: BrowserStepChange, currentBasis?: unknown, artifactPath?: string, beforeCommit?: () => void) {
			const expected = binding(input);
			const change = checkJson(browserStepChange, rawChange);
			return mutate(expected.requestId, (history, loaded) => {
				const initial = change.kind === "browser_prepared" ? change : loaded.browserJobs.get(change.nonce)?.initial;
				if (!initial || hashJson(initial.binding) !== hashJson(expected)) throw new CollaborationError("REVISION_CONFLICT");
				if (change.kind !== "browser_cancelled" && change.kind !== "browser_expired") {
					const current = sharedVersion(history, expected);
					matchCadSource(checkBaseline(current, currentBasis), initial.source.sha256);
				}
				const job = applyBrowserStep(history, new Map(loaded.browserJobs), change);
				let browserStep: BrowserStepArtifact | undefined;
				if (change.kind === "browser_prepared") {
					if (!artifactPath) throw new CollaborationError("VALIDATION_FAILED");
					browserStep = { name: "browser-source.step", path: artifactPath, ...change.source, beforeCommit };
				} else if (change.kind === "browser_received") {
					const cad = browserStepOf(change.candidate);
					if (!cad || !artifactPath || history.candidates.length >= maxCandidates || change.candidate.contentHash !== hashJson(change.candidate.proposal) ||
						history.candidates.some(prior => prior.resultId === change.candidate.resultId || prior.idempotencyKey === change.candidate.idempotencyKey)) {
						throw new CollaborationError("VALIDATION_FAILED");
					}
					browserStep = { name: "browser-received.step", path: artifactPath, sizeBytes: cad.sizeBytes, sha256: cad.sha256, beforeCommit };
				}
				return { change, browserStep, result: job };
			});
		},
		createDraft(input: unknown, baseline: unknown): RequestSnapshot {
			for (let attempt = 0; attempt < attempts; attempt++) {
				const draft = snapshot(randomUUID(), 1, input, baseline);
				if (store.append(draft.requestId, undefined, { kind: "draft", snapshot: draft })) return draft;
			}
			throw new CollaborationError("HOST_BUSY");
		},
		publish(input: unknown, currentBasis: unknown): RequestSnapshot {
			const expected = binding(input);
			return mutate(expected.requestId, history => {
				const current = latest(history);
				checkVersion(current, expected);
				if (history.status !== "draft" && history.status !== "published") throw new CollaborationError("REVOKED");
				checkBaseline(current, currentBasis);
				if (history.status === "published") return { result: current };
				return { change: { kind: "published" }, result: current };
			});
		},
		revise(input: unknown, updated: unknown, baseline: unknown): RequestSnapshot {
			const expected = binding(input);
			return mutate(expected.requestId, (history, loaded) => {
				const current = sharedVersion(history, expected);
				if (hasPendingDecision(loaded.decisions)) throw new CollaborationError("HOST_BUSY");
				const revised = snapshot(current.requestId, current.requestRevision + 1, updated, baseline);
				return { change: { kind: "revised", snapshot: revised }, result: revised };
			});
		},
		close(input: unknown) { return end(input, "closed"); },
		revoke(input: unknown) { return end(input, "cancelled"); },
		/** Trusted host adapters use the full snapshot to check the current basis. */
		getShared,
		getHandoff(input: unknown) {
			const current = getShared(input);
			return {
				...current,
				shared: {
					...current.shared,
					references: current.shared.references.map(({ excerpts, ...reference }) => ({ ...reference, excerptCount: excerpts.length })),
				},
			};
		},
		readReference(input: unknown, referenceId: unknown, excerptIndex: unknown) {
			const current = getShared(input);
			const selected = checkJson(referenceSelection, { referenceId, excerptIndex });
			const reference = current.shared.references.find(item => item.referenceId === selected.referenceId);
			const excerpt = reference?.excerpts[selected.excerptIndex];
			if (!excerpt) throw new CollaborationError("NOT_SHARED");
			return { ...selected, ...excerpt, excerptCount: reference.excerpts.length };
		},
		submit(input: unknown, currentBasis: unknown): Receipt {
			return submitCandidate(input, currentBasis);
		},
		freezeAutomaticStepSource(input: unknown, currentBasis: unknown, rawStep: unknown): AutomaticStepIdentity {
			const expected = binding(input);
			const bytes = automaticStepBytes(rawStep);
			const source = identifyStepBytes(bytes);
			return mutate(expected.requestId, (history, loaded) => {
				const current = sharedVersion(history, expected);
				if (current.kind !== "cad") throw new CollaborationError("NOT_SHARED");
				matchCadSource(checkBaseline(current, currentBasis), source.sha256);
				const prior = loaded.automaticSources.get(expected.requestRevision);
				if (prior) {
					if (!stepBytesMatch(prior.bytes, source)) throw new CollaborationError("STORAGE_CORRUPT");
					return { result: source };
				}
				return { change: { kind: "source_shared", binding: expected, source }, step: { name: "source.step", bytes }, result: source };
			});
		},
		getAutomaticStepSource(input: unknown, currentBasis: unknown) {
			const expected = binding(input);
			const loaded = load(expected.requestId);
			const current = sharedVersion(loaded.history, expected);
			return automaticSource(current, currentBasis, loaded);
		},
		/** Preflight the exact submission; return its receipt if it already committed. */
		getAutomaticStepReceipt(input: unknown, currentBasis: unknown): Receipt | undefined {
			const submission = checkedSubmission(input);
			const loaded = load(submission.requestId);
			checkAutomaticSubmission(submission, currentBasis, loaded);
			const prior = priorReceipt(submission, hashJson(submission.proposal), loaded.history);
			if (!prior && loaded.history.candidates.length >= maxCandidates) throw new CollaborationError("LIMIT_EXCEEDED");
			return prior;
		},
		submitAutomaticStep(input: unknown, currentBasis: unknown, rawStep: unknown): Receipt {
			return submitCandidate(input, currentBasis, automaticStepBytes(rawStep));
		},
		getAutomaticStep(input: unknown, resultId: unknown, currentBasis: unknown): Buffer {
			const expected = binding(input);
			const id = checkJson(recordId, resultId);
			const loaded = load(expected.requestId);
			const { current } = sharedResult(loaded.history, expected, id);
			automaticSource(current, currentBasis, loaded);
			const bytes = loaded.automaticCandidates.get(id);
			if (!bytes) throw new CollaborationError("NOT_SHARED");
			return bytes;
		},
		getResult(input: unknown, resultId: unknown): CandidateResult {
			const expected = binding(input);
			const id = checkJson(recordId, resultId);
			return sharedResult(load(expected.requestId).history, expected, id).candidate;
		},
		getResultState(input: unknown, resultId: unknown) {
			const expected = binding(input);
			const id = checkJson(recordId, resultId);
			const loaded = load(expected.requestId);
			const { candidate } = sharedResult(loaded.history, expected, id);
			return {
				receipt: receiptOf(candidate),
				validation: loaded.validations.find(item => item.validation.resultId === id)?.validation,
				decision: loaded.decisions.get(id),
				continuation: loaded.continuations.get(id),
			};
		},
		validateResult(input: unknown, resultId: unknown, currentBasis: unknown) {
			return validateResult(input, resultId, currentBasis);
		},
		/** Only the trusted native host supplies independently inspected CAD evidence. */
		validateCadResult(input: unknown, resultId: unknown, currentBasis: unknown, inspected: unknown) {
			return validateResult(input, resultId, currentBasis, inspected);
		},
		getValidation(input: unknown, resultId: unknown, currentBasis: unknown): ValidationResult | undefined {
			const expected = binding(input);
			const id = checkJson(recordId, resultId);
			const loaded = load(expected.requestId);
			const { current } = sharedResult(loaded.history, expected, id);
			checkBaseline(current, currentBasis);
			return loaded.validations.find(item => item.validation.resultId === id);
		},
		/** These operations are for the local desktop adapter, never MCP tools. */
		listRequestIds(): string[] { return store.list().sort(); },
		getLocalHistory(requestId: unknown) {
			const { history, validations, decisions, continuations } = load(checkJson(recordId, requestId));
			return { history, validations, decisions, continuations };
		},
		recordContinuation(input: unknown, rawChange: unknown): ContinuationRecord {
			const expected = binding(input);
			const change = checkJson(continuationChange, rawChange);
			const resultId = change.kind === "continuation_intent" ? change.intent.resultId : change.resultId;
			return mutate(expected.requestId, (history, loaded) => {
				const candidate = history.candidates.find(item => item.resultId === resultId);
				if (!candidate) throw new CollaborationError("NOT_SHARED");
				checkVersion(candidate, expected);
				if (change.kind === "continuation_intent") checkVersion(latest(history), expected);
				const records = new Map(loaded.continuations);
				try { applyContinuation(records, loaded.decisions, change); }
				catch (cause) { throw new CollaborationError("REVISION_CONFLICT", { cause }); }
				return { change, result: records.get(resultId)! };
			});
		},
		rejectResult(input: unknown, resultId: unknown): void {
			const expected = binding(input);
			const id = checkJson(recordId, resultId);
			mutate(expected.requestId, (history, loaded) => {
				sharedResult(history, expected, id);
				const prior = loaded.decisions.get(id);
				if (prior?.status === "rejected") return { result: undefined };
				if (prior) throw new CollaborationError("REVISION_CONFLICT");
				return { change: { kind: "rejected", resultId: id, decidedAt: new Date().toISOString() }, result: undefined };
			});
		},
		beginAdoption(input: unknown, rawIntent: unknown): void {
			const expected = binding(input);
			const intent: AdoptionIntent = checkJson(adoptionIntent, rawIntent);
			mutate(expected.requestId, (history, loaded) => {
				sharedResult(history, expected, intent.resultId);
				if (loaded.decisions.has(intent.resultId) || hasAdoptionForRevision(history, loaded.decisions)) {
					throw new CollaborationError("REVISION_CONFLICT");
				}
				const change = { kind: "adoption_intent", intent } as const;
				// Use the same gate as the reader so a bad local plan cannot write an unreadable commit.
				try { applyDecision(new Map(loaded.decisions), change, history, loaded.validations); }
				catch (error) { throw new CollaborationError("VALIDATION_FAILED", { cause: error }); }
				return { change, result: undefined };
			});
		},
		finishAdoption(input: RequestBinding, intent: AdoptionIntent, outcome: "applied" | "uncertain"): "applied" | "uncertain" {
			const expected = binding(input);
			return mutate(expected.requestId, (history, loaded) => {
				sharedResult(history, expected, intent.resultId);
				const prior = loaded.decisions.get(intent.resultId);
				if (!prior || prior.status === "rejected" || hashJson(prior.intent) !== hashJson(intent)) {
					throw new CollaborationError("REVISION_CONFLICT");
				}
				if (prior.status !== "applying") return { result: prior.status };
				return {
					change: { kind: "adoption_finished", resultId: intent.resultId, adoptionId: intent.adoptionId, outcome, decidedAt: new Date().toISOString() },
					result: outcome,
				};
			});
		},
		/** Local audit only: saved decisions from earlier revisions do not become current. */
		getValidationHistory(requestId: unknown): ValidationResult[] {
			return load(checkJson(recordId, requestId)).validations;
		},
		getHistory(requestId: unknown): RequestHistory {
			return load(checkJson(recordId, requestId)).history;
		},
	};
}
