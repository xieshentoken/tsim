import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { getDocument, InvalidPDFException, PasswordException } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFPageProxy, TextContent } from "pdfjs-dist/types/src/display/api.js";
import { DocumentText, type ParsedDocument } from "./content.ts";

const pdfAssets = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const encryptedMessage = "This PDF is password-protected or encrypted. Save an unencrypted copy and attach it again.";

async function appendPage(page: PDFPageProxy, output: DocumentText): Promise<boolean> {
	const reader = page.streamTextContent({ disableNormalization: true }).getReader();
	let hasText = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			for (const item of (value as TextContent).items) {
				if (!("str" in item)) continue;
				if (item.str.trim()) hasText = true;
				output.add(item.hasEOL ? item.str + "\n" : item.str);
			}
		}
	} finally {
		reader.releaseLock();
	}
	return hasText;
}

/** Extract the text layer in PDF page order using bundled resources. */
export async function parsePdf(data: Buffer): Promise<ParsedDocument> {
	if (!data.subarray(0, 1024).includes("%PDF-")) throw new Error("This file is not a valid PDF.");
	const loading = getDocument({
		data: new Uint8Array(data),
		cMapUrl: join(pdfAssets, "cmaps") + sep,
		standardFontDataUrl: join(pdfAssets, "standard_fonts") + sep,
		useWorkerFetch: false,
		useSystemFonts: false,
		disableFontFace: true,
		disableWorkerRendering: true,
		enableXfa: false,
		useWasm: false,
		stopAtErrors: true,
	});
	try {
		const pdf = await loading.promise;
		if (await pdf.getPermissions() !== null) throw new Error(encryptedMessage);
		const output = new DocumentText();
		let emptyPages = 0;
		const pageNumbers: number[] = [];
		for (let number = 1; number <= pdf.numPages; number++) {
			const page = await pdf.getPage(number);
			output.add(`[Page ${number}]\n`);
			if (!(await appendPage(page, output))) {
				emptyPages++;
				if (pageNumbers.length < 12) pageNumbers.push(number);
				output.add("[No extractable text on this page]");
			}
			output.add("\n\n");
			page.cleanup();
		}
		if (emptyPages === pdf.numPages) {
			throw new Error("This PDF has no extractable text. For a scanned PDF, run OCR and attach the searchable copy.");
		}
		const warnings = emptyPages ? [
			`No extractable text on PDF page(s) ${pageNumbers.join(", ")}${emptyPages > pageNumbers.length ? ` and ${emptyPages - pageNumbers.length} more` : ""}. Scanned pages require OCR.`,
		] : [];
		return { text: output.toString(), warnings };
	} catch (error) {
		if (error instanceof PasswordException) throw new Error(encryptedMessage, { cause: error });
		if (error instanceof InvalidPDFException) throw new Error("This PDF is damaged or incomplete. Open it in a PDF reader and save a new copy.", { cause: error });
		throw error;
	} finally {
		await loading.destroy();
	}
}
