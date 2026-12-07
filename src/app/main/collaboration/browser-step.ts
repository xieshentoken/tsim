import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { browserStepActive, browserStepLifetimeMs, browserStepNonce, browserStepTarget, type BrowserStepChange, type BrowserStepJob } from "../../../collaboration/browser-step.ts";
import { maxBrowserStepBytes, maxBrowserStepMiB } from "../../../collaboration/cad.ts";
import { bindingOf, CollaborationError, requestBinding, strictObject, type RequestBinding } from "../../../collaboration/contracts.ts";
import { checkJson, hashJson } from "../../../collaboration/json.ts";
import { hashBasis, openCollaboration } from "../../../collaboration/service.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { inspectBrowserStepFile } from "../../../engine/cad/browser-candidate-file.ts";
import { attachmentPageCode } from "../../../integrations/chatgpt/browser-attachment/page.ts";
import { connectChromeExtension } from "../../../integrations/chatgpt/browser-attachment/playwright.ts";
import type { BrowserStepState, CollaborationTarget } from "../../shared/collaboration.ts";
import { originalStep } from "./cad-workflow.ts";
import type { CollaborationHost } from "./host.ts";

const requireLocal = createRequire(import.meta.url);
const startInput = strictObject({ ...browserStepTarget.properties, confirmed: Type.Literal(true) });
const localTarget = strictObject({ project: Type.String({ minLength: 1, maxLength: 255 }), taskId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }) });

const failureDetails: Record<NonNullable<BrowserStepJob["failure"]>, string> = {
	connection: "The Chrome extension connection failed. Check the selected profile and Playwright approval.",
	upload: "ChatGPT did not confirm the upload. Inspect the selected conversation before creating another handoff.",
	download: "The returned STEP download failed its transport or integrity check.",
	interrupted: "The previous operation was interrupted. Inspect the conversation before starting a new handoff.",
	expired: "The authorization expired.", conflict: "The request or selected task changed.",
	format: "The STEP did not meet the supported file format.",
	browser_target: "Playwright did not see exactly the approved ChatGPT conversation tab.",
	browser_draft: "ChatGPT has a draft, attachment, response in progress, or a changed composer.",
	browser_draft_text: "The ChatGPT draft does not match the approved instructions.",
	browser_draft_card: "The ChatGPT composer does not show exactly the expected attachment card.",
	browser_draft_selection: "The ChatGPT file input includes a different attachment.",
	browser_picker: "ChatGPT did not open the file chooser. Inspect the selected conversation.",
	browser_timeout: "ChatGPT did not confirm that the attachment was ready before the deadline.",
	browser_file_access: "Chrome denied Playwright access to the selected local STEP.",
	browser_unavailable: "The Playwright browser connection is unavailable. Check its extension and selected profile.",
};

function uploadFailure(error: unknown): NonNullable<BrowserStepJob["failure"]> {
	const detail = error instanceof Error ? error.message : "";
	if (detail === "P81_TARGET") return "browser_target";
	if (detail === "P81_DRAFT_TEXT") return "browser_draft_text";
	if (detail === "P81_DRAFT_CARD") return "browser_draft_card";
	if (detail === "P81_DRAFT_SELECTION") return "browser_draft_selection";
	if (detail === "P81_COMPOSER") return "browser_draft";
	if (detail.includes("file chooser")) return "browser_picker";
	if (detail.includes("refused Playwright Extension's local file access")) return "browser_file_access";
	if (detail.includes("did not finish") || detail.includes("P81_UPLOAD_PENDING")) return "browser_timeout";
	if (/Playwright|Chrome extension|Cannot find module/.test(detail)) return "browser_unavailable";
	if (/STEP|Part 21/.test(detail)) return "format";
	return "connection";
}

export function browserJobState(job: BrowserStepJob): BrowserStepState {
	const { nonce, source, target, expiresAt } = job.initial;
	return { nonce, source, target, expiresAt, status: job.status,
		...(job.result && job.returnFile ? { candidate: { ...job.returnFile.candidate, resultId: job.result.resultId } } : {}),
		...(job.failure ? { detail: failureDetails[job.failure] } : {}) };
}

export function browserStepHost(host: CollaborationHost, allows: (binding: RequestBinding) => boolean, upload = uploadThroughChrome) {
	const browserRuns = new Map<string, { abort: AbortController; done: Promise<void> }>();
	const downloads = new Map<string, AbortController>();
	let starting = false;
	let live: { target: CollaborationTarget; binding: RequestBinding; nonce: string; service: ReturnType<typeof openCollaboration> } | undefined;
	function local(raw: unknown, rawBinding: unknown) {
		const target = checkJson(localTarget, raw);
		const binding = checkJson(requestBinding, rawBinding);
		const { context, state } = host.resolve(target);
		return { target, binding, context, state, service: openCollaboration(context) };
	}
	function current(target: CollaborationTarget, binding: RequestBinding) {
		const scope = local(target, binding);
		host.assertCadIdle(target);
		const snapshot = scope.service.getShared(binding);
		const basis = host.basis(target, snapshot.shared);
		if (snapshot.kind !== "cad" || hashBasis(basis) !== binding.baseFingerprint) throw new CollaborationError("REVISION_CONFLICT");
		const source = originalStep(basis);
		if (!source) throw new Error("Select a single STEP model in the current task before publishing the CAD handoff.");
		return { ...scope, snapshot, basis, source, path: projectStepFile(scope.context.projectDir, source.file, maxBrowserStepBytes) };
	}

	function state(raw: unknown, rawBinding: unknown) {
		const scope = local(raw, rawBinding);
		const { service, binding } = scope;
		let job = service.getBrowserSteps(binding).at(-1);
		if (!job || !browserStepActive(job)) return job;
		const at = Date.now();
		const { nonce, expiresAt } = job.initial;
		if (at >= expiresAt) {
			job = service.recordBrowserStep(binding, { kind: "browser_expired", nonce, at });
			browserRuns.get(nonce)?.abort.abort();
			downloads.get(nonce)?.abort();
		} else if ((job.status === "uploading" && !browserRuns.has(nonce)) || (job.status === "prepared" && !browserRuns.has(nonce)) ||
			(job.status === "receiving" && !downloads.has(nonce))) {
			try {
				const snapshot = scope.service.getShared(binding);
				const basis = host.basis(scope.target, snapshot.shared);
			job = service.recordBrowserStep(binding, job.status === "uploading" ? { kind: "browser_uncertain", nonce, at, failure: "interrupted" } :
					{ kind: "browser_failed", nonce, at, failure: "interrupted" }, basis);
			} catch (error) {
				if (!(error instanceof CollaborationError) || !["REVISION_CONFLICT", "REVOKED", "TARGET_INACTIVE"].includes(error.code)) throw error;
				job = service.recordBrowserStep(binding, { kind: "browser_cancelled", nonce, at });
			}
		}
		return job;
	}

	function claim(target: CollaborationTarget, binding: RequestBinding) {
		const job = state(target, binding);
		if (!job || !browserStepActive(job)) return;
		if (live && live.nonce !== job.initial.nonce) throw new CollaborationError("HOST_BUSY");
		live = { target, binding, nonce: job.initial.nonce, service: local(target, binding).service };
	}

	async function preview(raw: unknown, binding: unknown) {
		const source = current(checkJson(localTarget, raw), checkJson(requestBinding, binding));
		const stat = await lstat(source.path);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maxBrowserStepBytes) throw new Error(`Choose a regular STEP model up to ${maxBrowserStepMiB} MiB.`);
		return { fileName: basename(source.source.file), sha256: source.source.sha256, sizeBytes: stat.size };
	}

	function cancel(raw: unknown, rawBinding: unknown, id: unknown) {
		const { binding, service } = local(raw, rawBinding);
		const nonce = checkJson(browserStepNonce, id);
		const job = service.getBrowserStepFiles(binding, nonce).job;
		if (!browserStepActive(job)) return browserJobState(job);
		const result = service.recordBrowserStep(binding, { kind: "browser_cancelled", nonce, at: Date.now() });
		browserRuns.get(nonce)?.abort.abort();
		downloads.get(nonce)?.abort();
		if (live?.nonce === nonce) live = undefined;
		return browserJobState(result);
	}

	async function start(raw: unknown, rawBinding: unknown, rawInput: unknown): Promise<BrowserStepState> {
		const { target, binding, service } = local(raw, rawBinding);
		const input = checkJson(startInput, rawInput);
		if (starting || browserRuns.size || downloads.size) throw new CollaborationError("HOST_BUSY");
		if (live) {
			const prior = live.service.getBrowserStepFiles(live.binding, live.nonce).job;
			if (browserStepActive(prior)) {
				const at = Date.now();
				if (at < prior.initial.expiresAt) throw new Error("Cancel the current STEP handoff before creating another one.");
				live.service.recordBrowserStep(live.binding, { kind: "browser_expired", nonce: live.nonce, at });
			}
			live = undefined;
		}
		starting = true;
		try {
			const prior = state(target, binding);
			if (prior && browserStepActive(prior)) throw new Error("Cancel the current STEP handoff before creating another one.");
			for (const requestId of service.listRequestIds()) {
				const history = service.getHistory(requestId);
				for (const snapshot of history.snapshots) {
					const other = bindingOf(snapshot);
					for (const job of service.getBrowserSteps(other).filter(browserStepActive)) {
						const at = Date.now();
						if (at >= job.initial.expiresAt) service.recordBrowserStep(other, { kind: "browser_expired", nonce: job.initial.nonce, at });
						else if (history.status !== "published" || snapshot !== history.snapshots.at(-1)) cancel(target, other, job.initial.nonce);
						else throw new Error("Cancel the current STEP handoff before creating another one.");
					}
				}
			}
			const source = await preview(target, binding);
			const selected = current(target, binding);
			if (!allows(binding)) throw new Error("Connect and allow this request in the ChatGPT connection first.");
			const checkSelection = host.cadSelection(target);
			const nonce = randomBytes(12).toString("hex");
			const at = Date.now();
			const job = selected.service.recordBrowserStep(binding, {
				kind: "browser_prepared", binding, nonce, at, expiresAt: at + browserStepLifetimeMs,
				source: { sha256: source.sha256, sizeBytes: source.sizeBytes }, target: { url: input.url, profile: input.profile },
			}, selected.basis, selected.path);
			live = { target, binding, nonce, service: selected.service };
			const abort = new AbortController();
			const update = (change: BrowserStepChange) => {
				const active = current(target, binding);
				return active.service.recordBrowserStep(binding, change, active.basis);
			};
			const check = () => { checkSelection(); if (!allows(binding)) throw new CollaborationError("REVOKED"); };
			const checkCurrent = () => { check(); current(target, binding); };
			const done = Promise.resolve().then(async () => {
				let attempted = false;
				const { source: frozen } = selected.service.getBrowserStepFiles(binding, nonce);
				const deadline = AbortSignal.timeout(Math.max(1, job.initial.expiresAt - Date.now()));
				const signal = AbortSignal.any([abort.signal, deadline]);
				const watch = setInterval(() => { try { check(); } catch { abort.abort(); } }, 500);
				try {
					await upload(job, frozen.path, selected.snapshot.instructions, signal, () => {
						check();
						update({ kind: "browser_uploading", nonce, at: Date.now() });
						attempted = true;
					}, checkCurrent);
					check();
					const latest = selected.service.getBrowserStepFiles(binding, nonce).job;
					if (latest.status === "uploading") update({ kind: "browser_awaiting_return", nonce, at: Date.now() });
				} catch (error) {
					const latest = selected.service.getBrowserStepFiles(binding, nonce).job;
					if (latest.status === "prepared" || latest.status === "uploading") {
						const now = Date.now();
						if (now >= job.initial.expiresAt) selected.service.recordBrowserStep(binding, { kind: "browser_expired", nonce, at: now });
						else {
							const failure = uploadFailure(error);
							try { update(attempted ? { kind: "browser_uncertain", nonce, at: now, failure } : { kind: "browser_failed", nonce, at: now, failure }); }
							catch (cause) {
								if (!(cause instanceof CollaborationError) || !["TARGET_INACTIVE", "REVISION_CONFLICT", "REVOKED"].includes(cause.code)) throw cause;
								selected.service.recordBrowserStep(binding, { kind: "browser_cancelled", nonce, at: now });
							}
						}
						console.error(error instanceof CollaborationError ? `Browser STEP handoff: ${error.code}.` : failureDetails[uploadFailure(error)]);
					}
				} finally { clearInterval(watch); }
			}).catch(() => console.error("Could not finalize the local browser STEP handoff state.")).finally(() => browserRuns.delete(nonce));
			browserRuns.set(nonce, { abort, done });
			return browserJobState(job);
		} finally { starting = false; }
	}

	return { preview, state, cancel, start, current, downloads, claim,
		transferring: () => starting || browserRuns.size > 0 || downloads.size > 0,
		readStored(target: CollaborationTarget, binding: RequestBinding, nonce: string) {
			return local(target, binding).service.getBrowserStepFiles(binding, nonce).job;
		},
		revoke(binding?: Pick<RequestBinding, "requestId" | "requestRevision">) {
			const prior = live;
			if (!prior || (binding && (binding.requestId !== prior.binding.requestId || binding.requestRevision !== prior.binding.requestRevision))) return;
			live = undefined;
			browserRuns.get(prior.nonce)?.abort.abort();
			downloads.get(prior.nonce)?.abort();
			const job = prior.service.getBrowserStepFiles(prior.binding, prior.nonce).job;
			if (browserStepActive(job)) prior.service.recordBrowserStep(prior.binding, { kind: "browser_cancelled", nonce: prior.nonce, at: Date.now() });
		},
		async dispose() { for (const operation of browserRuns.values()) operation.abort.abort();
			for (const operation of downloads.values()) operation.abort();
			await Promise.allSettled([...browserRuns.values()].map(operation => operation.done)); },
	};
}

async function uploadThroughChrome(job: BrowserStepJob, sourcePath: string, instructions: string, signal: AbortSignal, beforeUpload: () => void, check: () => void) {
	const { nonce, target, binding, source } = job.initial;
	const runtime = await mkdtemp("/private/tmp/thermal-browser-");
	const fileName = `thermalsim-${nonce}.step`;
	const path = join(runtime, fileName);
	try {
		const cli = join(dirname(requireLocal.resolve("@playwright/mcp")), "cli.js");
		await inspectBrowserStepFile(sourcePath, source, path);
		check();
		const browser = await connectChromeExtension(runtime, runtime, target.profile, signal, { cli, chromeHome: userInfo().homedir });
		try {
			const input = { url: target.url, fileName, id: nonce, requestText: [
				`ThermalSim STEP handoff ${nonce}.`,
				`This attached STEP is for the approved CAD instructions below. Use Python to read ${fileName} to EOF, count bytes and calculate SHA-256.`,
				"Keep the source unchanged. Export the revised geometry as a separate self-contained STEP file and independently compute its size and SHA-256.",
				`Call submit_browser_step with the binding ${JSON.stringify(binding)}, nonce ${nonce}, the independently observed source identity and revised identity, plus the actual revised file via the native file parameter. Poll get_browser_step_status with the binding and nonce until the result is received or failed.`,
				`User-approved CAD instructions: ${instructions}`,
			].join("\n\n") };
			const initial = await browser.run(attachmentPageCode("inspect", input), 150_000);
			if (!initial || typeof initial !== "object" || !("ready" in initial) || initial.ready !== true) throw new Error("The selected ChatGPT conversation is unavailable.");
			signal.throwIfAborted();
			beforeUpload();
			if (!await browser.openChooser(attachmentPageCode("attach", input))) throw new Error("ChatGPT did not open its file chooser.");
			check();
			await browser.upload(path);
			const deadline = Date.now() + 600_000;
			while (true) {
				const ready = await browser.run(attachmentPageCode("ready", input), 8000);
				if (ready && typeof ready === "object" && "ready" in ready && ready.ready === true) break;
				if (Date.now() >= deadline) throw new Error("The ChatGPT attachment upload did not finish.");
				await delay(2000, undefined, { signal });
			}
			signal.throwIfAborted();
			check();
			const sent = await browser.run(attachmentPageCode("send", input), 12_000);
			if (!sent || typeof sent !== "object" || !("submitted" in sent) || sent.submitted !== true) throw new Error("ChatGPT send status is uncertain.");
		} finally { await browser.close(); }
	} finally { await rm(runtime, { recursive: true, force: true }); }
}
