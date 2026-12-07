import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { browserStepActive } from "../../../collaboration/browser-step.ts";
import { maxBrowserStepBytes } from "../../../collaboration/cad.ts";
import { CollaborationError, receiptOf, type CandidateResult, type RequestBinding } from "../../../collaboration/contracts.ts";
import { hashJson } from "../../../collaboration/json.ts";
import type { BrowserStepCall } from "../../../integrations/chatgpt/mcp/contracts.ts";
import { checkStepEnvelope, downloadReturn, TransferError, validateReturnUrl } from "../../../integrations/chatgpt/mcp/stream-step.ts";
import type { CollaborationTarget } from "../../shared/collaboration.ts";
import type { browserStepHost } from "./browser-step.ts";

type RemoteAccess = { signal: AbortSignal; grant: AbortSignal; expiresAt: number; reauthorize(signal: AbortSignal): Promise<boolean> };
const returnDeadlineMs = 600_000;
const stepName = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.(?:step|stp)$/i;

export function receiveBrowserStep(browser: ReturnType<typeof browserStepHost>, fetchFile: typeof fetch = fetch) {
	return async (target: CollaborationTarget, binding: RequestBinding, call: BrowserStepCall, access: RemoteAccess) => {
		const { input } = call;
		if (hashJson(binding) !== hashJson(input.binding)) throw new CollaborationError("REVISION_CONFLICT");
		const { nonce } = input;
		const read = () => {
			const selected = browser.current(target, binding);
			return { ...selected, job: selected.service.getBrowserStepFiles(binding, nonce).job };
		};
		access.signal.throwIfAborted();
		if (access.grant.aborted) throw new CollaborationError("REVOKED");
		const status = () => {
			const saved = browser.readStored(target, binding, nonce);
			const job = browserStepActive(saved) ? browser.state(target, binding) : saved;
			if (job?.initial.nonce !== nonce) throw new CollaborationError("NOT_SHARED");
			return { nonce, status: job.status, ...(job.result ? { receipt: receiptOf(job.result), next: "Open the candidate in ThermalSim to import it as a project model or validate it for rectangular solid mapping." } : {}) };
		};
		if (call.name === "get_browser_step_status") return status();
		const { file, source, candidate } = call.input;
		const prior = browser.readStored(target, binding, nonce);
		if (hashJson(prior.initial.source) !== hashJson(source) || candidate.sha256 === source.sha256 ||
			(file.file_name !== undefined && !stepName.test(file.file_name))) throw new CollaborationError("VALIDATION_FAILED");
		const fileIdHash = createHash("sha256").update(file.file_id).digest("hex");
		if (prior.returnFile && (prior.returnFile.fileIdHash !== fileIdHash || hashJson(prior.returnFile.candidate) !== hashJson(candidate))) {
			throw new CollaborationError("IDEMPOTENCY_CONFLICT");
		}
		if (prior.status === "received" || prior.status === "receiving") return status();
		if (!browserStepActive(prior) || prior.status === "prepared" || Date.now() >= prior.initial.expiresAt) throw new CollaborationError("REVOKED");
		const initial = read();
		try { validateReturnUrl(file.download_url); }
		catch { throw new CollaborationError("STEP_FILE_HOST"); }
		if (browser.downloads.size) throw new CollaborationError("HOST_BUSY");
		const deadline = Math.min(initial.job.initial.expiresAt, access.expiresAt, Date.now() + returnDeadlineMs);
		if (deadline <= Date.now()) throw new CollaborationError("REVOKED");
		const abort = new AbortController();
		const signal = AbortSignal.any([abort.signal, access.grant, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
		initial.service.recordBrowserStep(binding, { kind: "browser_receiving", nonce, at: Date.now(), fileIdHash, candidate }, initial.basis);
		browser.downloads.set(nonce, abort);
		void (async () => {
			let staging: string | undefined;
			try {
				staging = await mkdtemp(join(initial.context.homeRoot, "data", "tmp", "browser-return-"));
				const path = join(staging, "candidate.step");
				await downloadReturn(file.download_url, path, { size: candidate.sizeBytes, sha256: candidate.sha256 }, signal, fetchFile,
					{ maxBytes: maxBrowserStepBytes, timeoutMs: returnDeadlineMs });
				await checkStepEnvelope(path, candidate.sizeBytes);
				signal.throwIfAborted();
				if (!await access.reauthorize(signal)) throw new CollaborationError("REVOKED");
				const selected = read();
				signal.throwIfAborted();
				const at = Date.now();
				if (at >= deadline || selected.job.status !== "receiving") throw new CollaborationError("REVOKED");
				const proposal: CandidateResult["proposal"] = {
				kind: "cad", markdown: "A revised STEP was received from the explicitly authorized ChatGPT handoff. Choose a local import or mapping workflow in ThermalSim.",
					evidence: [], assumptions: [], unresolvedIssues: [],
					cad: { kind: "downloadedStep", ...candidate, browserJob: nonce, fileName: file.file_name ?? `thermalsim-${nonce}-revision.step` },
				};
				const result: CandidateResult = { ...binding, proposal, idempotencyKey: nonce, resultId: randomUUID(),
					contentHash: hashJson(proposal), status: "received", receivedAt: new Date(at).toISOString() };
			selected.service.recordBrowserStep(binding, { kind: "browser_received", nonce, at, candidate: result }, selected.basis, path, () => {
				signal.throwIfAborted();
				if (Date.now() >= deadline) throw new CollaborationError("REVOKED");
			});
			} catch (error) {
				const at = Date.now();
				const { job } = initial.service.getBrowserStepFiles(binding, nonce);
				if (job.status !== "receiving") return;
				if (at >= job.initial.expiresAt) initial.service.recordBrowserStep(binding, { kind: "browser_expired", nonce, at });
				else if (access.grant.aborted || abort.signal.aborted) initial.service.recordBrowserStep(binding, { kind: "browser_cancelled", nonce, at });
				else {
					try {
						const selected = read();
						selected.service.recordBrowserStep(binding, { kind: "browser_failed", nonce, at,
							failure: error instanceof TransferError && error.code === "INVALID_STEP_ENVELOPE" ? "format" : "download" }, selected.basis);
					} catch { initial.service.recordBrowserStep(binding, { kind: "browser_cancelled", nonce, at }); }
				}
			} finally {
				browser.downloads.delete(nonce);
				if (staging) await rm(staging, { recursive: true, force: true });
			}
		})().catch(() => console.error("Could not finalize the local browser STEP return record."));
		return { nonce, status: "receiving", next: "Poll get_browser_step_status with the same binding and nonce." };
	};
}
