import { handoffScopes, publicHttps } from "./oauth.ts";

const maxMetadataBytes = 4096;

/** Check public OAuth discovery without sending a token, task ID or project data. */
export async function verifyExternalIngress(
	config: { externalMcpUrl?: string; issuer: string }, signal: AbortSignal, fetcher: typeof fetch = fetch,
): Promise<void> {
	const external = publicHttps(config.externalMcpUrl ?? "");
	const url = new URL("/.well-known/oauth-protected-resource" + external.pathname, external.origin);
	const response = await fetcher(url.href, {
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
		headers: { accept: "application/json" },
	});
	const failure = () => new Error("Invalid external MCP discovery.");
	if (!response.ok || !response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
		await response.body?.cancel();
		throw failure();
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			size += item.value.byteLength;
			if (size > maxMetadataBytes) throw failure();
			chunks.push(item.value);
		}
	} finally { await reader.cancel().catch(() => undefined); }
	const metadata = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (metadata?.resource !== external.href ||
		!Array.isArray(metadata.authorization_servers) || metadata.authorization_servers.length !== 1 || metadata.authorization_servers[0] !== config.issuer ||
		!Array.isArray(metadata.scopes_supported) || metadata.scopes_supported.length !== handoffScopes.length ||
		!handoffScopes.every(scope => metadata.scopes_supported.includes(scope))) throw failure();
}
