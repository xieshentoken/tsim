import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ProbeDownloadError, validatedFileUrl } from "./p7-download.ts";

export const maxFileBytes = 16 * 1024 * 1024;
const downloadTimeoutMs = 20_000;

export class TransferError extends Error {
	readonly code: string;
	readonly origin?: { hostname?: string; scheme?: string; port?: number };

	constructor(code: string, origin?: TransferError["origin"]) {
		super(code);
		this.code = code;
		this.origin = origin;
	}
}

export interface FileIdentity { size: number; sha256: string }

/** P7's two proven HTTPS origins remain the only admissible return destinations. */
export function validateReturnUrl(downloadUrl: string) {
	try { return validatedFileUrl(downloadUrl); }
	catch (error) {
		if (error instanceof ProbeDownloadError) {
			const { hostname, scheme, port } = error.urlRejection ?? {};
			throw new TransferError(error.code, { hostname, scheme, port });
		}
		throw new TransferError("INVALID_URL");
	}
}

export async function downloadReturn(downloadUrl: string, path: string, expected: FileIdentity, signal: AbortSignal, fetchFile = fetch,
	limits = { maxBytes: maxFileBytes, timeoutMs: downloadTimeoutMs }) {
	const url = validateReturnUrl(downloadUrl);
	if (!Number.isSafeInteger(expected.size) || expected.size < 1 || expected.size > limits.maxBytes) {
		throw new TransferError("INVALID_SIZE");
	}
	const deadline = AbortSignal.timeout(limits.timeoutMs);
	const abort = AbortSignal.any([signal, deadline]);
	let body: ReadableStream<Uint8Array> | null = null;
	let started = false;
	try {
		abort.throwIfAborted();
		const response = await fetchFile(url, {
			method: "GET", redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer",
			headers: { "accept-encoding": "identity" }, signal: abort,
		});
		body = response.body;
		if (response.redirected || (response.status >= 300 && response.status < 400)) throw new TransferError("REDIRECT");
		if (response.status !== 200) throw new TransferError("HTTP_FAILED");
		const length = response.headers.get("content-length");
		const encoding = response.headers.get("content-encoding");
		if (!body || (length !== null && (!/^\d+$/.test(length) || Number(length) !== expected.size)) ||
			(encoding !== null && encoding.toLowerCase() !== "identity")) throw new TransferError("INVALID_BODY");
		const hash = createHash("sha256");
		let size = 0;
		const check = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				size += chunk.length;
				if (size > expected.size) return done(new TransferError("TOO_LARGE"));
				hash.update(chunk);
				return done(null, chunk);
			},
		});
		started = true;
		await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), check,
			createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal: abort });
		if (size !== expected.size || hash.digest("hex") !== expected.sha256) throw new TransferError("HASH_OR_SIZE_MISMATCH");
	} catch (error) {
		if (signal.aborted) throw new TransferError("CANCELLED");
		if (deadline.aborted) throw new TransferError("TIMED_OUT");
		if (error instanceof TransferError) throw error;
		throw new TransferError("DOWNLOAD_FAILED");
	} finally {
		if (!started) void body?.cancel().catch(() => {});
	}
}

export async function checkStepEnvelope(path: string, size: number) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const prefix = Buffer.alloc(32);
		const suffix = Buffer.alloc(Math.min(size, 64));
		await file.read(prefix, 0, prefix.length, 0);
		await file.read(suffix, 0, suffix.length, size - suffix.length);
		if (!prefix.toString("ascii").startsWith("ISO-10303-21;") ||
			!suffix.toString("ascii").trimEnd().endsWith("END-ISO-10303-21;")) {
			throw new TransferError("INVALID_STEP_ENVELOPE");
		}
	} finally { await file.close(); }
}
