import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, isJsonContentType, isLegacyRequest, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createServer } from "node:http";
import { maxJsonBytes } from "../../../collaboration/contracts.ts";
import type { ToolCall } from "./contracts.ts";
import { bearerPattern, maxBearerLength, maxRpcInFlight, type ToolResult, type VerifyStatus, type WorkerConfig } from "./rpc.ts";
import { authChallenge, handoffServer } from "./tools.ts";

const loopback = "127.0.0.1";
const mcpPath = "/mcp";
const metadataPath = "/.well-known/oauth-protected-resource";
const httpDeadlineMs = 25_000;
const unavailable: ToolResult = { ok: false, code: "UNAVAILABLE" };

interface Gateway {
	verify(token: string, signal: AbortSignal): Promise<VerifyStatus>;
	call(token: string, call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
}

function readBearer(request: Request): string | undefined {
	const authorization = request.headers.get("authorization");
	if (!authorization || authorization.length > maxBearerLength + 7) return undefined;
	const match = /^Bearer (.+)$/i.exec(authorization);
	return match && bearerPattern.test(match[1]) ? match[1] : undefined;
}

function jsonRpcError(status: number, code: number, message: string, id: unknown = null): Response {
	return Response.json({ jsonrpc: "2.0", error: { code, message }, id }, { status });
}

/** The listener authenticates every MCP HTTP exchange. Parent dispatch checks the grant again before touching business state. */
export async function listenHandoffMcp(config: WorkerConfig, gateway: Gateway, onFault: () => void) {
	const resource = config.resourceUrl ? new URL(config.resourceUrl) : undefined;
	const external = config.externalMcpUrl ? new URL(config.externalMcpUrl) : undefined;
	const metadata = resource && new URL(metadataPath + (resource.pathname === "/" ? "" : resource.pathname), resource.origin);
	const discoveryPaths = new Set([metadataPath, metadataPath + mcpPath]);
	if (metadata) discoveryPaths.add(metadata.pathname);
	const tools = (requestInfo?: Request) => {
		const token = requestInfo && readBearer(requestInfo);
		return handoffServer(config, (call, signal) => token && requestInfo
			? gateway.call(token, call, AbortSignal.any([signal, requestInfo.signal]))
			: Promise.resolve(unavailable));
	};
	const handler = metadata && createMcpHandler(({ requestInfo }) => tools(requestInfo),
		{ legacy: external ? "reject" : "stateless", ...(external ? { responseMode: "json" as const } : {}), keepAliveMs: 0, maxRequestBodySize: maxJsonBytes });
	const authorizationFailure = (request: Request, status: Exclude<VerifyStatus, "authorized">): Response => {
		if (status === "unavailable") return new Response("ThermalSim connection unavailable.", { status: 503 });
		const insufficient = status === "insufficient_scope";
		const error = insufficient ? "insufficient_scope" : request.headers.has("authorization") ? "invalid_token" : undefined;
		return new Response(insufficient ? "Read scope required." : "Authentication required.", {
			status: insufficient ? 403 : 401,
			// The tunnel discovers metadata on the loopback origin, then rewrites
			// this header and the metadata resource for its public endpoint.
			headers: { "WWW-Authenticate": authChallenge(new URL(metadataPath + mcpPath, external?.origin ?? request.url).href, config.scopes, error) },
		});
	};
	const transport = toNodeHandler({
		async fetch(request) {
			const token = readBearer(request);
			if (!handler || !token) return authorizationFailure(request, "invalid");
			const status = await gateway.verify(token, request.signal);
			if (status !== "authorized") return authorizationFailure(request, status);
			if (!isJsonContentType(request.headers.get("content-type"))) {
				return jsonRpcError(415, -32600, "Expected JSON.");
			}
			let body: unknown;
			try { body = await request.json(); }
			catch { return jsonRpcError(400, -32700, "Invalid JSON."); }
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				return jsonRpcError(400, -32600, "Send one MCP message per request.");
			}
			// This server serves bounded exchanges. Subscriptions would hold the request open.
			if ("method" in body && body.method === "subscriptions/listen") {
				const id = "id" in body && (typeof body.id === "number" || typeof body.id === "string") ? body.id : null;
				return jsonRpcError(400, -32601, "Subscriptions are unavailable.", id);
			}
			if (external && await isLegacyRequest(request, body)) {
				const instance = tools(request);
				const legacy = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: maxJsonBytes });
				try { await instance.connect(legacy); return await legacy.handleRequest(request, { parsedBody: body }); }
				finally { await Promise.allSettled([legacy.close(), instance.close()]); }
			}
			return handler.fetch(request, { parsedBody: body });
		},
	}, { maxRequestBodySize: maxJsonBytes });

	let accepting = true;
	let requests = 0;
	const server = createServer({
		requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1000,
		keepAliveTimeout: 1_000, maxHeaderSize: 16 * 1024,
	}, (request, response) => {
		response.setHeader("Cache-Control", "no-store");
		const address = server.address();
		const host = address && typeof address === "object" ? `${loopback}:${address.port}` : undefined;
		if (!accepting) { response.writeHead(503, { Connection: "close" }).end(); return; }
		if (!host || request.headers.host !== host ||
			request.headersDistinct.host?.length !== 1 ||
			(request.headers.origin !== undefined && request.headers.origin !== `http://${host}` && request.headers.origin !== external?.origin)) {
			response.writeHead(403, { Connection: "close" }).end("Forbidden origin or host.");
			return;
		}
		if (request.url && discoveryPaths.has(request.url)) {
			if (request.method !== "GET" && request.method !== "HEAD") {
				response.writeHead(405, { Allow: "GET, HEAD", Connection: "close" }).end();
				return;
			}
			response.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
			response.end(request.method === "HEAD" ? undefined : JSON.stringify({
				resource: external?.href ?? `http://${host}${mcpPath}`,
				authorization_servers: [config.authorizationServer],
				bearer_methods_supported: ["header"],
				scopes_supported: config.scopes,
			}));
			return;
		}
		if (request.url !== mcpPath) { response.writeHead(404, { Connection: "close" }).end(); return; }
		if (request.method !== "POST") {
			response.writeHead(405, { Allow: "POST", Connection: "close" }).end();
			return;
		}
		if ((request.headersDistinct.authorization?.length ?? 0) > 1) {
			response.writeHead(400, { Connection: "close" }).end("Invalid Authorization header.");
			return;
		}
		if (requests >= maxRpcInFlight) { response.writeHead(503, { Connection: "close" }).end(); return; }
		requests++;
		const deadline = setTimeout(() => response.destroy(), httpDeadlineMs);
		const complete = () => {
			response.off("finish", complete);
			response.off("close", complete);
			clearTimeout(deadline);
			requests--;
		};
		response.once("finish", complete);
		response.once("close", complete);
		void transport(request, response).catch(() => {
			if (!response.headersSent && !response.destroyed) response.writeHead(500, { Connection: "close" }).end();
			else response.destroy();
		});
	});
	server.maxConnections = maxRpcInFlight * 4;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.externalLoopbackPort ?? 0, loopback, () => {
			server.off("error", reject);
			server.on("error", onFault);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("MCP listener could not start.");
	return {
		url: `http://${loopback}:${address.port}${mcpPath}`,
		async close() {
			accepting = false;
			const closed = new Promise<void>(resolve => server.close(() => resolve()));
			server.closeAllConnections();
			await Promise.all([closed, handler?.close()]);
		},
	};
}
