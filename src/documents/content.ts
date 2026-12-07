export interface ParsedDocument {
	text: string;
	warnings: string[];
}

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_CHARACTERS = 1_000_000;
export const EXCEL_DOCUMENT_EXTENSIONS = ["xlsx", "xlsm", "xlsb", "xls"] as const;
export const EXCEL_EXTENSIONS = new Set(EXCEL_DOCUMENT_EXTENSIONS.map(extension => "." + extension));
export const TEXT_EXTENSIONS = new Set([".csv", ".tsv", ".md", ".markdown", ".txt", ".json", ".yaml", ".yml"]);

/** Reject over-limit content rather than returning an apparently complete excerpt. */
export class DocumentText {
	private readonly parts: string[] = [];
	private characters = 0;
	add(text: string): void {
		if (this.characters + text.length > MAX_DOCUMENT_CHARACTERS) {
			throw new Error(`The extracted document exceeds ${MAX_DOCUMENT_CHARACTERS.toLocaleString("en-US")} characters. Split it into smaller files.`);
		}
		this.characters += text.length;
		this.parts.push(text);
	}

	toString(): string { return this.parts.join(""); }
}
