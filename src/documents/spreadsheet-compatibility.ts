import { posix } from "node:path";
import JSZip from "jszip";
import { SaxesParser } from "saxes";
import { inspectOfficeZip } from "./office-zip.ts";

const SHEET_NAMESPACES = new Set([
	"http://schemas.openxmlformats.org/spreadsheetml/2006/main",
	"http://purl.oclc.org/ooxml/spreadsheetml/main",
]);
const PACKAGE_RELATIONSHIPS = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE_RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const STRICT_OFFICE_RELATIONSHIPS = "http://purl.oclc.org/ooxml/officeDocument/relationships";
const MARKUP_COMPATIBILITY = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const WORKBOOK = "xl/workbook.xml";
const WORKBOOK_RELATIONSHIPS = "xl/_rels/workbook.xml.rels";
const CELL_TYPES = new Set(["n", "s", "str", "inlineStr", "b", "e"]);

interface WorkbookIndex {
	sheets: Array<{ name: string; relationshipId: string }>;
	relationships: Map<string, string>;
}

interface ElementScope {
	name: string;
	defaultNamespace: string;
	relationshipNamespace: string;
	inSheetData: boolean;
	ignorable?: Set<string>;
	processContent?: Set<string>;
}

function escapeAttribute(value: string): string {
	const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", '"': "&quot;", "\t": "&#9;", "\n": "&#10;", "\r": "&#13;" };
	return value.replace(/[&<"\t\n\r]/g, character => escapes[character]);
}

function relativeTarget(value: string, relationshipPart: string, hasPart: (path: string) => boolean): string {
	if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return value;
	const sourceDirectory = posix.dirname(posix.dirname(relationshipPart));
	const part = value.startsWith("/") ? posix.normalize(value.slice(1)) : posix.join(sourceDirectory, value);
	return hasPart(part) ? posix.relative(sourceDirectory, part) : value;
}

function xmlEncoding(bytes: Buffer): "utf-8" | "utf-16le" | "utf-16be" {
	if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0)) return "utf-16le";
	if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c)) return "utf-16be";
	return "utf-8";
}

/** ExcelJS matches literal tag names and expects relationship paths relative to the source part. */
function normalizeXml(bytes: Buffer, part: string, hasPart: (path: string) => boolean, index: WorkbookIndex): string | undefined {
	const encoding = xmlEncoding(bytes);
	const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
	const parser = new SaxesParser({ xmlns: true });
	const scopes: ElementScope[] = [];
	const chunks: string[] = [];
	let cursor = 0;
	let openStart = 0;
	let skippedStart = 0;
	let skippedDepth = 0;

	// Preserve original character data, entities, whitespace and comments outside the edited tags.
	function replace(start: number, end: number, markup: string): void {
		if (start < cursor || end > xml.length || xml[start] !== "<") throw new Error("Invalid XML markup location.");
		chunks.push(xml.slice(cursor, start), markup);
		cursor = end;
	}

	parser.on("doctype", () => { throw new Error("Document type declarations are not allowed in workbook XML."); });
	parser.on("xmldecl", declaration => {
		if (encoding === "utf-8") return;
		const standalone = declaration.standalone ? ` standalone="${declaration.standalone}"` : "";
		replace(0, parser.position, `<?xml version="${declaration.version}" encoding="UTF-8"${standalone}?>`);
	});
	parser.on("opentagstart", () => { openStart = xml.lastIndexOf("<", parser.position - 1); });
	parser.on("opentag", tag => {
		if (skippedDepth) { skippedDepth++; return; }
		const isSheetTag = SHEET_NAMESPACES.has(tag.uri);
		const isPackageRelationship = tag.uri === PACKAGE_RELATIONSHIPS;
		const name = isSheetTag || isPackageRelationship ? tag.local : tag.name;
		const parent = scopes.at(-1);
		const inSheetData = parent?.inSheetData === true || (isSheetTag && name === "sheetData");
		const originalAttributes = Object.values(tag.attributes);
		let ignorable = parent?.ignorable;
		let processContent = parent?.processContent;
		for (const attribute of originalAttributes) {
			if (attribute.uri !== MARKUP_COMPATIBILITY) continue;
			if (attribute.local === "Ignorable") {
				ignorable = new Set(ignorable);
				for (const prefix of attribute.value.trim().split(/\s+/)) {
					const namespace = parser.resolve(prefix);
					if (namespace) ignorable.add(namespace);
				}
			} else if (attribute.local === "ProcessContent") {
				processContent = new Set(processContent);
				for (const qualifiedName of attribute.value.trim().split(/\s+/)) {
					const [prefix, local] = qualifiedName.split(":");
					const namespace = parser.resolve(prefix);
					if (namespace && local) processContent.add(`${namespace}\0${local}`);
				}
			}
		}
		// An ignored extension inside a row can otherwise make ExcelJS stop reading that sheet.
		const rowExtension = inSheetData && isSheetTag && name === "extLst" && (parent?.name === "row" || parent?.name === "c");
		if (rowExtension || (!isSheetTag && !isPackageRelationship && tag.uri !== MARKUP_COMPATIBILITY && ignorable?.has(tag.uri))) {
			if (processContent?.has(`${tag.uri}\0${tag.local}`) || processContent?.has(`${tag.uri}\0*`)) {
				throw new Error("A workbook extension requires processing its enclosed content. Save a standard .xlsx copy and attach it again.");
			}
			skippedStart = openStart;
			skippedDepth = 1;
			return;
		}
		if (inSheetData && (!isSheetTag || (parent?.name === "sheetData" && name !== "row") || (parent?.name === "row" && name !== "c"))) {
			throw new Error(`Unsupported worksheet data element ${tag.name}. Save a standard .xlsx copy and attach it again.`);
		}
		if (inSheetData && name === "c") {
			const cellType = tag.attributes.t?.value;
			if (cellType && !CELL_TYPES.has(cellType)) {
				throw new Error(`Cell ${tag.attributes.r?.value ?? "reference unknown"} uses unsupported value type ${cellType}. Save a standard .xlsx copy and attach it again.`);
			}
		}
		const attributes = new Map<string, string>();
		let changed = name !== tag.name;
		let relationshipId = "";
		let requiredRelationshipNamespace = name.startsWith("r:") ? tag.uri : undefined;
		for (const attribute of originalAttributes) {
			const isOfficeRelationship = attribute.uri === OFFICE_RELATIONSHIPS || attribute.uri === STRICT_OFFICE_RELATIONSHIPS;
			const attributeName = isOfficeRelationship ? `r:${attribute.local}` : attribute.name;
			if (attributes.has(attributeName)) throw new Error("Conflicting workbook XML relationship attributes.");
			if (attributeName.startsWith("r:")) {
				const namespace = isOfficeRelationship ? OFFICE_RELATIONSHIPS : attribute.uri;
				if (requiredRelationshipNamespace !== undefined && requiredRelationshipNamespace !== namespace) {
					throw new Error("Conflicting workbook XML relationship namespaces.");
				}
				requiredRelationshipNamespace = namespace;
			}
			if (isOfficeRelationship && attribute.local === "id") relationshipId = attribute.value;
			attributes.set(attributeName, attribute.value);
			changed ||= attributeName !== attribute.name;
		}
		function setAttribute(key: string, value: string): void {
			if (attributes.get(key) !== value) { attributes.set(key, value); changed = true; }
		}

		let defaultNamespace = attributes.get("xmlns") ?? parent?.defaultNamespace ?? "";
		let relationshipNamespace = attributes.get("xmlns:r") ?? parent?.relationshipNamespace ?? "";
		if (!name.includes(":") && defaultNamespace !== tag.uri) {
			defaultNamespace = tag.uri;
			setAttribute("xmlns", defaultNamespace);
		}
		if (requiredRelationshipNamespace !== undefined && relationshipNamespace !== requiredRelationshipNamespace) {
			relationshipNamespace = requiredRelationshipNamespace;
			setAttribute("xmlns:r", relationshipNamespace);
		}

		if (part === WORKBOOK && isSheetTag && name === "sheet" && parent?.name === "sheets") {
			const sheetName = attributes.get("name");
			if (!sheetName || !relationshipId) throw new Error("A declared workbook sheet is missing its name or relationship ID.");
			index.sheets.push({ name: sheetName, relationshipId });
		}
		if (isPackageRelationship && name === "Relationship") {
			const type = attributes.get("Type");
			if (type?.startsWith(`${STRICT_OFFICE_RELATIONSHIPS}/`)) setAttribute("Type", OFFICE_RELATIONSHIPS + type.slice(STRICT_OFFICE_RELATIONSHIPS.length));
			const mode = attributes.get("TargetMode");
			const target = attributes.get("Target");
			if (target && (mode === undefined || mode === "Internal")) setAttribute("Target", relativeTarget(target, part, hasPart));
			if (part === WORKBOOK_RELATIONSHIPS) {
				const id = attributes.get("Id");
				if (!id || !type || index.relationships.has(id)) throw new Error("The workbook has an invalid or duplicate relationship.");
				index.relationships.set(id, attributes.get("Type")!);
			}
		}

		if (changed) {
			const markup = [...attributes].map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`).join("");
			replace(openStart, parser.position, `<${name}${markup}${tag.isSelfClosing ? "/" : ""}>`);
		}
		scopes.push({ name, defaultNamespace, relationshipNamespace, inSheetData, ignorable, processContent });
	});
	parser.on("closetag", tag => {
		if (skippedDepth) {
			skippedDepth--;
			if (!skippedDepth) replace(skippedStart, parser.position, "");
			return;
		}
		const { name } = scopes.pop()!;
		if (!tag.isSelfClosing && name !== tag.name) {
			const start = xml.lastIndexOf("</", parser.position - 1);
			replace(start, parser.position, `</${name}>`);
		}
	});
	parser.write(xml).close();
	if (!chunks.length) return encoding === "utf-8" ? undefined : xml;
	chunks.push(xml.slice(cursor));
	return chunks.join("");
}

export async function prepareSpreadsheet(data: Buffer): Promise<{ data: Buffer; worksheetNames: string[] }> {
	const zip = await JSZip.loadAsync(data);
	const index: WorkbookIndex = { sheets: [], relationships: new Map() };
	let changed = false;
	for (const entry of Object.values(zip.files)) {
		if (entry.dir) continue;
		const part = entry.name;
		const sheetPart = /^xl\/(?:(?:worksheets|tables)\/[^/]+|workbook|styles|sharedStrings|comments\d+)\.xml$/.test(part);
		const relationshipPart = /(?:^|\/)_rels\/[^/]*\.rels$/.test(part);
		if (!sheetPart && !relationshipPart) continue;
		try {
			const normalized = normalizeXml(await entry.async("nodebuffer"), part, path => !!zip.file(path), index);
			if (normalized !== undefined) { zip.file(part, normalized); changed = true; }
		} catch (error) {
			throw new Error(`Cannot read workbook part ${part}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
	const worksheetNames = index.sheets.filter(sheet => {
		const type = index.relationships.get(sheet.relationshipId);
		if (!type) throw new Error(`Workbook sheet ${JSON.stringify(sheet.name)} has no matching relationship.`);
		if (type === `${OFFICE_RELATIONSHIPS}/chartsheet`) return false;
		if (type !== `${OFFICE_RELATIONSHIPS}/worksheet`) throw new Error(`Workbook sheet ${JSON.stringify(sheet.name)} uses an unsupported sheet type.`);
		return true;
	}).map(sheet => sheet.name);
	if (!changed) return { data, worksheetNames };
	const normalized = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
	inspectOfficeZip(normalized, ".xlsx");
	return { data: normalized, worksheetNames };
}
