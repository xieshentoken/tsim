import { maxAutomaticStepBytes } from "../../../collaboration/cad.ts";

export const maxProbeFileBytes = maxAutomaticStepBytes;
const downloadTimeoutMs = 8_000;
const fileHosts = new Set(["files.oaiusercontent.com", "sdmntprwestus3.oaiusercontent.com"]);

const messages = {
	INVALID_URL: "The file link did not pass the probe's download URL checks.",
	CANCELLED: "The file download was cancelled.",
	TIMED_OUT: "The file download timed out.",
	REDIRECT: "The file download returned a redirect.",
	HTTP_FAILED: "The file host did not return a complete file.",
	INVALID_BODY: "The file host returned an invalid file body.",
	TOO_LARGE: "The file exceeds the 64 KiB probe limit.",
	DOWNLOAD_FAILED: "The file could not be downloaded.",
} as const;

type UrlRejection = {
	reason: "MALFORMED_URL" | "SCHEME_NOT_ALLOWED" | "UNSAFE_AUTHORITY" | "UNSAFE_COMPONENT" | "HOST_NOT_ALLOWED" | "PORT_NOT_ALLOWED";
	scheme?: "http" | "https" | "sandbox" | "file" | "blob" | "data";
	hostname?: string;
	port?: number;
};

export class ProbeDownloadError extends Error {
	readonly code: keyof typeof messages;
	readonly urlRejection?: UrlRejection;

	constructor(code: keyof typeof messages, urlRejection?: UrlRejection) {
		super(messages[code]);
		this.name = "ProbeDownloadError";
		this.code = code;
		this.urlRejection = urlRejection;
	}
}

export function validatedFileUrl(input: string): URL {
	const invalid = (urlRejection: UrlRejection) => new ProbeDownloadError("INVALID_URL", urlRejection);
	if (typeof input !== "string" || input.length > 8192) throw invalid({ reason: "MALFORMED_URL" });
	const rawScheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(input)?.[1]?.toLowerCase();
	if (rawScheme !== "https" && rawScheme !== "http") {
		const scheme = rawScheme === "sandbox" || rawScheme === "file" || rawScheme === "blob" || rawScheme === "data"
			? rawScheme : undefined;
		throw invalid({ reason: rawScheme ? "SCHEME_NOT_ALLOWED" : "MALFORMED_URL", ...(scheme ? { scheme } : {}) });
	}
	if (/[\x00-\x20\x7f\\#]/.test(input)) throw invalid({ reason: "UNSAFE_COMPONENT", scheme: rawScheme });
	// Check the original authority as well as the parsed URL. The URL parser
	// normalizes encoded or Unicode host characters and an explicit default port.
	const authority = /^https?:\/\/([^/?]+)(?=\/|\?|$)/i.exec(input)?.[1]?.toLowerCase();
	const match = /^([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?$/.exec(authority ?? "");
	const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
	if (!match || !hostPattern.test(match[1])) throw invalid({ reason: "UNSAFE_AUTHORITY", scheme: rawScheme });
	let url: URL;
	try { url = new URL(input); }
	catch { throw invalid({ reason: "MALFORMED_URL", scheme: rawScheme }); }
	if (url.hostname !== match[1] || url.username || url.password || url.hash) {
		throw invalid({ reason: "UNSAFE_AUTHORITY", scheme: rawScheme });
	}
	const origin = { scheme: rawScheme, hostname: url.hostname, port: Number(url.port || (rawScheme === "https" ? 443 : 80)) } as const;
	if (rawScheme !== "https") throw invalid({ reason: "SCHEME_NOT_ALLOWED", ...origin });
	if (url.port) throw invalid({ reason: "PORT_NOT_ALLOWED", ...origin });
	if (!fileHosts.has(url.hostname)) throw invalid({ reason: "HOST_NOT_ALLOWED", ...origin });
	// The probe only accepts the original host form and an explicit path.
	if (!/^https:\/\/[^/?]+\//i.test(input)) throw invalid({ reason: "MALFORMED_URL", ...origin });
	return url;
}

/** Download one bounded ChatGPT file. URL diagnostics expose only a parsed origin and a fixed rejection reason. */
export async function downloadProbeFile(downloadUrl: string, signal: AbortSignal, fetchFile: typeof fetch = fetch): Promise<Buffer> {
	const url = validatedFileUrl(downloadUrl);
	const deadline = AbortSignal.timeout(downloadTimeoutMs);
	const abort = AbortSignal.any([signal, deadline]);
	let body: ReadableStream<Uint8Array> | null = null;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let complete = false;
	const cancelReader = () => { void reader?.cancel().catch(() => {}); };
	try {
		abort.throwIfAborted();
		const response = await fetchFile(url, {
			method: "GET",
			redirect: "manual",
			credentials: "omit",
			referrerPolicy: "no-referrer",
			headers: { "accept-encoding": "identity" },
			signal: abort,
		});
		body = response.body;
		abort.throwIfAborted();
		if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
			throw new ProbeDownloadError("REDIRECT");
		}
		if (response.status !== 200) throw new ProbeDownloadError("HTTP_FAILED");
		const length = response.headers.get("content-length");
		const encoding = response.headers.get("content-encoding");
		if (!body || (length !== null && !/^\d+$/.test(length)) ||
			(encoding !== null && encoding.toLowerCase() !== "identity")) {
			throw new ProbeDownloadError("INVALID_BODY");
		}
		const advertised = length === null ? undefined : Number(length);
		if (advertised !== undefined && advertised > maxProbeFileBytes) throw new ProbeDownloadError("TOO_LARGE");
		reader = body.getReader();
		abort.addEventListener("abort", cancelReader, { once: true });
		const chunks: Buffer[] = [];
		let size = 0;
		while (true) {
			abort.throwIfAborted();
			const { done, value } = await reader.read();
			abort.throwIfAborted();
			if (done) break;
			if (value.byteLength > maxProbeFileBytes - size) throw new ProbeDownloadError("TOO_LARGE");
			if (value.byteLength) chunks.push(Buffer.from(value));
			size += value.byteLength;
		}
		if (size === 0 || (advertised !== undefined && size !== advertised)) throw new ProbeDownloadError("INVALID_BODY");
		complete = true;
		return Buffer.concat(chunks, size);
	} catch (error) {
		if (signal.aborted) throw new ProbeDownloadError("CANCELLED");
		if (deadline.aborted) throw new ProbeDownloadError("TIMED_OUT");
		if (error instanceof ProbeDownloadError) throw error;
		throw new ProbeDownloadError("DOWNLOAD_FAILED");
	} finally {
		abort.removeEventListener("abort", cancelReader);
		if (!complete) {
			// Releasing a failed transfer must not extend its deadline or change its error.
			const cleanup = reader ? reader.cancel() : body?.cancel();
			void cleanup?.catch(() => {});
		}
		reader?.releaseLock();
	}
}
