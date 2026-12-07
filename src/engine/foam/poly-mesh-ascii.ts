import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";

export class MeshPreviewLimit extends Error {}
export const meshPreviewInputBytes = 64 * 1024 * 1024;

export async function readNativeMeshFile(path: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	if (await realpath(path) !== path) throw new Error("Linked OpenFOAM files cannot be used for preview.");
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || before.nlink !== 1n || !before.size) throw new Error("Expected a regular OpenFOAM file.");
		if (before.size > BigInt(limit)) throw new MeshPreviewLimit("The saved polyMesh exceeds the preview input budget.");
		const bytes = Buffer.alloc(Number(before.size));
		let offset = 0;
		while (offset < bytes.length) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset);
			if (!bytesRead) throw new Error("Incomplete OpenFOAM file.");
			offset += bytesRead;
		}
		const after = await handle.stat({ bigint: true });
		const visible = await lstat(path, { bigint: true });
		if (await realpath(path) !== path || !visible.isFile() || visible.nlink !== 1n || before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || visible.dev !== after.dev || visible.ino !== after.ino ||
			visible.size !== after.size || visible.mtimeNs !== after.mtimeNs || visible.ctimeNs !== after.ctimeNs)
			throw new Error("The OpenFOAM file changed during preview.");
		return bytes;
	} finally { await handle.close(); }
}

const numberFormat = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;

export class FoamAsciiList {
	readonly count: number;
	readonly header: string;
	private position: number;
	private uniform?: number;
	private remainingUniform = 0;
	private readonly text: string;
	private readonly tokens = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[(){};]|[^\s(){};/]+/y;

	constructor(text: string, object: string, className: RegExp, limit: number, allowUniform = false) {
		const header = /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*FoamFile\s*\{([^}]+)\}/.exec(text.slice(0, 8192));
		if (!header || !/\bformat\s+ascii\s*;/.test(header[1])) throw new Error("Preview supports the application's uncompressed ASCII polyMesh files.");
		this.header = header[1];
		this.text = text;
		const declaredClass = /(?:^|\s)class\s+(\S+)\s*;/.exec(this.header)?.[1];
		const declaredObject = /(?:^|\s)object\s+(\S+)\s*;/.exec(this.header)?.[1];
		if (!declaredClass || !className.test(declaredClass) || declaredObject !== object) throw new Error(`Unexpected OpenFOAM object ${object}.`);
		this.position = header[0].length;
		this.count = this.label();
		if (this.count > limit) throw new MeshPreviewLimit(`The ${object} array exceeds the preview limit.`);
		const delimiter = this.token();
		if (delimiter === "{") {
			if (!allowUniform || !this.count) throw new Error("Unsupported uniform OpenFOAM list.");
			this.uniform = this.label();
			this.remainingUniform = this.count;
		} else if (delimiter !== "(") throw new Error("Malformed OpenFOAM list.");
	}

	token(): string | undefined {
		while (this.position < this.text.length) {
			this.tokens.lastIndex = this.position;
			const value = this.tokens.exec(this.text)?.[0];
			if (!value) throw new Error("Unexpected OpenFOAM list content.");
			this.position = this.tokens.lastIndex;
			if (!/^\s|^\/\//.test(value) && !value.startsWith("/*")) return value;
		}
	}

	require(expected: string) {
		if (this.token() !== expected) throw new Error("Malformed OpenFOAM list.");
	}

	label(): number {
		if (this.uniform !== undefined) {
			if (!this.remainingUniform) throw new Error("Unexpected end of uniform OpenFOAM labels.");
			this.remainingUniform--;
			return this.uniform;
		}
		const token = this.token() ?? "";
		const value = Number(token);
		if (!/^\d+$/.test(token) || !Number.isSafeInteger(value) || value > 0x7fff_ffff) throw new Error("Invalid OpenFOAM label.");
		return value;
	}

	scalar(): number {
		const token = this.token() ?? "";
		const value = Number(token);
		if (!numberFormat.test(token) || !Number.isFinite(value)) throw new Error("Invalid OpenFOAM coordinate.");
		return value;
	}

	finish() {
		if (this.remainingUniform) throw new Error("Incomplete uniform OpenFOAM list.");
		this.require(this.uniform === undefined ? ")" : "}");
		const next = this.token();
		if (next !== undefined && (next !== ";" || this.token() !== undefined)) throw new Error("Unexpected data after OpenFOAM list.");
	}
}
