import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { maxCadCandidateBytes, type CadRevision } from "../../collaboration/cad.ts";
import { projectStepFile } from "./project-diagnostics.ts";

const stepSuffix = /\.(?:stp|step)$/i;
type Units = CadRevision["units"];

/** Small self-contained ASCII STEP Part 21 only. Do not give linked files or references to OCC. */
export function unitsInStep(bytes: Buffer): Units {
	const text = bytes.toString("latin1");
	if (/[^\x09\x0a\x0d\x20-\x7e]/.test(text)) throw new Error("Choose a self-contained ASCII STEP Part 21 file.");
	// Exclude comments and quoted literals from the structural checks, including escaped quotes.
	const code = text.replace(/\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, token => token[0] === "'" ? "''" : " ").toUpperCase();
	if (!/^\s*ISO-10303-21\s*;\s*HEADER\s*;[\s\S]*?\bENDSEC\s*;\s*DATA\s*;[\s\S]*?\bENDSEC\s*;\s*END-ISO-10303-21\s*;\s*$/.test(code) ||
		!/\bFILE_SCHEMA\s*\(/.test(code) || !/\bMANIFOLD_SOLID_BREP\s*\(/.test(code) ||
		/\b(?:ANCHOR|REFERENCE|SIGNATURE)\s*;|\b(?:EXTERNAL\w*|DOCUMENT_FILE|REFERENCE_FROM|CONVERSION_BASED_UNIT)\s*\(|<[^>]*>|\/\*|\*\//.test(code)) {
		throw new Error("Choose a self-contained STEP Part 21 solid model without external references or conversion-based units.");
	}
	const declarations = [...code.matchAll(/\bLENGTH_UNIT\s*\(\s*\)\s*NAMED_UNIT\s*\(\s*\*\s*\)\s*SI_UNIT\s*\(\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\./g)];
	const prefixes = new Set(declarations.map(match => match[1]));
	if (prefixes.size !== 1 || declarations.length !== [...code.matchAll(/\bLENGTH_UNIT\s*\(/g)].length) {
		throw new Error("The STEP must declare one unambiguous SI length unit.");
	}
	switch (prefixes.values().next().value) {
		case "$": return "m";
		case ".MILLI.": return "mm";
		case ".MICRO.": return "um";
		default: throw new Error("The STEP length unit must be metres, millimetres or micrometres.");
	}
}

function readRegular(file: string, maxBytes: number, expectedSize?: number): Buffer {
	const absolute = resolve(dirname(file));
	if (realpathSync(absolute) !== absolute) throw new Error("Linked STEP directories are not accepted.");
	const path = join(absolute, basename(file));
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maxBytes)) {
			throw new Error("The selected STEP must be a regular, non-linked file within the size limit.");
		}
		if (expectedSize !== undefined && before.size !== BigInt(expectedSize)) {
			throw new Error("The selected STEP size does not match the ChatGPT candidate manifest.");
		}
		const bytes = Buffer.alloc(Number(before.size));
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (count === 0) break;
			offset += count;
		}
		const after = fstatSync(fd, { bigint: true });
		const visible = lstatSync(path, { bigint: true });
		if (offset !== bytes.length || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
			after.dev !== visible.dev || after.ino !== visible.ino || after.ctimeNs !== visible.ctimeNs || visible.nlink !== 1n) {
			throw new Error("The selected STEP changed while reading. Select the completed download.");
		}
		return bytes;
	} finally { closeSync(fd); }
}

export function readCandidateStep(file: string, expected?: { sizeBytes?: number; sha256: string }) {
	if (!stepSuffix.test(basename(file))) throw new Error("Choose a .step or .stp file.");
	const bytes = readRegular(file, maxCadCandidateBytes, expected?.sizeBytes);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (expected && sha256 !== expected.sha256) throw new Error("The selected STEP SHA-256 does not match its expected hash.");
	return { bytes, sizeBytes: bytes.length, sha256, units: unitsInStep(bytes) };
}

export function assertCadArtifact(projectDir: string, expected: Pick<CadRevision, "file" | "sizeBytes" | "sha256" | "units">): void {
	const file = projectStepFile(projectDir, expected.file);
	const artifact = readCandidateStep(file, expected);
	if (artifact.units !== expected.units) throw new Error("The candidate STEP units differ from its saved inspection.");
}

/** Local source export and staging both create a new file with no overwrite. */
export function writeNewStep(file: string, bytes: Buffer): void {
	if (!stepSuffix.test(basename(file))) throw new Error("Save the model with a .step or .stp extension.");
	const directory = resolve(dirname(file));
	if (realpathSync(directory) !== directory) throw new Error("Linked STEP directories are not accepted.");
	const path = join(directory, basename(file));
	const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_EXCL | constants.O_CREAT, 0o600);
	try { writeFileSync(fd, bytes); fsyncSync(fd); }
	finally { closeSync(fd); }
}
