import { Type, type Static } from "typebox";
import { CollaborationError, bindingOf, digest, recordId, strictObject } from "./contracts.ts";
import { hashJson } from "./json.ts";
import type { RequestHistory } from "./store.ts";
import type { ValidationResult } from "./validation/contracts.ts";

const timestamp = Type.String({ format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
export const adoptionIntent = strictObject({
	adoptionId: recordId,
	resultId: recordId,
	beforeFingerprint: digest,
	afterFingerprint: digest,
	validationRecordHash: digest,
	reviewedWarnings: Type.Boolean(),
	createdAt: timestamp,
});
export type AdoptionIntent = Static<typeof adoptionIntent>;

export const decisionChange = Type.Union([
	strictObject({ kind: Type.Literal("rejected"), resultId: recordId, decidedAt: timestamp }),
	strictObject({ kind: Type.Literal("adoption_intent"), intent: adoptionIntent }),
	strictObject({
		kind: Type.Literal("adoption_finished"),
		resultId: recordId, adoptionId: recordId, outcome: Type.Enum(["applied", "uncertain"]), decidedAt: timestamp,
	}),
]);
export type DecisionChange = Static<typeof decisionChange>;

export type ResultDecision =
	| { status: "rejected"; decidedAt: string }
	| { status: "applying"; intent: AdoptionIntent }
	| { status: "applied" | "uncertain"; intent: AdoptionIntent; decidedAt: string };

export function hasPendingDecision(decisions: ReadonlyMap<string, ResultDecision>): boolean {
	return [...decisions.values()].some(decision => decision.status === "applying");
}

export function hasAdoptionForRevision(history: RequestHistory, decisions: ReadonlyMap<string, ResultDecision>): boolean {
	const revision = history.snapshots.at(-1)?.requestRevision;
	return history.candidates.some(candidate => candidate.requestRevision === revision &&
		decisions.has(candidate.resultId) && decisions.get(candidate.resultId)?.status !== "rejected");
}

export function applyDecision(
	decisions: Map<string, ResultDecision>, change: DecisionChange, history: RequestHistory | undefined,
	validations: readonly ValidationResult[],
): void {
	const fail = (): never => { throw new CollaborationError("STORAGE_CORRUPT"); };
	const id = change.kind === "adoption_intent" ? change.intent.resultId : change.resultId;
	const request = history?.snapshots.at(-1);
	const candidate = history?.candidates.find(item => item.resultId === id);
	if (history?.status !== "published" || !request || !candidate ||
		hashJson(bindingOf(request)) !== hashJson(bindingOf(candidate))) return fail();
	const current = decisions.get(id);

	switch (change.kind) {
		case "rejected":
			if (current) return fail();
			decisions.set(id, { status: "rejected", decidedAt: change.decidedAt });
			return;
		case "adoption_intent": {
			const { intent } = change;
			const saved = validations.find(item => item.validation.resultId === id);
			if (current || hasAdoptionForRevision(history, decisions) ||
				intent.beforeFingerprint !== request.baseFingerprint || intent.afterFingerprint === intent.beforeFingerprint ||
				!saved || saved.validation.status !== "ready" || saved.validation.changes.length === 0 ||
				saved.manifest.files["record.json"] !== intent.validationRecordHash ||
				(saved.validation.issues.some(issue => issue.severity === "warning") && !intent.reviewedWarnings)) return fail();
			decisions.set(id, { status: "applying", intent });
			return;
		}
		case "adoption_finished":
			if (current?.status !== "applying" || current.intent.adoptionId !== change.adoptionId) return fail();
			decisions.set(id, { status: change.outcome, intent: current.intent, decidedAt: change.decidedAt });
	}
}
