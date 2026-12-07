import assert from "node:assert/strict";
import { closeSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DOCUMENT_BYTES, parseDocument } from "../src/documents/parse.ts";
import { passwordProtectedPdfFixture, pdfFixture } from "./lib/pdf-fixture.ts";

const scratch = mkdtempSync(join(tmpdir(), "thermal-pdf-attachments-"));
function fixture(name: string, bytes: string | Buffer): string {
	const path = join(scratch, name);
	writeFileSync(path, bytes);
	return path;
}

try {
	const heading = "Cold plate thermal data";
	const temperature = "Design temperature: 65 °C";
	const conductivity = "测试热导率";
	const measured = "178 W/(m·K)";
	const source = pdfFixture([[heading, temperature], [conductivity, measured]]);
	const path = fixture("thermal-data.PDF", source);
	const document = await parseDocument(path, ".PDF");
	assert.deepEqual(document.text.match(/^\[Page \d+\]$/gm), ["[Page 1]", "[Page 2]"]);
	const [first, second] = document.text.trimStart().split(/(?=^\[Page \d+\]$)/m);
	assert.deepEqual(first?.trim().split(/\r?\n+/), ["[Page 1]", heading, temperature]);
	assert.deepEqual(second?.trim().split(/\r?\n+/), ["[Page 2]", conductivity, measured]);
	assert.deepEqual(document.warnings, []);
	assert.deepEqual(readFileSync(path), source);
	console.log("ok PDF text preserves page order, Unicode, physical units, and original bytes");

	const mixed = await parseDocument(fixture("mixed.pdf", pdfFixture([[heading], "scan", [conductivity]])), ".pdf");
	assert.deepEqual(mixed.text.match(/^\[Page \d+\]$/gm), ["[Page 1]", "[Page 2]", "[Page 3]"]);
	assert.match(mixed.text, /\[Page 2\]\s*\[No extractable text on this page\]/);
	assert.match(mixed.text, /\[Page 3\]\s*测试热导率/);
	assert.ok(mixed.warnings.some(warning => /\bpage(?:s|\(s\))?\s*:?\s*2\b/i.test(warning)));
	console.log("ok mixed text and raster PDF preserves original page numbers and flags scan-only page");

	for (const [name, pages] of [["scanned.pdf", ["scan"]], ["blank.pdf", [[]]]] as const) {
		await assert.rejects(parseDocument(fixture(name, pdfFixture(pages)), ".pdf"), /(?=.*no extractable text)(?=.*OCR)/is);
	}
	await assert.rejects(parseDocument(fixture("protected.pdf", passwordProtectedPdfFixture()), ".pdf"), /(?=.*PDF)(?=.*(?:password.protected|encrypted))/is);
	for (const [name, content] of [["wrong.pdf", "not a PDF"], ["corrupt.pdf", "%PDF-1.4\nnot a document\n%%EOF"]] as const) {
		await assert.rejects(parseDocument(fixture(name, content), ".pdf"), /PDF/i);
	}
	const tooLarge = join(scratch, "large.pdf"), fd = openSync(tooLarge, "w");
	try { ftruncateSync(fd, MAX_DOCUMENT_BYTES + 1); }
	finally { closeSync(fd); }
	await assert.rejects(parseDocument(tooLarge, ".pdf"), /10 MiB/);
	console.log("ok blank, scanned, password-protected, invalid, and oversized PDFs have clear errors");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
