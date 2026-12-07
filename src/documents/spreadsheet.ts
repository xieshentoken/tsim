import ExcelJS from "exceljs";
import { DocumentText, type ParsedDocument } from "./content.ts";
import { prepareSpreadsheet } from "./spreadsheet-compatibility.ts";

function displayedValue(value: unknown): unknown {
	if (value instanceof Date) return { date: value.toISOString() };
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if (Array.isArray(record.richText)) return record.richText.map((run: unknown) => {
		if (!run || typeof run !== "object") return "";
		const part = run as { text?: unknown; font?: { vertAlign?: unknown } };
		const text = typeof part.text === "string" ? part.text : "";
		if (part.font?.vertAlign === "superscript") return `^(${text})`;
		if (part.font?.vertAlign === "subscript") return `_(${text})`;
		return text;
	}).join("");
	if (typeof record.text === "string") return record.text;
	if (typeof record.error === "string") return { error: record.error };
	return value;
}

export async function parseSpreadsheet(data: Buffer): Promise<ParsedDocument> {
	const prepared = await prepareSpreadsheet(data);
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(prepared.data as unknown as Parameters<typeof workbook.xlsx.load>[0], {
		ignoreNodes: ["dataValidations", "conditionalFormatting", "drawing", "picture", "extLst"],
	});
	const loadedNames = new Set(workbook.worksheets.map(sheet => sheet.name));
	const missing = prepared.worksheetNames.filter(name => !loadedNames.has(name));
	if (missing.length) {
		throw new Error(`The workbook parser could not load worksheet ${JSON.stringify(missing[0])}. Save the workbook as a new .xlsx file and attach it again.`);
	}
	const output = new DocumentText(), warnings: string[] = [];
	let formulas = 0, missingCaches = 0, populated = 0;
	for (const sheet of workbook.worksheets) {
		output.add(`\n[Sheet ${JSON.stringify(sheet.name)}; visibility: ${sheet.state}]\n`);
		const merges = sheet.model.merges;
		if (merges?.length) output.add(`Merged ranges: ${merges.join(", ")}\n`);
		let sheetCells = 0;
		sheet.eachRow({ includeEmpty: false }, row => {
			const cells: string[] = [];
			row.eachCell({ includeEmpty: false }, cell => {
				if (cell.isMerged && cell.master.address !== cell.address) {
					cells.push(`${cell.address}: [merged with ${cell.master.address}]`);
					return;
				}
				const value = cell.value;
				if (value === null || value === undefined) return;
				populated++; sheetCells++;
				const details: Record<string, unknown> = {};
				if (cell.type === ExcelJS.ValueType.Formula) {
					formulas++;
					details.formula = cell.formula;
					if (cell.result === undefined || cell.result === null) { details.cachedResult = "MISSING — not calculated"; missingCaches++; }
					else details.cachedResult = displayedValue(cell.result);
				} else details.value = displayedValue(value);
				if (cell.numFmt && cell.numFmt !== "General") details.numberFormat = cell.numFmt;
				cells.push(`${cell.address}: ${JSON.stringify(details)}`);
			});
			if (cells.length) output.add(`Row ${row.number}: ${cells.join(" | ")}\n`);
		});
		if (!sheetCells) output.add("[No populated cells]\n");
	}
	if (!workbook.worksheets.length) throw new Error("The workbook contains no readable worksheets.");
	if (!populated) warnings.push("The workbook contains no populated cells.");
	if (formulas) warnings.push(`The workbook contains ${formulas} formula cell(s) and ${formulas - missingCaches} saved formula result(s). Saved results may be stale.`);
	if (missingCaches) warnings.push(`${missingCaches} formula cell(s) have no saved result and are marked MISSING. Recalculate and save the workbook in Excel before using those results as parameters.`);
	return { text: output.toString(), warnings };
}
