import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { maxBrowserStepBytes, maxBrowserStepMiB, type CadRevision } from "../../collaboration/cad.ts";

type Identity = { sizeBytes: number; sha256: string };
const lengthUnit = /\bLENGTH_UNIT\s*\(\s*\)\s*NAMED_UNIT\s*\(\s*\*\s*\)\s*SI_UNIT\s*\(\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\./g;
const forbidden = /\b(?:ANCHOR|REFERENCE|SIGNATURE)\s*;|\b(?:EXTERNAL\w*|DOCUMENT_FILE|REFERENCE_FROM|CONVERSION_BASED_UNIT)\s*\(|[<>]|\/\*|\*\//;

/** STEP syntax is ASCII. Treat quoted labels and comments as opaque bytes and retain the exact input. */
export async function inspectBrowserStepFile(path: string, expected: Identity, destination?: string, linkCount = 1n) {
	if (expected.sizeBytes < 1 || expected.sizeBytes > maxBrowserStepBytes || await realpath(dirname(path)) !== dirname(path)) {
		throw new Error(`Choose a regular STEP model up to ${maxBrowserStepMiB} MiB.`);
	}
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	const hash = createHash("sha256");
	let bytes = 0;
	let tail = "";
	let inQuote = false;
	let inComment = false;
	let commentEnd = false;
	let slash = false;
	let stage = 0;
	let schema = false;
	let manifold = 0;
	const prefixes = new Set<string>();
	const markers = ["ISO-10303-21;", "HEADER;", "ENDSEC;", "DATA;", "ENDSEC;", "END-ISO-10303-21;"];
	function statement(raw: string) {
		const code = raw.trim().toUpperCase();
		if (forbidden.test(code)) throw new Error("The STEP contains unsupported external references or conversion-based units.");
		const key = code.replaceAll(/\s/g, "");
		if (key === markers[stage]) { stage++; return; }
		if (stage !== 2 && stage !== 4) throw new Error("Choose a self-contained STEP Part 21 solid model.");
		if (stage === 2 && /^FILE_SCHEMA\s*\(/.test(code)) schema = true;
		if (stage !== 4) return;
		manifold += [...code.matchAll(/\b(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\s*\(/g)].length;
		const declarations = [...code.matchAll(lengthUnit)];
		if (declarations.length !== [...code.matchAll(/\bLENGTH_UNIT\s*\(/g)].length) throw new Error("The STEP must declare one unambiguous SI length unit.");
		for (const entry of declarations) prefixes.add(entry[1]);
	}
	let output: Awaited<ReturnType<typeof open>> | undefined;
	try {
		const before = await file.stat({ bigint: true });
		if (!before.isFile() || before.nlink !== linkCount || before.size !== BigInt(expected.sizeBytes)) throw new Error("The STEP file or size does not match its receipt.");
		if (destination) output = await open(destination, "wx", 0o600);
		for await (const chunk of file.createReadStream({ autoClose: true }) as AsyncIterable<Buffer>) {
			bytes += chunk.length;
			if (bytes > expected.sizeBytes) throw new Error("The STEP changed while reading.");
			hash.update(chunk);
			const text = chunk.toString("latin1");
			if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error("The STEP contains an unsupported control character.");
			let code = "";
			for (const char of text) {
				if (inComment) {
					if (commentEnd && char === "/") { inComment = false; commentEnd = false; code += " "; }
					else commentEnd = char === "*";
					continue;
				}
				if (inQuote) { if (char === "'") inQuote = false; continue; }
				if (slash) {
					slash = false;
					if (char === "*") { inComment = true; continue; }
					code += "/";
				}
				if (char.charCodeAt(0) > 0x7e) throw new Error("STEP syntax outside quoted labels and comments must be ASCII.");
				if (char === "'") { inQuote = true; code += "''"; }
				else if (char === "/") slash = true;
				else code += char;
			}
			const statements = (tail + code).split(";");
			tail = statements.pop()!;
			if (tail.length > 1024 * 1024) throw new Error("A STEP statement exceeds the inspection limit.");
			for (const part of statements) {
				if (part.length > 1024 * 1024) throw new Error("A STEP statement exceeds the inspection limit.");
				statement(`${part};`);
			}
			if (output) for (let offset = 0; offset < chunk.length;) offset += (await output.write(chunk, offset, chunk.length - offset)).bytesWritten;
		}
		const after = await lstat(path, { bigint: true });
		if (bytes !== expected.sizeBytes || before.size !== after.size || before.ino !== after.ino || before.dev !== after.dev || before.nlink !== after.nlink ||
			before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || hash.digest("hex") !== expected.sha256) throw new Error("The STEP SHA-256 or size differs from its receipt.");
		if (tail.trim() || inQuote || inComment || slash || stage !== markers.length || !schema || !manifold || prefixes.size !== 1) {
			throw new Error("Choose a self-contained STEP Part 21 solid model with one SI length unit.");
		}
		const prefix = prefixes.values().next().value;
		const units: CadRevision["units"] | undefined = prefix === "$" ? "m" : prefix === ".MILLI." ? "mm" : prefix === ".MICRO." ? "um" : undefined;
		if (!units) throw new Error("The STEP length unit must be metres, millimetres or micrometres.");
		if (output) await output.sync();
		return { ...expected, units, manifold };
	} finally { await output?.close(); await file.close(); }
}
