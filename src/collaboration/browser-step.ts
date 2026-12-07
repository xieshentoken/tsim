import { Type, type Static } from "typebox";
import { browserStepIdentity } from "./cad.ts";
import { CollaborationError, bindingOf, candidateResult, digest, requestBinding, strictObject, type CandidateResult } from "./contracts.ts";
import { hashJson } from "./json.ts";
import type { RequestHistory } from "./store.ts";

export const browserStepNonce = Type.String({ pattern: "^[a-f0-9]{24}(?![\\s\\S])" });
export const browserStepTarget = strictObject({
	url: Type.String({ pattern: "^https://chatgpt\\.com/c/[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\\s\\S])" }),
	profile: Type.String({ pattern: "^(Default|Profile [1-9][0-9]{0,3})(?![\\s\\S])" }),
});
const time = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const event = { nonce: browserStepNonce, at: time };
const transition = <const S extends string>(status: S) => strictObject({ ...event, kind: Type.Literal(status) });
const failure = Type.Enum(["connection", "upload", "download", "interrupted", "expired", "conflict", "format", "browser_target", "browser_draft",
	"browser_draft_text", "browser_draft_card", "browser_draft_selection", "browser_picker", "browser_timeout", "browser_file_access", "browser_unavailable"]);
const browserIssue = Type.Optional(failure);

export const browserStepChange = Type.Union([
	strictObject({ ...event, kind: Type.Literal("browser_prepared"), binding: requestBinding,
		target: browserStepTarget, source: browserStepIdentity, expiresAt: time }),
	transition("browser_uploading"), strictObject({ ...event, kind: Type.Literal("browser_uncertain"), failure: browserIssue }), transition("browser_awaiting_return"),
	strictObject({ ...event, kind: Type.Literal("browser_receiving"), fileIdHash: digest, candidate: browserStepIdentity }),
	strictObject({ ...event, kind: Type.Literal("browser_received"), candidate: candidateResult }),
	strictObject({ ...event, kind: Type.Literal("browser_failed"), failure }),
	transition("browser_cancelled"), transition("browser_expired"),
]);
export type BrowserStepChange = Static<typeof browserStepChange>;
export type BrowserIdentity = Static<typeof browserStepIdentity>;
export type BrowserStepTarget = Static<typeof browserStepTarget>;
type Prepared = Extract<BrowserStepChange, { kind: "browser_prepared" }>;
type Receiving = Extract<BrowserStepChange, { kind: "browser_receiving" }>;
export type BrowserJobStatus = "prepared" | "uploading" | "uncertain" | "awaitingReturn" | "receiving" | "received" | "failed" | "cancelled" | "expired";
export type BrowserStepJob = {
	initial: Prepared;
	updatedAt: number;
	status: BrowserJobStatus;
	returnFile?: Pick<Receiving, "fileIdHash" | "candidate">;
	result?: CandidateResult;
	failure?: Static<typeof failure>;
};
export type BrowserStepHistory = Map<string, BrowserStepJob>;
export const maxBrowserStepJobsPerRevision = 8;
export const browserStepLifetimeMs = 45 * 60 * 1000;
export const browserStepActive = (job: BrowserStepJob) =>
	job.status !== "received" && job.status !== "failed" && job.status !== "cancelled" && job.status !== "expired";

export function applyBrowserStep(history: RequestHistory | undefined, jobs: BrowserStepHistory, change: BrowserStepChange): BrowserStepJob {
	const reject = () => { throw new CollaborationError("REVISION_CONFLICT"); };
	const current = history?.snapshots.at(-1);
	const prior = jobs.get(change.nonce);
	if (change.kind === "browser_prepared") {
		if (history?.status !== "published" || current?.kind !== "cad" || prior ||
			hashJson(change.binding) !== hashJson(bindingOf(current)) || change.expiresAt !== change.at + browserStepLifetimeMs ||
			Array.from(jobs.values()).some(job => browserStepActive(job) && job.initial.binding.requestRevision === current.requestRevision) ||
			Array.from(jobs.values()).filter(job => job.initial.binding.requestRevision === current.requestRevision).length >= maxBrowserStepJobsPerRevision) return reject();
		const prepared: BrowserStepJob = { initial: change, status: "prepared", updatedAt: change.at };
		jobs.set(change.nonce, prepared);
		return prepared;
	}
	if (!prior || change.at < prior.updatedAt || !browserStepActive(prior)) return reject();
	const currentJob = history?.status === "published" && current?.requestRevision === prior.initial.binding.requestRevision;
	if (change.kind !== "browser_cancelled" && change.kind !== "browser_expired" && (!currentJob || change.at >= prior.initial.expiresAt)) return reject();
	const job = { ...prior, updatedAt: change.at };
	switch (change.kind) {
		case "browser_uploading":
			if (job.status !== "prepared") return reject();
			job.status = "uploading";
			break;
		case "browser_uncertain":
			if (job.status !== "uploading") return reject();
			job.status = "uncertain";
			job.failure = change.failure;
			break;
		case "browser_awaiting_return":
			if (job.status !== "uploading") return reject();
			job.status = "awaitingReturn";
			break;
		case "browser_receiving":
			// A return authenticated by the same job nonce can disambiguate an interrupted send.
			if (job.status !== "uploading" && job.status !== "awaitingReturn" && job.status !== "uncertain") return reject();
			if (change.candidate.sha256 === job.initial.source.sha256) return reject();
			job.status = "receiving";
			delete job.failure;
			job.returnFile = { fileIdHash: change.fileIdHash, candidate: change.candidate };
			break;
		case "browser_received": {
			const cad = change.candidate.proposal.kind === "cad" ? change.candidate.proposal.cad : undefined;
			const saved = job.returnFile?.candidate;
			if (job.status !== "receiving" || !saved || cad?.kind !== "downloadedStep" || cad.browserJob !== change.nonce || cad.automatic ||
				cad.sha256 !== saved.sha256 || cad.sizeBytes !== saved.sizeBytes ||
				hashJson(bindingOf(change.candidate)) !== hashJson(job.initial.binding) || change.candidate.idempotencyKey !== change.nonce) return reject();
			job.status = "received";
			job.result = change.candidate;
			break;
		}
		case "browser_failed":
			job.status = "failed";
			job.failure = change.failure;
			break;
		case "browser_cancelled": job.status = "cancelled"; break;
		case "browser_expired":
			if (change.at < prior.initial.expiresAt) return reject();
			job.status = "expired";
			break;
	}
	jobs.set(change.nonce, job);
	return job;
}

export function browserStepOf(candidate: CandidateResult) {
	const cad = candidate.proposal.kind === "cad" ? candidate.proposal.cad : undefined;
	return cad?.kind === "downloadedStep" && cad.browserJob ? cad : undefined;
}
