import { createRequire } from "node:module";
import type { CellObject, WorkBook, WorkSheet } from "xlsx";
import { DocumentText, type ParsedDocument } from "./content.ts";

// The CommonJS entry loads the code pages needed by pre-Unicode Excel files.
const XLSX = createRequire(import.meta.url)("xlsx") as typeof import("xlsx");
const CFB_SIGNATURE = Buffer.from("d0cf11e0a1b11ae1", "hex");
const BIFF_BOF = new Set([0x0009, 0x0209, 0x0409, 0x0809]);
const ENCRYPTED_WORKBOOK = "Encrypted Excel workbooks are not supported. Save an unencrypted copy and attach it again.";

function legacyWorkbook(data: Buffer): Buffer {
	let stream = data;
	if (data.subarray(0, CFB_SIGNATURE.length).equals(CFB_SIGNATURE)) {
		let container: unknown;
		try { container = XLSX.CFB.read(data, { type: "buffer" }); }
		catch (error) { throw new Error(`The .xls compound file is invalid: ${errorMessage(error)}`, { cause: error }); }
		for (const name of ["/EncryptedPackage", "/EncryptionInfo", "/encryption"]) {
			if (XLSX.CFB.find(container, name)) throw new Error(ENCRYPTED_WORKBOOK);
		}
		const entry: { type: number; content?: Uint8Array } | null = XLSX.CFB.find(container, "/Workbook") ?? XLSX.CFB.find(container, "/Book");
		if (entry?.type !== 2 || !(entry.content instanceof Uint8Array)) throw new Error("The .xls compound file has no Excel workbook stream.");
		stream = Buffer.from(entry.content.buffer, entry.content.byteOffset, entry.content.byteLength);
	}
	if (stream.length < 8 || !BIFF_BOF.has(stream.readUInt16LE(0)) || stream.readUInt16LE(2) < 4) {
		throw new Error("The attachment is not a binary Excel .xls workbook. Save it as .xls or .xlsx and attach it again.");
	}
	// FilePass is in the first BIFF substream, before encrypted cell data.
	for (let offset = 0; offset + 4 <= stream.length;) {
		const type = stream.readUInt16LE(offset), length = stream.readUInt16LE(offset + 2);
		if (type === 0x002f) throw new Error(ENCRYPTED_WORKBOOK);
		offset += 4 + length;
		if (offset > stream.length) break;
		if (type === 0x000a && length === 0) return stream;
	}
	throw new Error("The .xls workbook has an incomplete BIFF record stream.");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : "Invalid workbook data";
}

function cellValue(cell: CellObject): unknown {
	if (cell.t === "e") return { error: cell.w ?? `Excel error ${cell.v}` };
	return cell.v;
}

function populatedCells(sheet: WorkSheet) {
	const cells: { address: string; row: number; column: number; cell: CellObject }[] = [];
	for (const address of Object.keys(sheet)) {
		if (!/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(address)) continue;
		const cell: CellObject = sheet[address];
		if (cell.f === undefined && cell.v == null) continue;
		const { r, c } = XLSX.utils.decode_cell(address);
		cells.push({ address, row: r + 1, column: c, cell });
	}
	return cells.sort((a, b) => a.row - b.row || a.column - b.column);
}

export function parseBinarySpreadsheet(data: Buffer, extension: ".xls" | ".xlsb"): ParsedDocument {
	const input = extension === ".xls" ? legacyWorkbook(data) : data;
	let workbook: WorkBook;
	try {
		workbook = XLSX.read(input, {
			type: "buffer", dense: false, cellFormula: true, cellNF: true, cellText: true,
			cellDates: false, cellHTML: false, bookVBA: false, bookDeps: false, WTF: true,
		});
	} catch (error) {
		throw new Error(`Could not read the ${extension} workbook: ${errorMessage(error)}`, { cause: error });
	}
	if (!workbook.SheetNames.length) throw new Error("The workbook contains no readable worksheets.");
	const output = new DocumentText(), warnings: string[] = [];
	let formulas = 0, missingCaches = 0, populated = 0;
	for (const [index, name] of workbook.SheetNames.entries()) {
		if (!Object.hasOwn(workbook.Sheets, name)) throw new Error(`The workbook is missing worksheet ${JSON.stringify(name)}.`);
		const sheet = workbook.Sheets[name];
		const hidden = workbook.Workbook?.Sheets?.[index]?.Hidden;
		const visibility = hidden === 2 ? "veryHidden" : hidden === 1 ? "hidden" : "visible";
		output.add(`\n[Sheet ${JSON.stringify(name)}; visibility: ${visibility}]\n`);
		const merges = sheet["!merges"] ?? [];
		if (merges.length) {
			output.add("Merged ranges: ");
			for (const [i, merge] of merges.entries()) output.add(`${i ? ", " : ""}${XLSX.utils.encode_range(merge)}`);
			output.add("\n");
		}
		let lastRow = 0;
		for (const { address, row, cell } of populatedCells(sheet)) {
			const details: Record<string, unknown> = {};
			if (cell.f !== undefined) {
				formulas++;
				details.formula = cell.f;
				if (cell.v == null) {
					details.cachedResult = "MISSING — not calculated";
					missingCaches++;
				} else details.cachedResult = cellValue(cell);
			} else details.value = cellValue(cell);
			if (cell.F) details.arrayFormulaRange = cell.F;
			if (cell.z && cell.z !== "General") {
				details.numberFormat = cell.z;
				if (typeof cell.v === "number" && cell.t !== "e" && cell.w !== undefined) details.formattedValue = cell.w;
			}
			if (typeof cell.v === "number" && !Number.isFinite(cell.v)) {
				throw new Error(`The workbook contains an invalid numeric value at ${JSON.stringify(name)}!${address}.`);
			}
			const prefix = row === lastRow ? " | " : `${lastRow ? "\n" : ""}Row ${row}: `;
			output.add(`${prefix}${address}: ${JSON.stringify(details)}`);
			lastRow = row;
			populated++;
		}
		output.add(lastRow ? "\n" : "[No populated cells]\n");
	}
	if (!populated) warnings.push("The workbook contains no populated cells.");
	if (formulas) warnings.push(`${formulas} formula cell(s), ${formulas - missingCaches} with saved results. Formulas were not recalculated and cached values may be stale.`);
	if (missingCaches) warnings.push(`${missingCaches} formula cell(s) have no saved result. They are marked MISSING, never treated as zero; recalculate and save in Excel before using them as parameters.`);
	return { text: output.toString(), warnings };
}
