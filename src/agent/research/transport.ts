/** Bounded HTTPS reads. Resolve once, reject private addresses, and pin the connection. */
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

export function isPublicAddress(address: string): boolean {
	if (isIP(address) === 4) {
		const [a, b, c] = address.split(".").map(Number);
		return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
	}
	if (isIP(address) === 6) {
		// Accept ordinary global unicast only. Exclude mapped, transition and documentation ranges.
		const parts = address.toLowerCase().split(":");
		const first = parseInt(parts[0] || "0", 16);
		const second = parseInt(parts[1] || "0", 16);
		return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff && !(first === 0x2001 && (second <= 0x1ff || second === 0xdb8));
	}
	return false;
}

export function publicUrl(input: string): URL {
	if (typeof input !== "string" || input.length > 4096) throw new Error("Enter a public HTTPS URL (up to 4096 characters).");
	let url: URL;
	try { url = new URL(input); } catch { throw new Error("Enter a valid public HTTPS URL."); }
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || !host.includes(".") && !isIP(host) || /(^|\.)(localhost|local|internal|home|lan|test|invalid)$/.test(host) || (isIP(host) && !isPublicAddress(host))) throw new Error("Only public HTTPS sources on port 443 are allowed; local/private addresses and credentials are blocked.");
	url.hash = "";
	return url;
}

export async function resolvePublicTarget(url: URL, resolve = lookup): Promise<{ address: string; family: number }> {
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host, { all: true, verbatim: true });
	if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error("Source resolves to a private or reserved address; request blocked.");
	return addresses.find(a => a.family === 4) ?? addresses[0];
}

export interface PublicResponse { url: string; type: string; body: Buffer }
export interface ReadOptions { signal?: AbortSignal; headers?: Record<string, string>; maxBytes?: number; allowRedirects?: boolean }
export type PublicReader = (url: string, options?: ReadOptions) => Promise<PublicResponse>;

/** Dependencies are explicit so connection and redirect behavior can be tested without a server. */
export function createPublicReader(deps: { resolve?: typeof lookup; request?: typeof request } = {}): PublicReader {
	return async (input, options = {}) => {
		const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(options.signal ? [options.signal] : [])]);
		let url = publicUrl(input);
		for (let redirects = 0; redirects <= 4; redirects++) {
			signal.throwIfAborted();
			const target = await abortable(resolvePublicTarget(url, deps.resolve), signal);
			const reply = await new Promise<{ status: number; location?: string; type: string; body: Buffer }>((resolve, reject) => {
				const req = (deps.request ?? request)(url, {
					agent: false, signal,
					headers: { "User-Agent": "ThermalSim/0.1 (public source research)", Accept: "text/html,application/pdf,text/plain,application/json,application/xml;q=0.8,*/*;q=0.1", "Accept-Encoding": "identity", ...options.headers },
					lookup: (_host, opts, callback) => {
						if (opts.all) callback(null, [target]);
						else callback(null, target.address, target.family);
					},
				}, res => {
					const status = res.statusCode ?? 0;
					if (status >= 300 && status < 400) { res.destroy(); resolve({ status, location: res.headers.location, type: "", body: Buffer.alloc(0) }); return; }
					if (status !== 200) { res.destroy(); reject(new Error(`Source ${url.hostname} returned HTTP ${status}.`)); return; }
					const limit = options.maxBytes ?? 5_000_000;
					if (Number(res.headers["content-length"]) > limit) { res.destroy(); reject(new Error(`Source exceeds the ${limit} byte download limit.`)); return; }
					const chunks: Buffer[] = []; let size = 0;
					res.on("data", (chunk: Buffer) => {
						size += chunk.length;
						if (size > limit) { res.destroy(new Error(`Source exceeds the ${limit} byte download limit.`)); return; }
						chunks.push(chunk);
					});
					res.on("error", reject);
					res.on("end", () => resolve({ status, type: String(res.headers["content-type"] ?? "").split(";")[0].toLowerCase(), body: Buffer.concat(chunks) }));
				});
				req.on("error", reject);
				req.end();
			});
			if (reply.status >= 300 && reply.status < 400) {
				if (options.allowRedirects === false || !reply.location || redirects === 4) throw new Error("Source redirect limit reached or redirects are not allowed for this request.");
				url = publicUrl(new URL(reply.location, url).href);
				continue;
			}
			return { url: url.href, type: reply.type, body: reply.body };
		}
		throw new Error("Source redirect limit reached.");
	};
}

export const readPublic = createPublicReader();

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	let listener: () => void = () => {};
	try {
		return await Promise.race([promise, new Promise<never>((_, reject) => { listener = () => reject(signal.reason); signal.addEventListener("abort", listener, { once: true }); })]);
	} finally { signal.removeEventListener("abort", listener); }
}
