import { Value } from "typebox/value";
import { collaborationError, maxJsonBytes, recordIdPattern, type ErrorCode } from "../../../collaboration/contracts.ts";
import { canonicalJson } from "../../../collaboration/json.ts";
import { parseToolInput, type ToolCall } from "./contracts.ts";

export const maxRpcInFlight = 8;
export const maxBearerLength = 4096;
export const bearerPattern = /^[A-Za-z0-9._~+/\-]+=*$/;

export type VerifyStatus = "authorized" | "invalid" | "insufficient_scope" | "unavailable";
export type ToolResult = { ok: true; value: Record<string, unknown> } |
	{ ok: false; code: ErrorCode | "UNAVAILABLE" | "INSUFFICIENT_SCOPE" | "INVALID_TOKEN" };
export interface WorkerConfig {
	/** Empty while discovering the tunnel's public resource. Business requests remain disabled. */
	resourceUrl: string;
	authorizationServer: string;
	scopes: [read: string, submit: string];
	externalMcpUrl?: string;
	externalLoopbackPort?: number;
}
export type WorkerMessage =
	| { type: "ready"; url: string }
	| { type: "fault" }
	| { type: "stopped" }
	| { type: "verify"; rpcId: string; token: string }
	| { type: "tool"; rpcId: string; token: string; call: ToolCall }
	| { type: "cancel"; rpcId: string };
export type ParentReply =
	| { type: "verified"; rpcId: string; status: VerifyStatus }
	| { type: "result"; rpcId: string; result: ToolResult };
export type ParentMessage = { type: "init"; config: WorkerConfig } | { type: "close" } | ParentReply;

export interface WorkerPort {
	onMessage(handler: (message: unknown) => void): void;
	onClose(handler: () => void): void;
	send(message: WorkerMessage): void;
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function id(value: unknown): value is string {
	return typeof value === "string" && recordIdPattern.test(value);
}

function bearer(value: unknown): value is string {
	return typeof value === "string" && value.length <= maxBearerLength && bearerPattern.test(value);
}

function httpsIdentifier(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[a-z0-9.:[\]-]+(?:\/[A-Za-z0-9._~/-]*)?$/.test(value)) {
		return false;
	}
	try {
		const url = new URL(value);
		return (url.href === value || url.origin === value) && url.pathname.length <= 1024;
	} catch {
		return false;
	}
}

export function parseWorkerConfig(value: unknown): WorkerConfig | undefined {
	const config = object(value);
	if (!config) return undefined;
	const { resourceUrl, authorizationServer, scopes, externalMcpUrl, externalLoopbackPort } = config;
	const scopePattern = /^[A-Za-z0-9:._/-]{1,128}$/;
	if ((resourceUrl !== "" && !httpsIdentifier(resourceUrl)) || !httpsIdentifier(authorizationServer) ||
		!Array.isArray(scopes) || scopes.length !== 2) {
		return undefined;
	}
	const [read, submit]: unknown[] = scopes;
	if (typeof read !== "string" || typeof submit !== "string" || read === submit || !scopePattern.test(read) || !scopePattern.test(submit)) {
		return undefined;
	}
	const external = externalMcpUrl !== undefined || externalLoopbackPort !== undefined;
	if (external && (!resourceUrl || !httpsIdentifier(externalMcpUrl) || typeof externalMcpUrl !== "string" ||
		new URL(externalMcpUrl).pathname !== "/mcp" || new URL(externalMcpUrl).port !== "" ||
		typeof externalLoopbackPort !== "number" || !Number.isInteger(externalLoopbackPort) || externalLoopbackPort < 1024 || externalLoopbackPort > 65535)) return undefined;
	return { resourceUrl, authorizationServer, scopes: [read, submit],
		...(external ? { externalMcpUrl: externalMcpUrl as string, externalLoopbackPort: externalLoopbackPort as number } : {}) };
}

export function parseWorkerMessage(raw: unknown): WorkerMessage | undefined {
	const message = object(raw);
	if (!message) return undefined;
	const { type, rpcId, token, url } = message;
	if (type === "ready" && typeof url === "string") {
		const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(url)?.[1];
		if (port && Number(port) <= 65535) return { type, url };
	}
	if (type === "fault" || type === "stopped") return { type };
	if (!id(rpcId)) return undefined;
	if (type === "cancel") return { type, rpcId };
	if (!bearer(token)) return undefined;
	if (type === "verify") return { type, rpcId, token };
	if (type === "tool") {
		const call = object(message.call);
		const parsed = typeof call?.name === "string" &&
			parseToolInput(call.name, call.input);
		if (parsed) return { type, rpcId, token, call: parsed };
	}
	return undefined;
}

function parseToolResult(raw: unknown): ToolResult | undefined {
	const result = object(raw);
	if (result?.ok === true && object(result.value)) {
		try {
			const value: Record<string, unknown> = JSON.parse(canonicalJson(result.value, maxJsonBytes, "VALIDATION_FAILED"));
			return { ok: true, value };
		} catch { return undefined; }
	}
	if (result?.ok === false) {
		const { code } = result;
		if (code === "UNAVAILABLE" || code === "INSUFFICIENT_SCOPE" || code === "INVALID_TOKEN") return { ok: false, code };
		if (Value.Check(collaborationError, { code, detail: "Tool call failed." })) {
			return { ok: false, code: code as ErrorCode };
		}
	}
	return undefined;
}

export function parseParentMessage(raw: unknown): ParentMessage | undefined {
	const message = object(raw);
	if (!message) return undefined;
	const { type, rpcId, status } = message;
	if (type === "init") {
		const config = parseWorkerConfig(message.config);
		if (config) return { type, config };
	}
	if (type === "close") return { type };
	if (!id(rpcId)) return undefined;
	if (type === "verified" && (status === "authorized" || status === "invalid" || status === "insufficient_scope" || status === "unavailable")) {
		return { type, rpcId, status };
	}
	if (type === "result") {
		const result = parseToolResult(message.result);
		if (result) return { type, rpcId, result };
	}
	return undefined;
}
