import { MAX_DOCUMENT_CHARACTERS, type ParsedDocument } from "./content.ts";

export function plainText(data: Buffer, maxCharacters = MAX_DOCUMENT_CHARACTERS, allowEmpty = false): ParsedDocument {
	let encoding = "utf-8", start = 0;
	if (data[0] === 0xff && data[1] === 0xfe) { encoding = "utf-16le"; start = 2; }
	else if (data[0] === 0xfe && data[1] === 0xff) { encoding = "utf-16be"; start = 2; }
	else if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) start = 3;
	let text: string;
	try { text = new TextDecoder(encoding, { fatal: true }).decode(data.subarray(start)); }
	catch { throw new Error("The text attachment is not valid UTF-8 or BOM-marked UTF-16. Save it as UTF-8 and attach it again."); }
	if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) throw new Error("The attachment contains binary control bytes and cannot be read as text.");
	if (!allowEmpty && !text.trim()) throw new Error("The attachment contains no readable text.");
	if (text.length > maxCharacters) throw new Error(`The extracted document exceeds ${maxCharacters.toLocaleString("en-US")} characters. Split it into smaller files.`);
	return { text, warnings: [] };
}
