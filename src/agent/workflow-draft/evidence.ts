export type EvidenceLocator =
	| { kind: "page"; page: number }
	| { kind: "cell"; sheet: string; cell: string }
	| { kind: "line"; line: number }
	| { kind: "excerpt" };

export const normalizedQuote = (value: string) => value.replace(/\s+/gu, " ").trim();

export function includesValue(quote: string, value: string | number): boolean {
	if (typeof value === "string") return normalizedQuote(quote).includes(normalizedQuote(value));
	const matches = quote.matchAll(/(?<![\d.,])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?![\d.]|,\d)/g);
	for (const match of matches) if (Number(match[0]) === value) return true;
	return false;
}

/**
 * Spreadsheet extractors emit one JSON object per populated cell. Skip cell addresses and
 * formula text when checking the value. A missing saved result supplies no numeric evidence.
 */
function spreadsheetCell(text: string, sheet: string, cell: string) {
	const header = `[Sheet ${JSON.stringify(sheet)}; visibility:`;
	const lines = text.split("\n");
	const start = lines.findIndex(line => line.startsWith(header));
	const rowNumber = Number(cell.match(/\d+$/)?.[0]);
	if (start === -1) return undefined;
	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("[Sheet ")) break;
		if (!line.startsWith(`Row ${rowNumber}: `)) continue;
		const cells = line.matchAll(/(?:^Row \d+: | \| )([A-Z]{1,3}[1-9]\d{0,6}): (\{(?:[^"{}]|"(?:[^"\\]|\\.)*"|\{(?:[^"{}]|"(?:[^"\\]|\\.)*")*\})*\})/g);
		for (const match of cells) {
			if (match[1] !== cell || !match[2]) continue;
			const raw = match[2];
			const parsed: { value?: unknown; cachedResult?: unknown } = JSON.parse(raw);
			const value = parsed.cachedResult ?? parsed.value;
			if (typeof value === "number" || typeof value === "string" && value !== "MISSING — not calculated") {
				return { text: `${cell}: ${raw}`, value };
			}
		}
		break;
	}
	return undefined;
}

export function verifyExcerpt(text: string, extension: string, locator: EvidenceLocator, quote: string, value: string | number): string {
	const fileType = extension.replace(/^\./, "");
	const workbook = ["xlsx", "xlsm", "xltx", "xltm", "xls", "xlsb"].includes(fileType);
	if (workbook && locator.kind !== "cell") throw new Error("Workbook evidence requires an exact sheet and cell.");
	if (fileType === "pdf" && locator.kind !== "page") throw new Error("PDF evidence requires an exact page.");
	let visible: string | undefined;
	let label: string;
	switch (locator.kind) {
		case "page": {
			if (fileType !== "pdf") throw new Error("Page references are supported for PDF documents.");
			const pages = [...text.matchAll(/^\[Page (\d+)\][\t ]*\r?\n/gm)];
			const index = pages.findIndex(match => Number(match[1]) === locator.page);
			if (index !== -1) {
				const page = pages[index]!;
				visible = text.slice(page.index + page[0].length, pages[index + 1]?.index);
			}
			label = `Page ${locator.page}`;
			break;
		}
		case "cell": {
			if (!workbook) throw new Error("Cell references are supported for Excel workbooks.");
			const cell = locator.cell.toUpperCase();
			const entry = spreadsheetCell(text, locator.sheet, cell);
			if (!entry || !includesValue(String(entry.value), value)) throw new Error("The stated value is absent from the cited cell or the cell has no saved value.");
			visible = entry.text;
			label = `${locator.sheet}!${cell}`;
			break;
		}
		case "line":
			visible = text.split(/\r\n|\n|\r/)[locator.line - 1];
			label = `Line ${locator.line}`;
			break;
		case "excerpt":
			visible = text;
			label = "Text excerpt";
			break;
	}
	const excerpt = normalizedQuote(quote);
	if (!excerpt || !visible || !normalizedQuote(visible).includes(excerpt)) {
		throw new Error("The quoted text is absent from the cited source location.");
	}
	if (!includesValue(excerpt, value)) throw new Error("The quoted text must contain the stated value.");
	return label;
}
