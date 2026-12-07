import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { maxBrowserStepBytes } from "./cad.ts";
import { CollaborationError } from "./contracts.ts";

export type BrowserStepFile = { name: "browser-source.step" | "browser-received.step"; path: string; sizeBytes: number };
const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function copyBrowserStepSync(source: string, destination: string | undefined, expected: { sha256: string; sizeBytes: number }) {
	if (realpathSync(dirname(source)) !== dirname(source) || expected.sizeBytes < 1 || expected.sizeBytes > maxBrowserStepBytes) {
		throw new CollaborationError("VALIDATION_FAILED");
	}
	const input = openSync(source, readOnly);
	let output: number | undefined;
	try {
		const before = fstatSync(input, { bigint: true });
		if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(expected.sizeBytes)) throw new CollaborationError("STEP_MISMATCH");
		if (destination) output = openSync(destination, "wx", 0o400);
		const chunk = Buffer.alloc(1024 * 1024);
		const hash = createHash("sha256");
		let offset = 0;
		while (offset < expected.sizeBytes) {
			const length = readSync(input, chunk, 0, Math.min(chunk.length, expected.sizeBytes - offset), null);
			if (length === 0) break;
			hash.update(chunk.subarray(0, length));
			if (output !== undefined) {
				for (let written = 0; written < length;) written += writeSync(output, chunk, written, length - written);
			}
			offset += length;
		}
		const after = fstatSync(input, { bigint: true });
		const visible = lstatSync(source, { bigint: true });
		if (offset !== expected.sizeBytes || after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
			visible.ino !== after.ino || visible.dev !== after.dev || visible.ctimeNs !== after.ctimeNs || hash.digest("hex") !== expected.sha256) {
			throw new CollaborationError("STEP_MISMATCH");
		}
		if (output !== undefined) fsyncSync(output);
	} finally {
		if (output !== undefined) closeSync(output);
		closeSync(input);
	}
}
