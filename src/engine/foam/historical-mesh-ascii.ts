import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { BigIntStats } from "node:fs";

const CHUNK_BYTES = 512 * 1024;
const TOKEN_LIMIT = 8192;
const scalarPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;

export function meshLabel(token: string): number {
	const value = Number(token);
	if (!/^\d+$/.test(token) || !Number.isSafeInteger(value) || value > 0x7fff_ffff) throw new Error("Invalid OpenFOAM label.");
	return value;
}

export function meshCoordinateMm(token: string): number {
	const value = Math.fround(Number(token) * 1000);
	if (!scalarPattern.test(token) || !Number.isFinite(value)) throw new Error("Invalid OpenFOAM coordinate.");
	return value;
}

class AsciiTokens {
	private readonly pattern = /[ \t\v\f\r\n]+|\/\/|\/\*|[(){};]|"[^"\\\r\n]*(?:\\[^\r\n][^"\\\r\n]*)*"|[^\x00-\x20\x7f-\xff"(){};/]+/y;
	private readonly newline = /[\r\n]/g;
	private tail = "";
	private comment?: "line" | "block";

	feed(chunk: string, last: boolean, accept: (token: string) => void) {
		const source = this.tail + chunk;
		this.tail = "";
		let offset = 0;
		while (offset < source.length) {
			if (this.comment === "block") {
				const end = source.indexOf("*/", offset);
				if (end === -1) {
					if (source.endsWith("*")) this.tail = "*";
					break;
				}
				this.comment = undefined;
				offset = end + 2;
				continue;
			}
			if (this.comment === "line") {
				this.newline.lastIndex = offset;
				const end = this.newline.exec(source);
				if (!end) break;
				this.comment = undefined;
				offset = end.index + 1;
				continue;
			}
			this.pattern.lastIndex = offset;
			const token = this.pattern.exec(source)?.[0];
			if (!token) {
				const incomplete = source[offset] === '"' || source[offset] === "/" && offset === source.length - 1;
				if (last || !incomplete || source.length - offset > TOKEN_LIMIT) throw new Error("Unexpected OpenFOAM list content.");
				this.tail = source.slice(offset);
				break;
			}
			if (token === "//") this.comment = "line";
			else if (token === "/*") this.comment = "block";
			else if (token.charCodeAt(0) > 32) {
				if (token.length > TOKEN_LIMIT) throw new Error("An OpenFOAM token exceeds the preview limit.");
				const delimited = token[0] === '"' || token.length === 1 && "(){};".includes(token);
				if (!last && !delimited && this.pattern.lastIndex === source.length) {
					this.tail = token;
					break;
				}
				accept(token);
			}
			offset = this.pattern.lastIndex;
		}
		if (last && this.comment === "block") throw new Error("Unclosed OpenFOAM comment.");
	}
}

type ListBody = { token(token: string): boolean; uniform?(token: string, count: number): void };
interface ListFormat {
	object: string;
	className: RegExp;
	maxCount: number;
	start(count: number, note?: string): ListBody;
}

class AsciiList {
	private step: "FoamFile" | "headerOpen" | "headerField" | "headerValue" | "headerEnd" | "count" | "open" |
		"rows" | "uniform" | "uniformClose" | "close" | "trailer" | "end" = "FoamFile";
	private readonly header = new Map<string, string>();
	private field = "";
	private rowsLeft = 0;
	private body?: ListBody;
	private readonly format: ListFormat;
	constructor(format: ListFormat) { this.format = format; }

	accept(token: string) {
		switch (this.step) {
			case "rows":
				if (this.body!.token(token) && --this.rowsLeft === 0) this.step = "close";
				return;
			case "FoamFile":
				if (token !== "FoamFile") throw new Error("Expected an OpenFOAM file header.");
				this.step = "headerOpen";
				return;
			case "headerOpen":
				if (token !== "{") throw new Error("Invalid OpenFOAM file header.");
				this.step = "headerField";
				return;
			case "headerField":
				if (token === "}") {
					if (this.header.get("format") !== "ascii") throw new Error("Preview requires uncompressed ASCII polyMesh files.");
					if (!this.format.className.test(this.header.get("class") ?? "") || this.header.get("object") !== this.format.object)
						throw new Error(`Unexpected OpenFOAM object ${this.format.object}.`);
					this.step = "count";
					return;
				}
				if (!/^\w+$/.test(token) || this.header.has(token) || this.header.size >= 32) throw new Error("Invalid OpenFOAM header field.");
				this.field = token;
				this.step = "headerValue";
				return;
			case "headerValue":
				if ("(){};".includes(token)) throw new Error("Invalid OpenFOAM header value.");
				this.header.set(this.field, token);
				this.step = "headerEnd";
				return;
			case "headerEnd":
				if (token !== ";") throw new Error("Invalid OpenFOAM header field ending.");
				this.step = "headerField";
				return;
			case "count":
				this.rowsLeft = meshLabel(token);
				if (this.rowsLeft > this.format.maxCount) throw new Error(`The ${this.format.object} array exceeds the historical preview limit.`);
				this.body = this.format.start(this.rowsLeft, this.header.get("note"));
				this.step = "open";
				return;
			case "open":
				if (token === "{" && this.rowsLeft && this.body!.uniform) this.step = "uniform";
				else if (token === "(") this.step = this.rowsLeft ? "rows" : "close";
				else throw new Error("Invalid OpenFOAM list opening.");
				return;
			case "uniform":
				this.body!.uniform!(token, this.rowsLeft);
				this.step = "uniformClose";
				return;
			case "uniformClose":
			case "close":
				if (token !== (this.step === "close" ? ")" : "}")) throw new Error("OpenFOAM list count or closing delimiter disagrees.");
				this.step = "trailer";
				return;
			case "trailer":
				if (token === ";") { this.step = "end"; return; }
				// Fall through for extra data.
			case "end":
				throw new Error("Unexpected data after OpenFOAM list.");
		}
	}

	finish() {
		if (this.step !== "trailer" && this.step !== "end") throw new Error("Incomplete OpenFOAM list.");
	}
}

function sameFile(first: BigIntStats, other: BigIntStats): boolean {
	return other.isFile() && other.nlink === 1n && first.dev === other.dev && first.ino === other.ino && first.size === other.size &&
		first.mtimeNs === other.mtimeNs && first.ctimeNs === other.ctimeNs;
}

async function readSealedHistoricalFoamFile(path: string, maxBytes: number, signal?: AbortSignal,
	consume?: (chunk: Buffer, last: boolean) => void) {
	signal?.throwIfAborted();
	if (await realpath(path) !== path) throw new Error("Linked OpenFOAM files cannot be used for preview.");
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || before.nlink !== 1n || !before.size) throw new Error("Expected a regular OpenFOAM file.");
		if (before.size > BigInt(maxBytes)) throw new Error("The saved polyMesh exceeds the historical preview input budget.");
		const bytes = Number(before.size);
		const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, bytes));
		const digest = createHash("sha256");
		for (let offset = 0; offset < bytes;) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset);
			if (!bytesRead) throw new Error("Incomplete OpenFOAM file.");
			const chunk = buffer.subarray(0, bytesRead);
			digest.update(chunk);
			offset += bytesRead;
			consume?.(chunk, offset === bytes);
		}
		if (!sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await lstat(path, { bigint: true })) || await realpath(path) !== path)
			throw new Error("The OpenFOAM file changed during preview.");
		return { bytes, sha256: digest.digest("hex") };
	} finally { await handle.close(); }
}

/** Exact-byte revalidation of a list whose digest already passed full native validation. */
export async function hashHistoricalFoamFile(path: string, maxBytes: number, signal?: AbortSignal) {
	return readSealedHistoricalFoamFile(path, maxBytes, signal);
}

/** Hash the original bytes as they enter the tokenizer and validate the file before returning the digest. */
export async function readHistoricalFoamList(path: string, format: ListFormat, maxBytes: number, signal?: AbortSignal) {
	const lexer = new AsciiTokens();
	const list = new AsciiList(format);
	const accept = (token: string) => list.accept(token);
	const result = await readSealedHistoricalFoamFile(path, maxBytes, signal,
		(chunk, last) => lexer.feed(chunk.toString("latin1"), last, accept));
	list.finish();
	return result;
}
