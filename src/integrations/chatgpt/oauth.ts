import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import type { ChatGPTConnectionConfig } from "../../app/shared/collaboration.ts";
import { maxBearerLength } from "./mcp/rpc.ts";

export const handoffScopes = ["handoffs:read", "handoffs:submit"] as const;
const documentLimit = 96 * 1024;
const timeout = 5000;

export type Authorization =
	| { status: "authorized"; expiresAt: number }
	| { status: "invalid" | "insufficient_scope" | "unavailable" };
const setupMessages = {
	metadata: "Could not read the OAuth provider metadata. Check the issuer and your network connection.",
	pkce: "The OAuth metadata must publish the exact issuer, authorization-code flow and S256 PKCE support.",
	endpoint: "The authorization, token and signing-key URLs must use the OAuth issuer’s HTTPS origin.",
	keys: "Could not load the OAuth signing keys. Check the provider’s JWKS configuration.",
};
export class OAuthSetupError extends Error {
	constructor(stage: keyof typeof setupMessages) { super(setupMessages[stage]); }
}

function object(input: unknown): Record<string, unknown> {
	if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid OAuth document.");
	return input as Record<string, unknown>;
}

export function publicHttps(value: string): URL {
	const url = new URL(value);
	const hostname = url.hostname;
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port ||
		!hostname.includes(".") || /^[0-9.]+$/.test(hostname) || hostname.endsWith(".") ||
		hostname.endsWith(".localhost") || hostname.endsWith(".local") || value.includes("\\") ||
		/[^\x21-\x7e]/.test(value) || (url.href !== value && url.href !== value + "/")) {
		throw new Error("Enter a canonical public HTTPS URL.");
	}
	return url;
}

async function oauthDocument(url: URL, fetcher: typeof fetch, signal: AbortSignal): Promise<Record<string, unknown>> {
	const response = await fetcher(url.href, {
		redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
		headers: { accept: "application/json" },
	});
	if (response.status === 404) {
		await response.body?.cancel();
		throw new OAuthMetadataNotFound();
	}
	if (!response.ok || !response.body || !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
		await response.body?.cancel();
		throw new Error("OAuth discovery failed.");
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const read = await reader.read();
			if (read.done) break;
			size += read.value.byteLength;
			if (size > documentLimit) throw new Error("OAuth discovery document exceeded its size limit.");
			chunks.push(read.value);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

class OAuthMetadataNotFound extends Error {}

/** The provider issues OAuth codes and tokens. This process only verifies access tokens. */
export async function createOAuthVerifier(config: ChatGPTConnectionConfig, signal: AbortSignal, fetcher = fetch) {
	const issuer = publicHttps(config.issuer);
	const suffix = issuer.pathname === "/" ? "" : issuer.pathname;
	let metadata: Record<string, unknown>;
	try {
		metadata = await oauthDocument(new URL("/.well-known/oauth-authorization-server" + suffix, issuer), fetcher, signal);
	} catch (error) {
		if (!(error instanceof OAuthMetadataNotFound)) throw new OAuthSetupError("metadata");
		try { metadata = await oauthDocument(new URL(config.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration"), fetcher, signal); }
		catch { throw new OAuthSetupError("metadata"); }
	}
	const supports = (key: string, value: string) => Array.isArray(metadata[key]) && metadata[key].includes(value);
	if (metadata.issuer !== config.issuer || !supports("code_challenge_methods_supported", "S256") ||
		!supports("response_types_supported", "code") ||
		(metadata.grant_types_supported !== undefined && !supports("grant_types_supported", "authorization_code"))) {
		throw new OAuthSetupError("pkce");
	}
	function endpoint(key: string): URL {
		const value = metadata[key];
		try {
			const url = typeof value === "string" ? publicHttps(value) : undefined;
			if (url?.origin === issuer.origin) return url;
		} catch {}
		throw new OAuthSetupError("endpoint");
	}
	endpoint("authorization_endpoint");
	endpoint("token_endpoint");
	const jwks = endpoint("jwks_uri");
	const load = (abort: AbortSignal) => oauthDocument(jwks, fetcher, abort);
	const keySet = createRemoteJWKSet(jwks, {
		timeoutDuration: timeout,
		cacheMaxAge: 5 * 60_000,
		cooldownDuration: 30_000,
		[customFetch]: async (url, options) => {
			if (url !== jwks.href) throw new Error("Unexpected signing key endpoint.");
			const keys = await load(AbortSignal.any([signal, options.signal ?? signal]));
			if (!Array.isArray(keys.keys) || keys.keys.length < 1 || keys.keys.length > 64) throw new Error("Invalid signing key set.");
			return Response.json(keys);
		},
	});
	// Discover keys before starting the tunnel. No auth readiness on broken discovery.
	try { await keySet.reload(); }
	catch { throw new OAuthSetupError("keys"); }

	return async (token: string, requiredScope: typeof handoffScopes[number], operationSignal: AbortSignal): Promise<Authorization> => {
		if (signal.aborted || operationSignal.aborted) return { status: "unavailable" };
		if (!config.resourceUrl || !config.ownerSubject || !config.clientId ||
			token.length > maxBearerLength || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return { status: "invalid" };
		try {
			const { payload } = await jwtVerify(token, keySet, {
				issuer: config.issuer, audience: config.resourceUrl,
				algorithms: ["RS256", "ES256", "EdDSA", "Ed25519"],
				requiredClaims: ["exp", "sub", "iat"], clockTolerance: 0,
			});
			if (signal.aborted || operationSignal.aborted) return { status: "unavailable" };
			const owner = payload.sub === config.ownerSubject;
			const client = (payload.client_id ?? payload.azp) === config.clientId &&
				(payload.client_id === undefined || payload.client_id === config.clientId) &&
				(payload.azp === undefined || payload.azp === config.clientId);
			const now = Math.floor(Date.now() / 1000);
			if (!owner || !client || (payload.resource !== undefined && payload.resource !== config.resourceUrl) ||
				!Number.isSafeInteger(payload.iat) || payload.iat! > now || !Number.isSafeInteger(payload.exp) || payload.exp! <= now) {
				return { status: "invalid" };
			}
			const scope = typeof payload.scope === "string" && payload.scope.length <= 2048 ? payload.scope.split(" ") : [];
			if (!scope.includes(handoffScopes[0]) || !scope.includes(requiredScope)) return { status: "insufficient_scope" };
			return { status: "authorized", expiresAt: payload.exp! * 1000 };
		} catch (error) {
			if (signal.aborted || operationSignal.aborted) return { status: "unavailable" };
			return { status: error instanceof errors.JWTExpired || error instanceof errors.JWTClaimValidationFailed ||
				error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid ||
				error instanceof errors.JWSSignatureVerificationFailed || error instanceof errors.JOSEAlgNotAllowed ||
				error instanceof errors.JWKSNoMatchingKey ? "invalid" : "unavailable" };
		}
	};
}
