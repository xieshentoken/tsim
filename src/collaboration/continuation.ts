import { Type, type Static } from "typebox";
import { CollaborationError, digest, recordId, strictObject } from "./contracts.ts";
import type { ResultDecision } from "./decision.ts";

const timestamp = Type.String({ format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
const stage = Type.Enum(["dispatch", "setup", "choose_mesh", "review_spec", "estimate_resources", "generate_case", "mesh_case", "run_solver", "verify_results"]);
export type ContinuationStage = Static<typeof stage>;
const caseName = Type.String({ pattern: "^[a-z0-9-]{1,96}$" });
const runId = Type.String({ pattern: "^[a-z0-9-]{1,96}@[0-9]{1,16}$" });
const finalState = Type.Enum(["converged", "stopped", "diverged", "failed"]);
const detail = Type.String({ minLength: 1, maxLength: 1000 });

export const continuationIntent = strictObject({
	attemptId: recordId,
	resultId: recordId,
	adoptionId: recordId,
	promptHash: digest,
	createdAt: timestamp,
	previousAttemptId: Type.Optional(recordId),
});
export type ContinuationIntent = Static<typeof continuationIntent>;

const attempt = { resultId: recordId, attemptId: recordId, recordedAt: timestamp };
export const continuationChange = Type.Union([
	strictObject({ kind: Type.Literal("continuation_intent"), intent: continuationIntent }),
	strictObject({ kind: Type.Literal("continuation_prompt"), ...attempt }),
	strictObject({ kind: Type.Literal("continuation_stage"), ...attempt, stage }),
	strictObject({ kind: Type.Literal("continuation_claim"), ...attempt, caseName, specHash: digest }),
	strictObject({ kind: Type.Literal("continuation_run"), ...attempt, runId }),
	strictObject({
		kind: Type.Literal("continuation_finished"), ...attempt,
		outcome: Type.Enum(["failed", "uncertain", "finished"]),
		message: Type.Optional(detail), retryable: Type.Optional(Type.Literal(true)), runState: Type.Optional(finalState),
	}),
]);
export type ContinuationChange = Static<typeof continuationChange>;
export type ContinuationUpdate = Exclude<ContinuationChange, { kind: "continuation_intent" }>;

export interface ContinuationRecord {
	intent: ContinuationIntent;
	status: "pending" | "started" | "failed" | "uncertain";
	stage: ContinuationStage;
	promptSaved: boolean;
	claim?: { caseName: string; specHash: string };
	runId?: string;
	runState?: Static<typeof finalState>;
	finished: boolean;
	message?: string;
	retryable?: boolean;
}

export function isContinuationChange(entry: { kind: string }): entry is ContinuationChange {
	return entry.kind.startsWith("continuation_");
}

export function canCorrectContinuation(record: ContinuationRecord | undefined): record is ContinuationRecord {
	return !!record && record.finished && record.status === "failed" && record.promptSaved && !record.claim && !record.runId;
}

/** Replay the same invariants before append and after restart. Only an explicit local action creates an attempt. */
export function applyContinuation(records: Map<string, ContinuationRecord>, decisions: ReadonlyMap<string, ResultDecision>, change: ContinuationChange): void {
	const corrupt = (): never => { throw new CollaborationError("STORAGE_CORRUPT"); };
	if (change.kind === "continuation_intent") {
		const { intent } = change;
		const prior = records.get(intent.resultId);
		const decision = decisions.get(intent.resultId);
		if (decision?.status !== "applied" || decision.intent.adoptionId !== intent.adoptionId || prior?.intent.attemptId === intent.attemptId) return corrupt();
		if (intent.previousAttemptId) {
			if (!canCorrectContinuation(prior) || intent.previousAttemptId !== prior.intent.attemptId || intent.promptHash === prior.intent.promptHash) return corrupt();
		} else if (prior && !prior.retryable) return corrupt();
		records.set(intent.resultId, { intent, status: "pending", stage: "dispatch", promptSaved: false, finished: false });
		return;
	}
	const prior = records.get(change.resultId);
	if (!prior || prior.intent.attemptId !== change.attemptId || prior.finished) return corrupt();
	const next = { ...prior };
	switch (change.kind) {
		case "continuation_prompt":
			if (prior.promptSaved) return corrupt();
			next.promptSaved = true;
			next.status = "started";
			next.stage = "setup";
			break;
		case "continuation_stage":
			if (!prior.promptSaved || prior.claim || change.stage === "dispatch" || change.stage === "run_solver" || change.stage === "verify_results") return corrupt();
			next.stage = change.stage;
			break;
		case "continuation_claim":
			if (!prior.promptSaved || prior.claim || !change.caseName.endsWith(`-${prior.intent.attemptId}`)) return corrupt();
			next.claim = { caseName: change.caseName, specHash: change.specHash };
			next.stage = "run_solver";
			break;
		case "continuation_run":
			if (!prior.claim || prior.runId || !change.runId.startsWith(`${prior.claim.caseName}@`)) return corrupt();
			next.runId = change.runId;
			break;
		case "continuation_finished":
			if ((change.runState && !prior.runId) || (change.retryable && (change.outcome !== "failed" || prior.promptSaved || prior.claim)) ||
				(change.outcome === "finished" ? change.runState !== "converged" : !change.message)) return corrupt();
			next.finished = true;
			next.status = change.outcome === "finished" ? "started" : change.outcome;
			next.runState = change.runState;
			next.message = change.message;
			next.retryable = change.retryable;
			if (change.runState) next.stage = "verify_results";
			break;
	}
	records.set(change.resultId, next);
}
