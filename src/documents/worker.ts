import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { MAX_DOCUMENT_BYTES, TEXT_EXTENSIONS, type ParsedDocument } from "./content.ts";
import { plainText } from "./plain-text.ts";
import { inspectOfficeZip } from "./office-zip.ts";

/** A bounded read of the private copied file; never follow a substituted symlink. */
function readDocument(file: string): Buffer {
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_DOCUMENT_BYTES) throw new Error("Attach a nonempty regular file no larger than 10 MiB.");
		const data = Buffer.alloc(stat.size + 1);
		let count = 0;
		while (count < data.length) {
			const read = readSync(fd, data, count, data.length - count, null);
			if (!read) break;
			count += read;
		}
		const after = fstatSync(fd);
		if (count !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("The attachment changed while it was being read. Attach it again.");
		return data.subarray(0, count);
	} finally { closeSync(fd); }
}

async function parse(): Promise<ParsedDocument> {
	const input = workerData as { file: string; extension: string };
	const data = readDocument(input.file);
	if (TEXT_EXTENSIONS.has(input.extension)) return plainText(data);
	if (input.extension === ".pdf") {
		const { parsePdf } = await import("./pdf.ts");
		return await parsePdf(data);
	}
	if (input.extension === ".xls" || input.extension === ".xlsb") {
		if (input.extension === ".xlsb") inspectOfficeZip(data, input.extension);
		const { parseBinarySpreadsheet } = await import("./binary-spreadsheet.ts");
		return parseBinarySpreadsheet(data, input.extension);
	}
	inspectOfficeZip(data, input.extension);
	if (input.extension === ".xlsx" || input.extension === ".xlsm") {
		const { parseSpreadsheet } = await import("./spreadsheet.ts");
		return await parseSpreadsheet(data);
	}
	const { parseWord } = await import("./word.ts");
	return await parseWord(data);
}

void parse().then(document => parentPort?.postMessage({ ok: true, document }), error => {
	parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message.slice(0, 2_000) : "Document parsing failed." });
});
