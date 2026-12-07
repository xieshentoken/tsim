import mammoth from "mammoth";
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { DocumentText, type ParsedDocument } from "./content.ts";

type Node = DefaultTreeAdapterMap["node"];
const children = (node: Node): Node[] => "childNodes" in node ? node.childNodes : [];
const tag = (node: Node): string => "tagName" in node ? node.tagName : "";

function textOf(node: Node): string {
	if ("value" in node && node.nodeName === "#text") return node.value;
	const name = tag(node);
	if (["img", "script", "style"].includes(name)) return "";
	if (name === "br") return "\n";
	const value = children(node).map(textOf).join("");
	if (name === "sup") return `^(${value})`;
	if (name === "sub") return `_(${value})`;
	if (["p", "li", "tr"].includes(name)) return value + "\n";
	if (["td", "th"].includes(name)) return value + "\t";
	return value;
}

export async function parseWord(data: Buffer): Promise<ParsedDocument> {
	let images = 0;
	const converted = await mammoth.convertToHtml({ buffer: data }, {
		externalFileAccess: false, includeEmbeddedStyleMap: false,
		convertImage: mammoth.images.imgElement(async () => { images++; return { src: "" }; }),
	});
	const output = new DocumentText();
	let paragraphs = 0, tables = 0;
	function emitTable(table: Node): void {
		const tableNumber = ++tables;
		output.add(`\n[Table ${tableNumber}]\n`);
		let rowNumber = 0;
		function rows(node: Node): void {
			if (tag(node) === "tr") {
				const cells = children(node).filter(child => ["td", "th"].includes(tag(child)));
				output.add(`Table ${tableNumber}, row ${++rowNumber}: ${cells.map((cell, index) => {
					const spans = "attrs" in cell ? cell.attrs.filter(attr => attr.name === "colspan" || attr.name === "rowspan").map(attr => `${attr.name}=${attr.value}`).join(" ") : "";
					return `C${index + 1}${spans ? ` (${spans})` : ""}=${JSON.stringify(textOf(cell).trim())}`;
				}).join(" | ")}\n`);
				return;
			}
			for (const child of children(node)) if (tag(child) !== "table") rows(child);
		}
		rows(table);
	}
	function emit(node: Node): void {
		const name = tag(node);
		if (name === "table") { emitTable(node); return; }
		if (name === "p" || name === "li" || /^h[1-6]$/.test(name)) {
			const text = textOf(node).trim();
			if (text) output.add(`Paragraph ${++paragraphs}${/^h/.test(name) ? ` (${name})` : ""}: ${text}\n\n`);
			return;
		}
		for (const child of children(node)) emit(child);
	}
	emit(parseFragment(converted.value));
	const text = output.toString();
	if (!text.trim()) throw new Error("The Word document contains no readable text. Images and scanned pages are not OCRed.");
	const messages = converted.messages.map(message => message.message).filter(Boolean);
	const uniqueMessages = [...new Set(messages)];
	const warnings = uniqueMessages.slice(0, 46).map(message => message.slice(0, 1_000));
	if (uniqueMessages.length > 46) warnings.push("Additional Word conversion warnings were omitted; some document features may not be represented.");
	if (images) warnings.push(`${images} image(s) were skipped. Images, scanned pages and embedded objects are not read as text.`);
	warnings.push("Word body text and tables are extracted; headers, footers, drawings and embedded objects may be omitted.");
	return { text, warnings };
}
