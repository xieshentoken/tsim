/** Real locally generated Office/text attachments; no provider, solver or user documents. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import ExcelJS from "exceljs";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_CHARACTERS, parseDocument } from "../src/documents/parse.ts";
import { pdfFixture } from "./lib/pdf-fixture.ts";

const scratch = mkdtempSync(join(tmpdir(), "thermal-documents-"));
const file = (name: string, content: string | Uint8Array) => {
	const path = join(scratch, name); writeFileSync(path, content); return path;
};
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const csv = 'Part,"k (W/m K)",notes\r\nP009,178,"包含逗号, and\nmultiple lines"\r\nP010,0,"00123"\r\n';
for (const [name, extension, content] of [
	["parameters.CSV", ".CSV", csv], ["readme.MD", "md", "# 部件参数\n\n$k(T)=178+0.1T$\n"],
	["parameters.json", ".json", '{"part":"P009","k":178,"unit":"W/(m·K)"}'],
	["parameters.yaml", ".yaml", "part: P009\nk: 178\nunit: W/(m·K)\n"],
	["parameters.txt", ".txt", "P009\t178 W/mK\n"],
] as const) {
	const path = file(name, content), before = hash(path);
	assert.equal((await parseDocument(path, extension)).text, content);
	assert.equal(hash(path), before);
}
const unicode = "铝合金的导热系数为178 W/(m·K)。";
assert.equal((await parseDocument(file("bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(unicode)])), ".txt")).text, unicode);
assert.equal((await parseDocument(file("utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(unicode, "utf16le")])), ".txt")).text, unicode);
const bigEndian = Buffer.from(unicode, "utf16le"); bigEndian.swap16();
assert.equal((await parseDocument(file("utf16be.txt", Buffer.concat([Buffer.from([0xfe, 0xff]), bigEndian])), ".txt")).text, unicode);
console.log("ok raw CSV quoted/multiline fields, JSON/YAML/Markdown, case-insensitive extensions, non-ASCII and BOM encodings preserve content/source bytes");

const workbook = new ExcelJS.Workbook();
const parts = workbook.addWorksheet("部件参数");
parts.mergeCells("A1:C1"); parts.getCell("A1").value = "Assembly thermal properties";
parts.addRow(["Part", "k (W/mK)", "Density (kg/m3)"]);
parts.addRow(["P009", 178, 2700]); parts.getCell("B3").numFmt = '0.00 "W/(m K)"';
parts.getCell("A4").value = { richText: [{ text: "Cooling " }, { text: "housing", font: { bold: true } }] };
parts.getCell("B4").value = { formula: "B3*2", result: 356 };
parts.getCell("C4").value = { formula: "1-1", result: 0 };
parts.getCell("B5").value = { formula: "SUM(B3:B4)" };
parts.getCell("A6").value = { text: "Material source", hyperlink: "https://example.invalid/do-not-fetch" };
parts.getCell("C6").value = { richText: [{ text: "Density unit: kg/m" }, { text: "3", font: { vertAlign: "superscript" } }] };
parts.getCell("C7").value = { richText: [{ text: "alpha" }, { text: "i", font: { vertAlign: "subscript" } }] };
const hidden = workbook.addWorksheet("冷却液", { state: "hidden" });
hidden.addRow(["Temperature (°C)", "Cp (J/kgK)"]); hidden.addRow([25, 4180]);
const veryHidden = workbook.addWorksheet("Reference", { state: "veryHidden" }); veryHidden.addRow(["source", "user supplied"]);
const spreadsheet = file("parameters.xlsx", new Uint8Array(await workbook.xlsx.writeBuffer()));
const spreadsheetHash = hash(spreadsheet), parsedSheet = await parseDocument(spreadsheet, ".xlsx");
assert.match(parsedSheet.text, /Sheet "部件参数"; visibility: visible/);
assert.match(parsedSheet.text, /Sheet "冷却液"; visibility: hidden/);
assert.match(parsedSheet.text, /Sheet "Reference"; visibility: veryHidden/);
assert.match(parsedSheet.text, /Merged ranges: A1:C1/);
assert.match(parsedSheet.text, /B1: \[merged with A1\]/);
assert.match(parsedSheet.text, /B3:.*178.*numberFormat.*W\/\(m K\)/);
assert.match(parsedSheet.text, /Cooling housing/);
assert.ok(parsedSheet.text.includes("Density unit: kg/m^(3)"));
assert.ok(parsedSheet.text.includes("alpha_(i)"));
assert.match(parsedSheet.text, /B4:.*formula.*B3\*2.*cachedResult.*356/);
assert.match(parsedSheet.text, /C4:.*cachedResult":0/);
assert.match(parsedSheet.text, /B5:.*MISSING/);
assert.ok(parsedSheet.warnings.some(warning => warning.includes("may be stale")));
assert.ok(parsedSheet.warnings.some(warning => warning.includes("no saved result")));
assert.equal(hash(spreadsheet), spreadsheetHash);
console.log("ok real XLSX preserves all sheet states, Unicode, cells, units/number formats, rich text, merged provenance and cached/zero/missing formula results without recalculation");

// Exercise SpreadsheetML producers that use a namespace prefix and package-
// absolute table targets. Build the fixture locally from ordinary ExcelJS data.
const modernWorkbook = new ExcelJS.Workbook();
const modernParts = modernWorkbook.addWorksheet("部件参数·冷板");
modernParts.mergeCells("A1:C1");
modernParts.getCell("A1").value = "冷板物理参数";
modernParts.addTable({ name: "PartParameters", ref: "A3", columns: [{ name: "Part" }, { name: "Conductivity" }, { name: "Density" }],
	rows: [["x:冷板", 178.25, 2700], ["TIM", 4.2, 2500]] });
const unitFormat = '0.00 "W/(m·K)"';
const literalText = '保留 x:literal、<x:标签> 和 r:id="n:2"，don\'t rewrite';
modernParts.getCell("B4").numFmt = unitFormat;
modernParts.getCell("A7").value = literalText;
modernParts.getCell("B8").value = { formula: "B4*2", result: 356.5 };
modernParts.getCell("C8").value = { formula: "1-1", result: 0 };
modernParts.getCell("B9").value = { formula: "SUM(B4:B5)" };
const modernFluid = modernWorkbook.addWorksheet("工况与冷却液", { state: "hidden" });
modernFluid.addTable({ name: "FluidParameters", ref: "A1", columns: [{ name: "Temperature (°C)" }, { name: "Cp (J/(kg·K))" }],
	rows: [[25, 4180], [30, 4179.7]] });
const modernRelative = new Uint8Array(await modernWorkbook.xlsx.writeBuffer());
const parsedRelative = await parseDocument(file("relative-tables.xlsx", modernRelative), ".xlsx");
const modernMembers = unzipSync(modernRelative);
const spreadsheetNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const spreadsheetPart = /^xl\/(?:workbook|styles|sharedStrings|worksheets\/sheet\d+|tables\/table\d+)\.xml$/;
let prefixedMembers = 0, absoluteTableTargets = 0;
for (const [name, bytes] of Object.entries(modernMembers)) {
	if (spreadsheetPart.test(name)) {
		const xml = strFromU8(bytes);
		assert.ok(xml.includes(`xmlns="${spreadsheetNamespace}"`), name);
		modernMembers[name] = strToU8(xml.replace(`xmlns="${spreadsheetNamespace}"`, `xmlns:x="${spreadsheetNamespace}"`)
			.replace(/<(\/?)([A-Za-z_][\w.-]*)(?=[\s/>])/g, "<$1x:$2"));
		prefixedMembers++;
	}
	if (/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(name)) {
		modernMembers[name] = strToU8(strFromU8(bytes).replace(/Target="\.\.\/tables\/(table\d+\.xml)"/g, (_match, target: string) => {
			absoluteTableTargets++;
			return `Target="/xl/tables/${target}"`;
		}));
	}
}
assert.equal(prefixedMembers, 7);
assert.equal(absoluteTableTargets, 2);
const modernSpreadsheet = file("prefixed-absolute-tables.xlsx", zipSync(modernMembers));
const modernHash = hash(modernSpreadsheet), parsedModern = await parseDocument(modernSpreadsheet, ".xlsx");
const modernSheets = parsedModern.text.trimStart().split(/(?=^\[Sheet )/m);
assert.equal(modernSheets.length, 2);
assert.ok(modernSheets[0]?.startsWith('[Sheet "部件参数·冷板"; visibility: visible]'));
assert.ok(modernSheets[1]?.startsWith('[Sheet "工况与冷却液"; visibility: hidden]'));
for (const line of [
	"Merged ranges: A1:C1", "B1: [merged with A1]", 'A4: {"value":"x:冷板"}',
	`B4: ${JSON.stringify({ value: 178.25, numberFormat: unitFormat })}`, `A7: ${JSON.stringify({ value: literalText })}`,
	'B8: {"formula":"B4*2","cachedResult":356.5}', 'C8: {"formula":"1-1","cachedResult":0}',
	'B9: {"formula":"SUM(B4:B5)","cachedResult":"MISSING — not calculated"}',
]) assert.ok(modernSheets[0]!.includes(line), `Missing exact first-sheet data: ${line}`);
assert.ok(modernSheets[1]!.includes('A2: {"value":25} | B2: {"value":4180}'));
assert.ok(modernSheets[1]!.includes('A3: {"value":30} | B3: {"value":4179.7}'));
assert.deepEqual(parsedModern, parsedRelative);
assert.equal(hash(modernSpreadsheet), modernHash);
console.log("ok prefixed SpreadsheetML and absolute table relationships preserve both sheets, exact values, units, merges, formulas and literal x: text");

const alternateMembers = { ...modernMembers };
const packageNamespace = "http://schemas.openxmlformats.org/package/2006/relationships";
for (const [name, bytes] of Object.entries(alternateMembers)) {
	if (spreadsheetPart.test(name)) {
		let xml = strFromU8(bytes).replace(/<(\/?)x:/g, "<$1q:")
			.replace(`xmlns:x="${spreadsheetNamespace}"`, `xmlns:q="${spreadsheetNamespace}"`)
			.replace(/<[^>]+>/g, tag => tag.replace("xmlns:r=", "xmlns:link=").replace(/\sr:([\w.-]+)=/g, " link:$1="));
		if (name === "xl/sharedStrings.xml") {
			xml = xml.replace("保留 x:literal", "&#x4FDD;&#30041; x:literal").replace(/don(?:&apos;|')t/, "don&#39;t");
			assert.ok(xml.includes("&#x4FDD;&#30041; x:literal") && xml.includes("don&#39;t"));
		}
		if (name === "xl/worksheets/sheet1.xml") {
			// A foreign ignorable element shares the local names of real cell tags.
			xml = xml.replace("<q:worksheet ", '<q:worksheet xmlns:fixture="urn:thermal:test-extension" ')
				.replace('mc:Ignorable="x14ac"', 'mc:Ignorable="x14ac fixture"')
				.replace(/(<q:row r="4"[^>]*>.*?)(<\/q:row>)/, '$1<fixture:c r="H4"><fixture:v>987654321</fixture:v></fixture:c>$2');
			assert.ok(xml.includes('<fixture:c r="H4">'));
		}
		alternateMembers[name] = strToU8(xml);
	} else if (name.endsWith(".rels")) {
		const xml = strFromU8(bytes);
		assert.ok(xml.includes(`xmlns="${packageNamespace}"`), name);
		alternateMembers[name] = strToU8(xml.replace(`xmlns="${packageNamespace}"`, `xmlns:pkg="${packageNamespace}"`)
			.replace(/<(\/?)([A-Za-z_][\w.-]*)(?=[\s/>])/g, "<$1pkg:$2"));
	}
}
const alternateSpreadsheet = file("alternate-prefixes.xlsx", zipSync(alternateMembers));
assert.deepEqual(await parseDocument(alternateSpreadsheet, ".xlsx"), parsedRelative);
console.log("ok alternate SpreadsheetML, relationship-attribute and OPC aliases preserve entities and ignore foreign cell-like tags");

const strictWorkbook = new ExcelJS.Workbook();
strictWorkbook.addWorksheet("严格格式").addRows([["部件", "密度 (kg/m³)"], ["冷板", 2700]]);
const strictMembers = unzipSync(new Uint8Array(await strictWorkbook.xlsx.writeBuffer()));
for (const [name, bytes] of Object.entries(strictMembers)) {
	if (!/\.(?:xml|rels)$/.test(name)) continue;
	strictMembers[name] = strToU8(strFromU8(bytes)
		.replaceAll(spreadsheetNamespace, "http://purl.oclc.org/ooxml/spreadsheetml/main")
		.replaceAll("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.oclc.org/ooxml/officeDocument/relationships"));
}
const strict = await parseDocument(file("strict-namespaces.xlsx", zipSync(strictMembers)), ".xlsx");
assert.ok(strict.text.includes('[Sheet "严格格式"; visibility: visible]'));
assert.ok(strict.text.includes('A1: {"value":"部件"} | B1: {"value":"密度 (kg/m³)"}'));
assert.ok(strict.text.includes('A2: {"value":"冷板"} | B2: {"value":2700}'));
console.log("ok Strict SpreadsheetML and office relationship namespaces preserve ordinary Unicode cells and values");

const renamedMembers = unzipSync(modernRelative);
for (const name of ["xl/worksheets/sheet2.xml", "xl/worksheets/_rels/sheet2.xml.rels"]) {
	const replacement = name.replace("sheet2.xml", "sheet-custom.xml");
	assert.ok(renamedMembers[name], name);
	renamedMembers[replacement] = renamedMembers[name]!;
	delete renamedMembers[name];
}
for (const name of ["[Content_Types].xml", "xl/_rels/workbook.xml.rels"]) {
	const xml = strFromU8(renamedMembers[name]!);
	assert.ok(xml.includes("sheet2.xml"), name);
	renamedMembers[name] = strToU8(xml.replaceAll("sheet2.xml", "sheet-custom.xml"));
}
await assert.rejects(parseDocument(file("unloaded-worksheet.xlsx", zipSync(renamedMembers)), ".xlsx"), /could not load worksheet "工况与冷却液"/);
console.log("ok a workbook with one unreadable declared worksheet fails instead of silently returning the other sheet");

const macroMembers = unzipSync(modernRelative);
const sheetContentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const contentTypes = strFromU8(macroMembers["[Content_Types].xml"]!);
assert.ok(contentTypes.includes(sheetContentType));
macroMembers["[Content_Types].xml"] = strToU8(contentTypes.replace(sheetContentType, "application/vnd.ms-excel.sheet.macroEnabled.main+xml"));
const macroSpreadsheet = file("parameters.XLSM", zipSync(macroMembers));
assert.deepEqual(await parseDocument(macroSpreadsheet, ".XLSM"), parsedRelative);
console.log("ok macro-enabled OOXML workbook content type preserves the worksheets and values");

const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
<w:p><w:r><w:t>模型各部件物理参数</w:t></w:r></w:p>
<w:tbl><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
<w:tr><w:tc><w:p><w:r><w:t>Part</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>k (W/mK)</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>ρ (kg/m</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>3</w:t></w:r><w:r><w:t>)</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Group: aluminium</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>确认单位</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>P009</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>178</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2700</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:hyperlink r:id="externalLink"><w:r><w:t>Reference label</w:t></w:r></w:hyperlink></w:p>
<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="External image"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="External image"/></pic:nvPicPr><pic:blipFill><a:blip r:link="externalImage"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
</w:body></w:document>`;
const officeParts = {
	"[Content_Types].xml": strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
	"_rels/.rels": strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
	"word/document.xml": strToU8(documentXml),
	"word/_rels/document.xml.rels": strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="externalLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/do-not-fetch" TargetMode="External"/><Relationship Id="externalImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="file:///private/tmp/thermal-document-forbidden-image.png" TargetMode="External"/></Relationships>'),
};
const wordBytes = zipSync(officeParts), word = file("parameters.docx", wordBytes), wordHash = hash(word);
const parsedWord = await parseDocument(word, ".docx");
assert.match(parsedWord.text, /Paragraph 1: 模型各部件物理参数/);
assert.match(parsedWord.text, /Table 1, row 1:.*C1="Part".*C2="k \(W\/mK\)".*kg\/m\^\(3\)/);
assert.match(parsedWord.text, /C1 \(colspan=2\)="Group: aluminium"/);
assert.match(parsedWord.text, /Table 1, row 3: C1="P009" \| C2="178" \| C3="2700"/);
assert.match(parsedWord.text, /Reference label/);
assert.ok(!parsedWord.text.includes("<table"));
assert.ok(!parsedWord.text.includes("file:///"));
assert.equal(hash(word), wordHash);
console.log("ok real DOCX preserves paragraph/table/cell/merge and superscript unit structure; external image and hyperlink targets are not read or embedded");

await assert.rejects(parseDocument(file("bad.xlsx", "not a zip"), ".xlsx"), /valid.*Office ZIP/);
await assert.rejects(parseDocument(file("binary.txt", Buffer.from([1, 0, 2])), ".txt"), /binary control/);
await assert.rejects(parseDocument(file("encoding.txt", Buffer.from([0xff, 0x80, 0xfe])), ".txt"), /not valid UTF/);
await assert.rejects(parseDocument(file("empty.txt", ""), ".txt"), /empty/);
await assert.rejects(parseDocument(word, ".doc"), /Save a copy as .docx/);
await assert.rejects(parseDocument(word, ".exe"), /Unsupported/);
await assert.rejects(parseDocument(file("encrypted.xlsx", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])), ".xlsx"), /Encrypted/);
const encryptedZip = Buffer.from(wordBytes), central = encryptedZip.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(central + 8) | 1, central + 8);
await assert.rejects(parseDocument(file("encrypted.docx", encryptedZip), ".docx"), /Encrypted/);
const zipBomb = Buffer.from(wordBytes); zipBomb.writeUInt32LE(8 * 1024 * 1024 + 1, central + 24);
await assert.rejects(parseDocument(file("oversized-part.docx", zipBomb), ".docx"), /ZIP expansion limit/);
const traversal = zipSync({ ...officeParts, "../unwanted.txt": strToU8("must not be extracted") });
await assert.rejects(parseDocument(file("paths.docx", traversal), ".docx"), /invalid or duplicate part names/);
await assert.rejects(parseDocument(file("oversized-text.txt", "x".repeat(MAX_DOCUMENT_CHARACTERS + 1)), ".txt"), /exceeds.*characters/);
const oversized = join(scratch, "oversized-source.txt"), fd = openSync(oversized, "w"); ftruncateSync(fd, MAX_DOCUMENT_BYTES + 1); closeSync(fd);
await assert.rejects(parseDocument(oversized, ".txt"), /10 MiB/);
const beforeStart = new AbortController(); beforeStart.abort();
await assert.rejects(parseDocument(word, ".docx", beforeStart.signal), /cancelled/);
const inFlight = new AbortController(), pending = parseDocument(word, ".docx", inFlight.signal);
const cancelled = assert.rejects(pending, /cancelled/); setTimeout(() => inFlight.abort(), 5); await cancelled;
console.log("ok malformed/encrypted/legacy/binary/ZIP path/expansion and file/output limits fail explicitly; early and in-flight cancellation stop the worker");

const built = join(scratch, "moved-app"); mkdirSync(built);
const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
for (const name of Object.keys(manifest.dependencies)) {
	const dependency = join(built, "node_modules", name);
	mkdirSync(dirname(dependency), { recursive: true });
	symlinkSync(join(root, "node_modules", name), dependency, "dir");
}
for (const [input, output] of [["parse.ts", "parser.mjs"], ["worker.ts", "attachment-worker.mjs"]]) {
	await build({ entryPoints: [join(root, "src/documents", input)], outfile: join(built, output), bundle: true, platform: "node", format: "esm", target: "node24", packages: "external", logLevel: "silent" });
}
const staged = await import(pathToFileURL(join(built, "parser.mjs")).href) as { parseDocument: typeof parseDocument };
assert.equal((await staged.parseDocument(spreadsheet, ".xlsx")).text, parsedSheet.text);
assert.deepEqual(await staged.parseDocument(modernSpreadsheet, ".xlsx"), parsedModern);
assert.deepEqual(await staged.parseDocument(macroSpreadsheet, ".XLSM"), parsedRelative);
assert.equal((await staged.parseDocument(word, ".docx")).text, parsedWord.text);
const pdf = file("chinese.pdf", pdfFixture([["测试热导率", "178 W/(m·K)"]]));
const stagedPdf = await staged.parseDocument(pdf, ".pdf");
assert.match(stagedPdf.text, /\[Page 1\]\s*测试热导率\s+178 W\/\(m·K\)/);
console.log("ok relocated bundled worker reads ordinary and prefixed XLSX, XLSM, DOCX and Chinese PDF with only declared production dependencies");
console.log(JSON.stringify({ passed: true, evidence: scratch }));
