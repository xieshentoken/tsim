import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { automaticStepIdentity, type AutomaticStepIdentity } from "./cad.ts";
import { applyBrowserStep, browserStepChange, browserStepOf, type BrowserStepChange, type BrowserStepHistory } from "./browser-step.ts";
import type { BrowserStepFile } from "./browser-step-file.ts";
import {
	CollaborationError, bindingOf, candidateResult, digest, maxCandidates, maxExplanationBytes,
	requestBinding, requestSnapshot, schemaVersion, strictObject, type CandidateResult, type RequestBinding, type RequestSnapshot,
} from "./contracts.ts";
import { applyDecision, decisionChange, hasPendingDecision, type DecisionChange, type ResultDecision } from "./decision.ts";
import { applyContinuation, continuationChange, isContinuationChange, type ContinuationChange, type ContinuationRecord } from "./continuation.ts";
import { canonicalJson, hashJson, maxRecordBytes } from "./json.ts";
import { openSidecar, type BrowserStepArtifact, type CommitHooks, type LocalTaskContext, type StepArtifact } from "./sidecar-fs.ts";
import { automaticStepOf, stepBytesMatch } from "./step-artifact.ts";
import { encodeManifest, manifestFor } from "./validation/artifacts.ts";
import type { ValidationReport, ValidationResult } from "./validation/contracts.ts";
import { prepareValidation, recoverValidation, validatedChange } from "./validation/record.ts";

const handoffChange = Type.Union([
	strictObject({ kind: Type.Literal("draft"), snapshot: requestSnapshot }),
	strictObject({ kind: Type.Literal("published") }),
	strictObject({ kind: Type.Literal("revised"), snapshot: requestSnapshot }),
	strictObject({ kind: Type.Literal("closed") }),
	strictObject({ kind: Type.Literal("cancelled") }),
	strictObject({ kind: Type.Literal("received"), candidate: candidateResult }),
]);
type HandoffChange = Static<typeof handoffChange>;
const sourceShared = strictObject({
	kind: Type.Literal("source_shared"),
	binding: requestBinding,
	source: automaticStepIdentity,
});
type SourceShared = Static<typeof sourceShared>;
const change = Type.Union([handoffChange, sourceShared, validatedChange, decisionChange, continuationChange, browserStepChange]);
const commitRecord = strictObject({
	schemaVersion: Type.Literal(schemaVersion),
	sequence: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
	previousHash: Type.Union([Type.Null(), digest]),
	change,
	recordHash: digest,
});
type CommitRecord = Static<typeof commitRecord>;
export type TaskScope = Pick<RequestBinding, "projectId" | "taskId">;

export interface RequestHistory {
	status: "draft" | "published" | "closed" | "cancelled";
	snapshots: RequestSnapshot[];
	candidates: CandidateResult[];
}

interface LoadedRequest {
	history: RequestHistory;
	validations: ValidationResult[];
	decisions: Map<string, ResultDecision>;
	continuations: Map<string, ContinuationRecord>;
	automaticSources: Map<number, AutomaticStepIdentity & { bytes: Buffer }>;
	automaticCandidates: Map<string, Buffer>;
	browserJobs: BrowserStepHistory;
	browserSources: Map<string, BrowserStepFile>;
	browserCandidates: Map<string, BrowserStepFile>;
	head: CommitRecord;
}

function corrupt(): never {
	throw new CollaborationError("STORAGE_CORRUPT");
}

function artifactMatches(step: StepArtifact | undefined, name: StepArtifact["name"], identity: AutomaticStepIdentity): step is StepArtifact {
	return step?.name === name && stepBytesMatch(step.bytes, identity);
}

function readCommit(encoded: string, index: number, previousHash: string | null): CommitRecord {
	let parsed: unknown;
	try { parsed = JSON.parse(encoded); }
	catch (error) { throw new CollaborationError("STORAGE_CORRUPT", { cause: error }); }
	if (canonicalJson(parsed, maxRecordBytes, "STORAGE_CORRUPT") !== encoded ||
		!Value.Check(commitRecord, parsed) || parsed.sequence !== index + 1 || parsed.previousHash !== previousHash) corrupt();
	const { recordHash, ...body } = parsed;
	if (hashJson(body) !== recordHash) corrupt();
	return parsed;
}

function checkSnapshot(snapshot: RequestSnapshot, scope: TaskScope, requestId: string, revision: number): void {
	const { contentHash, ...body } = snapshot;
	if (snapshot.projectId !== scope.projectId || snapshot.taskId !== scope.taskId ||
		snapshot.requestId !== requestId || snapshot.requestRevision !== revision || hashJson(body) !== contentHash ||
		new Set(snapshot.shared.references.map(reference => reference.referenceId)).size !== snapshot.shared.references.length) corrupt();
}

/** Replay only the concrete P1 transitions and reject invalid or damaged history. */
function applyChange(history: RequestHistory | undefined, entry: HandoffChange, scope: TaskScope, requestId: string): RequestHistory {
	if (entry.kind === "draft") {
		if (history) corrupt();
		checkSnapshot(entry.snapshot, scope, requestId, 1);
		return { status: "draft", snapshots: [entry.snapshot], candidates: [] };
	}
	if (!history || history.status === "closed" || history.status === "cancelled") corrupt();
	switch (entry.kind) {
		case "published":
			if (history.status !== "draft") corrupt();
			history.status = "published";
			break;
		case "closed":
			if (history.status !== "published") corrupt();
			history.status = "closed";
			break;
		case "cancelled":
			history.status = "cancelled";
			break;
		case "revised":
			if (history.status !== "published") corrupt();
			checkSnapshot(entry.snapshot, scope, requestId, history.snapshots.length + 1);
			history.snapshots.push(entry.snapshot);
			break;
		case "received": {
			const { candidate } = entry;
			const latest = history.snapshots[history.snapshots.length - 1];
			if (history.status !== "published" || hashJson(bindingOf(candidate)) !== hashJson(bindingOf(latest)) ||
				candidate.contentHash !== hashJson(candidate.proposal) ||
				Buffer.byteLength(candidate.proposal.markdown) > maxExplanationBytes ||
				history.candidates.length >= maxCandidates ||
				history.candidates.some(prior => prior.resultId === candidate.resultId || prior.idempotencyKey === candidate.idempotencyKey)) corrupt();
			history.candidates.push(candidate);
			break;
		}
	}
	return history;
}

function storageOperation<T>(operation: () => T): T {
	try { return operation(); }
	catch (error) {
		if (error instanceof CollaborationError) throw error;
		throw new CollaborationError("STORAGE_FAILED", { cause: error });
	}
}

function encodeCommit(previous: LoadedRequest | undefined, entry: CommitRecord["change"]) {
	const body = {
		schemaVersion,
		sequence: (previous?.head.sequence ?? 0) + 1,
		previousHash: previous?.head.recordHash ?? null,
		change: entry,
	};
	const record = { ...body, recordHash: hashJson(body) };
	return { sequence: body.sequence, encoded: canonicalJson(record, maxRecordBytes, "VALIDATION_FAILED") };
}

export function openCollaborationStore(context: LocalTaskContext, scope: TaskScope, hooks?: CommitHooks) {
	const files = storageOperation(() => openSidecar(context, hooks));
	return {
		list: () => storageOperation(files.list),
		read(requestId: string): LoadedRequest | undefined {
			const records = storageOperation(() => files.read(requestId));
			if (!records) return undefined;
			const validations: ValidationResult[] = [];
			const validatedIds = new Set<string>();
			const decisions = new Map<string, ResultDecision>();
			const continuations = new Map<string, ContinuationRecord>();
			const automaticSources: LoadedRequest["automaticSources"] = new Map();
			const automaticCandidates: LoadedRequest["automaticCandidates"] = new Map();
			const browserJobs: BrowserStepHistory = new Map();
			const browserSources: LoadedRequest["browserSources"] = new Map();
			const browserCandidates: LoadedRequest["browserCandidates"] = new Map();
			let head: CommitRecord | undefined;
			let history: RequestHistory | undefined;
			for (const [index, { encoded, validationFiles, step, browserStep }] of records.entries()) {
				head = readCommit(encoded, index, head?.recordHash ?? null);
				const entry = head.change;
				if ("nonce" in entry) {
					if (step || validationFiles) corrupt();
					try { applyBrowserStep(history, browserJobs, entry); }
					catch (cause) { throw new CollaborationError("STORAGE_CORRUPT", { cause }); }
					if (entry.kind === "browser_prepared") {
						if (browserStep?.name !== "browser-source.step" || browserStep.sizeBytes !== entry.source.sizeBytes) corrupt();
						browserSources.set(entry.nonce, browserStep);
					} else if (entry.kind === "browser_received") {
						const cad = browserStepOf(entry.candidate);
						if (browserStep?.name !== "browser-received.step" || browserStep.sizeBytes !== cad?.sizeBytes) corrupt();
						browserCandidates.set(entry.candidate.resultId, browserStep);
						history = applyChange(history, { kind: "received", candidate: entry.candidate }, scope, requestId);
					} else if (browserStep) corrupt();
					continue;
				}
				if (browserStep || (entry.kind === "received" && browserStepOf(entry.candidate))) corrupt();
				if (entry.kind === "source_shared") {
					const snapshot = history?.snapshots.at(-1);
					const revision = entry.binding.requestRevision;
					if (history?.status !== "published" || snapshot?.kind !== "cad" ||
						hashJson(bindingOf(snapshot)) !== hashJson(entry.binding) || automaticSources.has(revision) ||
						validationFiles || !artifactMatches(step, "source.step", entry.source)) corrupt();
					automaticSources.set(revision, { ...entry.source, bytes: step.bytes });
					continue;
				}
				const automatic = entry.kind === "received" ? automaticStepOf(entry.candidate.proposal) : undefined;
				if (automatic && entry.kind === "received") {
					const source = automaticSources.get(entry.candidate.requestRevision);
					if (history?.snapshots.at(-1)?.kind !== "cad" || !source || source.sha256 !== automatic.source.sourceSha256 ||
						source.sizeBytes !== automatic.source.sourceSizeBytes || source.sha256 === automatic.step.sha256 ||
						validationFiles || !artifactMatches(step, "received.step", automatic.step)) corrupt();
					automaticCandidates.set(entry.candidate.resultId, step.bytes);
				} else if (step) corrupt();
				if (entry.kind === "validated") {
					const id = entry.validation.resultId;
					if (validatedIds.has(id)) corrupt();
					validations.push(recoverValidation(entry, history, encoded, validationFiles));
					validatedIds.add(id);
				} else {
					if (validationFiles) corrupt();
					if (entry.kind === "rejected" || entry.kind === "adoption_intent" || entry.kind === "adoption_finished") {
						applyDecision(decisions, entry, history, validations);
					} else if (isContinuationChange(entry)) {
						applyContinuation(continuations, decisions, entry);
					} else {
						if ((entry.kind === "revised" || entry.kind === "closed" || entry.kind === "cancelled") &&
							hasPendingDecision(decisions)) corrupt();
						history = applyChange(history, entry, scope, requestId);
					}
				}
			}
			if (!head || !history) return corrupt();
			return { head, history, validations, decisions, continuations, automaticSources, automaticCandidates, browserJobs, browserSources, browserCandidates };
		},
		append(requestId: string, previous: LoadedRequest | undefined, entry: HandoffChange | SourceShared | DecisionChange | ContinuationChange | BrowserStepChange,
			step?: StepArtifact, browserStep?: BrowserStepArtifact): boolean {
			const { sequence, encoded } = encodeCommit(previous, entry);
			return storageOperation(() => files.commit(requestId, sequence, encoded, undefined, step, browserStep));
		},
		appendValidation(requestId: string, previous: LoadedRequest, validation: ValidationReport): ValidationResult | undefined {
			if (previous.validations.some(item => item.validation.resultId === validation.resultId)) corrupt();
			const { change, explanationMarkdown } = prepareValidation(validation, previous.history);
			const { sequence, encoded } = encodeCommit(previous, change);
			const manifest = manifestFor(validation, encoded, change.explanationHash);
			const committed = storageOperation(() => files.commit(requestId, sequence, encoded, {
				explanation: explanationMarkdown, manifest: encodeManifest(manifest),
			}));
			return committed ? { validation, manifest, explanationMarkdown } : undefined;
		},
	};
}
