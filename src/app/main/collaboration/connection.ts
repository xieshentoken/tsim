import type { RequestBinding } from "../../../collaboration/contracts.ts";
import { CollaborationError } from "../../../collaboration/contracts.ts";
import { isAutomaticStepCall, isBrowserStepCall, isSubmissionTool, type BrowserStepCall } from "../../../integrations/chatgpt/mcp/contracts.ts";
import { verifyExternalIngress } from "../../../integrations/chatgpt/external-ingress.ts";
import { parseWorkerMessage, type ParentMessage, type ToolResult, type WorkerMessage } from "../../../integrations/chatgpt/mcp/rpc.ts";
import { createOAuthVerifier, handoffScopes, OAuthSetupError } from "../../../integrations/chatgpt/oauth.ts";
import { isRuntimeKey, loopbackMcpUrl, tunnelFaultMessages, tunnelStartupLimit, type TunnelStart } from "../../../integrations/chatgpt/tunnel-process.ts";
import type { ChatGPTConnectionConfig, CollaborationConnection, CollaborationTarget } from "../../shared/collaboration.ts";
import type { ConnectionChild } from "./connection-processes.ts";
import type { remoteHandoffs } from "./remote.ts";

type RemoteGrant = ReturnType<ReturnType<typeof remoteHandoffs>["grant"]>;
type Grant = Pick<RemoteGrant, "dispatch" | "revoke"> & Partial<RemoteGrant>;
type Verifier = Awaited<ReturnType<typeof createOAuthVerifier>>;
type Status = Pick<CollaborationConnection, "status" | "message" | "shared">;
type Options = {
	startChild(role: "mcp" | "tunnel"): ConnectionChild;
	authorize: typeof createOAuthVerifier;
	grant(target: CollaborationTarget, binding: RequestBinding, allowAutomaticStep?: boolean): Grant;
	checkExternalIngress?: typeof verifyExternalIngress;
	onClearShare?(binding: RequestBinding): void;
	onShare?(target: CollaborationTarget, binding: RequestBinding): void;
	browserStep?(target: CollaborationTarget, binding: RequestBinding, call: BrowserStepCall,
		access: { signal: AbortSignal; grant: AbortSignal; expiresAt: number; reauthorize(signal: AbortSignal): Promise<boolean> }): Promise<Record<string, unknown>>;
};
type Run = {
	abort: AbortController;
	requests: Map<string, AbortController>;
	children: ConnectionChild[];
	ready: boolean;
	identityConfigured: boolean;
	secret: string;
	authenticatedUntil: number;
	verify?: Verifier;
	grant?: Grant;
	grantAbort?: AbortController;
	target?: CollaborationTarget;
	binding?: RequestBinding;
	shared?: Status["shared"];
};

const missingShare: ToolResult = { ok: false, code: "NOT_SHARED" };
const unavailable: ToolResult = { ok: false, code: "UNAVAILABLE" };

function expectReady<T>(child: ConnectionChild, signal: AbortSignal, timeoutMs: number, ready: (message: unknown) => T | undefined) {
	return new Promise<T>((resolve, reject) => {
		const cancel = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		const failed = () => reject(new Error("The connection process did not start."));
		if (cancel.aborted) return failed();
		const cleanup = () => cancel.removeEventListener("abort", failed);
		cancel.addEventListener("abort", failed, { once: true });
		child.onMessage(message => {
			const value = ready(message);
			if (value !== undefined) { cleanup(); resolve(value); }
		});
		void child.exited.then(() => { cleanup(); failed(); });
	});
}

export function chatGPTConnection(options: Options) {
	let current: Run | undefined;
	let stopping: Promise<void> | undefined;
	let message: string | undefined;
	let shutdownUnconfirmed = false;

	const clearShare = (run: Run) => {
		const binding = run.binding;
		run.grantAbort?.abort();
		run.grantAbort = undefined;
		run.target = undefined;
		run.binding = undefined;
		run.grant?.revoke();
		run.grant = undefined;
		run.shared = undefined;
		if (binding) {
			try { options.onClearShare?.(binding); }
			catch { console.error("Could not finalize the revoked browser STEP record."); }
		}
	};
	function release(run: Run, failure?: string) {
		if (current !== run) return;
		current = undefined; // Close business access before waiting for process shutdown.
		message = failure;
		run.secret = "";
		clearShare(run);
		run.abort.abort();
		for (const request of run.requests.values()) request.abort();
		run.requests.clear();
		const cleanup = Promise.allSettled(run.children.map(child => child.stop())).then(results => {
			if (results.some(result => result.status === "rejected")) {
				shutdownUnconfirmed = true;
				message = "Sharing is disabled, but a connection process did not confirm shutdown. Restart ThermalSim before connecting again.";
			}
		});
		stopping = cleanup;
		void cleanup.finally(() => { if (stopping === cleanup) stopping = undefined; });
	}

	function attach(run: Run, worker: ConnectionChild, failure: () => string) {
		worker.onMessage(raw => {
			if (current !== run) return;
			const request = parseWorkerMessage(raw);
			if (!request || request.type === "fault" || request.type === "stopped") {
				return release(run, failure());
			}
			if (request.type === "ready") return;
			if (request.type === "cancel") {
				run.requests.get(request.rpcId)?.abort();
				return;
			}
			if (request.type !== "tool" && request.type !== "verify") return;
			if (run.requests.has(request.rpcId) || run.requests.size >= 12) {
				return release(run, "The local ChatGPT service exceeded its request limit.");
			}
			const abort = new AbortController();
			const signal = AbortSignal.any([abort.signal, run.abort.signal, AbortSignal.timeout(9000)]);
			run.requests.set(request.rpcId, abort);
			void handle(run, request, signal).then(reply => {
				if (current === run && !signal.aborted) worker.send(reply);
			}).catch(() => {
				if (current === run && !signal.aborted) worker.send(request.type === "verify"
					? { type: "verified", rpcId: request.rpcId, status: "unavailable" }
					: { type: "result", rpcId: request.rpcId, result: unavailable });
			}).finally(() => run.requests.delete(request.rpcId));
		});
	}

	async function handle(run: Run, request: Extract<WorkerMessage, { type: "verify" | "tool" }>, signal: AbortSignal): Promise<ParentMessage> {
		const grant = run.grant;
		const call = request.type === "tool" ? request.call : undefined;
		const writes = call && isSubmissionTool(call.name);
		const scope = handoffScopes[writes ? 1 : 0];
		const authorization = await run.verify?.(request.token, scope, signal);
		signal.throwIfAborted();
		const status = authorization?.status ?? "unavailable";
		if (request.type === "verify") return { type: "verified", rpcId: request.rpcId, status };
		let result: ToolResult;
		if (authorization?.status !== "authorized") {
			result = { ok: false, code: status === "insufficient_scope" ? "INSUFFICIENT_SCOPE" : status === "invalid" ? "INVALID_TOKEN" : "UNAVAILABLE" };
		} else {
			try {
				const expiresAt = authorization.expiresAt;
				const remaining = expiresAt - Date.now();
				if (remaining <= 0) return { type: "result", rpcId: request.rpcId, result: { ok: false, code: "INVALID_TOKEN" } };
				const deadline = AbortSignal.timeout(Math.min(9000, remaining));
				const operation = AbortSignal.any([signal, deadline]);
				if (call && grant && grant === run.grant) {
					if (isBrowserStepCall(call)) {
						const { target, binding, grantAbort } = run;
						const value = target && binding && grantAbort && await options.browserStep?.(target, binding, call, {
							signal: operation, grant: grantAbort.signal, expiresAt,
							async reauthorize(backgroundSignal) {
								const status = await run.verify?.(request.token, handoffScopes[1], backgroundSignal);
								return status?.status === "authorized" && status.expiresAt > Date.now() && current === run && run.grant === grant;
							},
						});
						result = value ? { ok: true, value } : missingShare;
					} else if (isAutomaticStepCall(call)) {
						const value = await grant.dispatchStep?.(call, { signal: operation, expiresAt });
						result = grant === run.grant && !operation.aborted && Date.now() < expiresAt && value
							? { ok: true, value } : missingShare;
					} else result = { ok: true, value: grant.dispatch(call, { signal: operation }) };
				} else result = call?.name === "list_handoffs" && grant === undefined && run.grant === undefined
					? { ok: true, value: { handoffs: [] } } : missingShare;
			} catch (error) {
				result = error instanceof CollaborationError ? { ok: false, code: error.code } : unavailable;
			}
			if (result.ok) run.authenticatedUntil = authorization.expiresAt;
		}
		return { type: "result", rpcId: request.rpcId, result };
	}

	async function start(run: Run, config: ChatGPTConnectionConfig) {
		const signal = run.abort.signal;
		let stage = "Could not verify the OAuth provider. Check the issuer and its discovery settings.";
		try {
			run.verify = await options.authorize(config, signal);
			signal.throwIfAborted();
			stage = config.externalLoopbackPort
				? "Could not start the local ChatGPT service. Check whether the configured loopback port is already in use."
				: "Could not start the local ChatGPT service. Reopen ThermalSim and try again.";
			const worker = options.startChild("mcp");
			run.children.push(worker);
			const startupFailure = stage;
			let listenerReady = false;
			const workerFailure = () => listenerReady
				? "The local ChatGPT service stopped. Connect again to start a new session."
				: startupFailure;
			attach(run, worker, workerFailure);
			void worker.exited.then(() => release(run, workerFailure()));
			const mcp = expectReady(worker, signal, 6000, raw => {
				const ready = parseWorkerMessage(raw);
				return ready?.type === "ready" && loopbackMcpUrl(ready.url) &&
					(!config.externalLoopbackPort || Number(new URL(ready.url).port) === config.externalLoopbackPort) ? ready.url : undefined;
			});
			worker.send({ type: "init", config: {
				resourceUrl: config.resourceUrl, authorizationServer: config.issuer, scopes: [...handoffScopes],
				...(config.externalMcpUrl ? { externalMcpUrl: config.externalMcpUrl, externalLoopbackPort: config.externalLoopbackPort } : {}),
			} } satisfies ParentMessage);
			const localUrl = await mcp;
			listenerReady = true;
			signal.throwIfAborted();
			if (config.externalMcpUrl) {
				stage = "The external HTTPS ingress did not return this connection's OAuth metadata. Check that it forwards /mcp and discovery to the configured loopback port, then connect again.";
				await (options.checkExternalIngress ?? verifyExternalIngress)(config, signal);
				signal.throwIfAborted();
				run.ready = true;
				return;
			}
			stage = "Could not start the OpenAI tunnel. Check its ID, runtime key, workspace access and network connection.";
			const tunnel = options.startChild("tunnel");
			run.children.push(tunnel);
			void tunnel.exited.then(() => release(run, "The OpenAI tunnel stopped. Connect again to start a new session."));
			tunnel.onMessage(raw => {
				const event = raw as { type?: unknown; fault?: unknown } | null;
				if (event?.type !== "ready") {
					const fault = event?.fault;
					const detail = event?.type === "fault" && typeof fault === "string" && Object.hasOwn(tunnelFaultMessages, fault)
						? tunnelFaultMessages[fault as keyof typeof tunnelFaultMessages] : stage;
					release(run, detail);
				}
			});
			const ready = expectReady(tunnel, signal, tunnelStartupLimit + 5000, raw => (raw as { type?: unknown } | null)?.type === "ready" ? true : undefined);
			const input: TunnelStart = { tunnelId: config.tunnelId, issuer: config.issuer, localUrl, runtimeKey: run.secret };
			tunnel.send({ type: "start", input });
			run.secret = "";
			input.runtimeKey = "";
			await ready;
			signal.throwIfAborted();
			run.ready = true;
		} catch (error) {
			release(run, error instanceof OAuthSetupError ? error.message : stage);
		} finally {
			run.secret = "";
		}
	}

	return {
		state(): Status {
			const run = current;
			if (!run) return message ? { status: "error", message } : { status: "disconnected" };
			const status = !run.ready ? "starting" : run.authenticatedUntil > Date.now() ? "connected" : "awaitingAuthorization";
			return {
				status,
				...(run.shared ? { shared: { ...run.shared, ...(run.grant?.autoStep
					? { autoStep: run.grant.autoStep, autoStepStatus: run.grant.autoStepStatus?.() } : {}) } } : {}),
			};
		},
		connect(config: ChatGPTConnectionConfig, input: unknown) {
			if (stopping) throw new Error("Wait for the previous ChatGPT connection to close.");
			if (shutdownUnconfirmed) throw new Error("Restart ThermalSim before connecting again.");
			if (current) throw new Error("This ChatGPT connection is already running.");
			const key = typeof input === "string" && input.length <= 1024 ? input.trim() : undefined;
			if (!config.externalMcpUrl && !isRuntimeKey(key)) throw new Error("Enter the OpenAI tunnel runtime key on one line.");
			if (config.externalMcpUrl && key) throw new Error("The external MCP endpoint does not use an OpenAI tunnel runtime key.");
			const run: Run = { abort: new AbortController(), requests: new Map(), children: [], ready: false,
				identityConfigured: Boolean(config.resourceUrl && config.clientId && config.ownerSubject),
				authenticatedUntil: 0, secret: key ?? "" };
			current = run;
			message = undefined;
			void start(run, config);
		},
		async disconnect() {
			if (current) release(current);
			if (!shutdownUnconfirmed) message = undefined;
			await stopping;
		},
		resetError() {
			if (!current && !shutdownUnconfirmed) message = undefined;
		},
		share(target: CollaborationTarget, binding: RequestBinding, allowAutomaticStep: unknown = false) {
			if (typeof allowAutomaticStep !== "boolean") throw new CollaborationError("VALIDATION_FAILED");
			const run = current;
			if (!run?.ready) throw new Error("Start the ChatGPT connection before allowing a handoff.");
			if (!run.identityConfigured) throw new Error("Set the MCP resource URL and both OAuth IDs before allowing a handoff.");
			const next = options.grant(target, binding, allowAutomaticStep);
			clearShare(run);
			try { options.onShare?.(target, binding); }
			catch (error) { next.revoke(); throw error; }
			run.grant = next;
			run.grantAbort = new AbortController();
			run.target = { ...target };
			run.binding = { ...binding };
			run.shared = { requestId: binding.requestId, requestRevision: binding.requestRevision };
		},
		clearShare(binding?: Pick<RequestBinding, "requestId" | "requestRevision">) {
			const run = current;
			if (run && (!binding || run.shared?.requestId === binding.requestId && run.shared.requestRevision === binding.requestRevision)) clearShare(run);
		},
	};
}
