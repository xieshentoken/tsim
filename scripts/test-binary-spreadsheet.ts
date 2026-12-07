/** Exercise the attachment worker with generated XLS and XLSB files. */
import assert from "node:assert/strict";
import { closeSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { MAX_DOCUMENT_BYTES, parseDocument } from "../src/documents/parse.ts";

const XLSX = createRequire(import.meta.url)("xlsx") as typeof import("xlsx");
const scratch = mkdtempSync(join(tmpdir(), "thermal-binary-spreadsheets-"));
const file = (name: string, bytes: Uint8Array | string) => {
	const path = join(scratch, name);
	writeFileSync(path, bytes);
	return path;
};

const tokens = Buffer.from([0x1e, 1, 0, 0x1e, 1, 0, 0x04]); // PtgInt(1), PtgInt(1), PtgSub
const emptyStringTokens = Buffer.from([0x17, 0, 0]); // PtgStr("")
const workbook = XLSX.utils.book_new();
const unit = '0.00 "W/(m·K)"';
const parts = XLSX.utils.aoa_to_sheet([
	["各部件热参数"], ["Part", "k", "Calibration date"], ["P009", 178.25, 43889],
	[0], ["Interlock", false, { t: "e", v: 0x07 }], ["Source sheet"], [""],
]);
parts["!merges"] = [XLSX.utils.decode_range("A1:C1")];
parts.B3.z = unit;
parts.C3.z = "yyyy-mm-dd";
parts.A4.bf = Buffer.concat([Buffer.from([tokens.length, 0]), tokens]); // BIFF8 CellParsedFormula
parts.A6.l = { Target: "https://example.invalid/do-not-fetch" };
parts.A7.bf = Buffer.concat([Buffer.from([emptyStringTokens.length, 0]), emptyStringTokens]);
parts.A7.v = undefined; // BIFF8 formula writer emits the native blank-string result marker.
XLSX.utils.book_append_sheet(workbook, parts, "部件参数");
XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Cp (J/kg·K)", 4180]]), "冷却液");
XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["工况说明"]]), "参考");
XLSX.utils.book_set_sheet_visibility(workbook, "冷却液", 1);
XLSX.utils.book_set_sheet_visibility(workbook, "参考", 2);
workbook.Workbook!.WBProps = { date1904: true };

function xlsbWithFormula(source: Buffer): Buffer {
	const archive = unzipSync(source), path = "xl/worksheets/sheet1.bin";
	const sheet = Buffer.from(archive[path]!);
	const chunks: Buffer[] = [];
	let row = -1, formulas = 0, dimensions = 0;
	for (let offset = 0; offset < sheet.length;) {
		const start = offset;
		let type = sheet[offset++]!;
		if (type & 0x80) type = (type & 0x7f) | (sheet[offset++]! << 7);
		let length = 0;
		for (let shift = 0; shift <= 21; shift += 7) {
			const byte = sheet[offset++]!;
			length |= (byte & 0x7f) << shift;
			if (!(byte & 0x80)) break;
		}
		const payload = sheet.subarray(offset, offset + length);
		offset += length;
		if (type === 0) row = payload.readUInt32LE(0); // BrtRowHdr
		if (type === 0x94) { // BrtWsDim declares the full sheet. Actual cells stay sparse.
			payload.writeUInt32LE(1_048_575, 4);
			payload.writeUInt32LE(16_383, 12);
			dimensions++;
		}
		if (row === 3 && type === 0x02 && payload.readUInt32LE(0) === 0) { // A4 BrtCellRk → BrtFmlaNum
			const formula = Buffer.concat([
				payload.subarray(0, 8), Buffer.alloc(10), // cell header, cached double zero, flags
				Buffer.from([tokens.length, 0, 0, 0]), tokens, Buffer.alloc(4),
			]);
			chunks.push(Buffer.from([0x09, formula.length]), formula);
			formulas++;
		} else if (row === 6 && type === 0x06 && payload.readUInt32LE(0) === 0) { // A7 BrtCellSt → BrtFmlaString
			const formula = Buffer.concat([
				payload.subarray(0, 8), Buffer.alloc(6), // cell header, zero-length saved string, flags
				Buffer.from([emptyStringTokens.length, 0, 0, 0]), emptyStringTokens, Buffer.alloc(4),
			]);
			chunks.push(Buffer.from([0x08, formula.length]), formula);
			formulas++;
		} else chunks.push(sheet.subarray(start, offset));
	}
	assert.equal(dimensions, 1);
	assert.equal(formulas, 2);
	archive[path] = Buffer.concat(chunks);
	return Buffer.from(zipSync(archive));
}

try {
	const xls: Buffer = XLSX.write(workbook, { type: "buffer", bookType: "biff8" });
	parts.A7.v = "";
	const xlsb = xlsbWithFormula(XLSX.write(workbook, { type: "buffer", bookType: "xlsb" }));
	for (const [extension, bytes] of [[".xls", xls], [".xlsb", xlsb]] as const) {
		const path = file(`thermal-parameters${extension}`, bytes);
		const document = await parseDocument(path, extension.toUpperCase());
		for (const line of [
			'[Sheet "部件参数"; visibility: visible]', '[Sheet "冷却液"; visibility: hidden]',
			'[Sheet "参考"; visibility: veryHidden]', "Merged ranges: A1:C1",
			'A3: {"value":"P009"}', `B3: ${JSON.stringify({ value: 178.25, numberFormat: unit, formattedValue: "178.25 W/(m·K)" })}`,
			'C3: {"value":43889,"numberFormat":"yyyy-mm-dd","formattedValue":"2024-02-29"}',
			'A4: {"formula":"1-1","cachedResult":0}', 'B5: {"value":false}', 'C5: {"value":{"error":"#DIV/0!"}}',
			`A7: ${JSON.stringify({ formula: '""', cachedResult: "" })}`,
			'A6: {"value":"Source sheet"}', 'A1: {"value":"Cp (J/kg·K)"} | B1: {"value":4180}',
		]) assert.ok(document.text.includes(line), `${extension} missing: ${line}\n${document.text}`);
		assert.ok(document.warnings.some(warning => warning.includes("cached values may be stale")));
		assert.ok(!document.warnings.some(warning => warning.includes("no saved result")));
		assert.ok(!document.text.includes("example.invalid"));
		assert.ok(readFileSync(path).equals(bytes));
	}
	console.log("ok XLS/BIFF8 and XLSB preserve worksheet visibility, merged ranges, Unicode, units, 1904 date display, zero and empty formula caches, false, errors and source bytes; XLSB reads populated cells despite a full-sheet dimension");

	const raw = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(raw, XLSX.utils.aoa_to_sheet([["Thermal conductivity", 178.25]]), "Raw");
	const biff2: Buffer = XLSX.write(raw, { type: "buffer", bookType: "biff2" });
	assert.match((await parseDocument(file("old.xls", biff2), ".xls")).text, /A1: \{"value":"Thermal conductivity"\} \| B1: \{"value":178.25\}/);
	const truncated = biff2.subarray(0, biff2.length - 2);
	await assert.rejects(parseDocument(file("incomplete.xls", truncated), ".xls"), /incomplete BIFF/);
	const filePass = Buffer.from([0x2f, 0, 4, 0, 0, 0, 0, 0]);
	await assert.rejects(parseDocument(file("encrypted-biff.xls", Buffer.concat([biff2.subarray(0, 8), filePass, biff2.subarray(8)])), ".xls"), /Encrypted Excel/);
	const encrypted = XLSX.CFB.utils.cfb_new();
	XLSX.CFB.utils.cfb_add(encrypted, "EncryptedPackage", Buffer.alloc(32));
	const encryptedBytes: Buffer = XLSX.CFB.write(encrypted, { type: "buffer" });
	await assert.rejects(parseDocument(file("encrypted.xls", encryptedBytes), ".xls"), /Encrypted Excel/);
	await assert.rejects(parseDocument(file("encrypted.xlsb", encryptedBytes), ".xlsb"), /Encrypted or mismatched/);
	const unrelated = XLSX.CFB.utils.cfb_new();
	XLSX.CFB.utils.cfb_add(unrelated, "WordDocument", Buffer.alloc(64));
	await assert.rejects(parseDocument(file("not-excel.xls", XLSX.CFB.write(unrelated, { type: "buffer" })), ".xls"), /no Excel workbook stream/);
	await assert.rejects(parseDocument(file("renamed.xls", "<table><tr><td>42</td></tr></table>"), ".xls"), /not a binary Excel .xls workbook/);
	await assert.rejects(parseDocument(file("wrong.xls", xlsb), ".xls"), /not a binary Excel .xls workbook/);
	await assert.rejects(parseDocument(file("wrong.xlsb", xls), ".xlsb"), /Encrypted or mismatched/);
	const misleadingSize = Buffer.from(xlsb);
	const end = misleadingSize.length - 22;
	let shrunkPart = false;
	for (let offset = misleadingSize.readUInt32LE(end + 16); offset < end;) {
		assert.equal(misleadingSize.readUInt32LE(offset), 0x02014b50);
		const nameLength = misleadingSize.readUInt16LE(offset + 28);
		if (misleadingSize.toString("utf8", offset + 46, offset + 46 + nameLength) === "xl/workbook.bin") {
			assert.equal(misleadingSize.readUInt16LE(offset + 10), 8);
			misleadingSize.writeUInt32LE(1, offset + 24);
			shrunkPart = true;
			break;
		}
		offset += 46 + nameLength + misleadingSize.readUInt16LE(offset + 30) + misleadingSize.readUInt16LE(offset + 32);
	}
	assert.ok(shrunkPart);
	await assert.rejects(parseDocument(file("incorrect-zip-size.xlsb", misleadingSize), ".xlsb"), /incorrect expanded size/);

	const huge = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(huge, XLSX.utils.aoa_to_sheet(Array.from({ length: 4_000 }, () => ["x".repeat(256)])), "Oversized");
	await assert.rejects(parseDocument(file("oversized-content.xlsb", XLSX.write(huge, { type: "buffer", bookType: "xlsb", bookSST: true })), ".xlsb"), /exceeds.*characters/);
	const tooLarge = join(scratch, "oversized-source.xls"), fd = openSync(tooLarge, "w");
	try { ftruncateSync(fd, MAX_DOCUMENT_BYTES + 1); }
	finally { closeSync(fd); }
	await assert.rejects(parseDocument(tooLarge, ".xls"), /10 MiB/);
	console.log("ok raw BIFF2 reads; renamed, invalid, encrypted, incomplete and over-limit binary workbooks fail explicitly");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
