import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { EXCEL_EXTENSIONS, MAX_DOCUMENT_BYTES, MAX_DOCUMENT_CHARACTERS, TEXT_EXTENSIONS, type ParsedDocument } from "./content.ts";

export { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_CHARACTERS, type ParsedDocument } from "./content.ts";

/** Read an app-owned attachment outside Electron's event loop. No Office application is required. */
export async function parseDocument(file: string, extension: string, signal?: AbortSignal): Promise<ParsedDocument> {
	const suffix = extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
	if (suffix === ".doc") throw new Error("Legacy .doc files are not supported. Save a copy as .docx and attach it again.");
	if (!TEXT_EXTENSIONS.has(suffix) && !EXCEL_EXTENSIONS.has(suffix) && suffix !== ".docx" && suffix !== ".pdf") {
		throw new Error(`Unsupported attachment format: ${suffix}.`);
	}
	if (signal?.aborted) throw new Error("Attachment parsing cancelled.");
	const stat = await lstat(file);
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Attach a regular file, not a directory or symbolic link.");
	if (stat.size === 0) throw new Error("The attachment is empty.");
	if (stat.size > MAX_DOCUMENT_BYTES) throw new Error("The attachment exceeds the 10 MiB file limit. Split it into smaller files.");
	if (signal?.aborted) throw new Error("Attachment parsing cancelled.");
	const sourceWorker = new URL("./worker.ts", import.meta.url);
	const workerFile = existsSync(fileURLToPath(sourceWorker)) ? sourceWorker : new URL("./attachment-worker.mjs", import.meta.url);

	return await new Promise<ParsedDocument>((resolve, reject) => {
		const worker = new Worker(workerFile, {
			workerData: { file, extension: suffix }, execArgv: [],
			resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
		});
		let finished = false;
		const finish = (error?: Error, value?: ParsedDocument) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", aborted);
			void worker.terminate().then(() => error ? reject(error) : resolve(value!), reject);
		};
		const aborted = () => finish(new Error("Attachment parsing cancelled."));
		const timer = setTimeout(() => finish(new Error("Attachment parsing timed out after 20 seconds. Split or simplify the document.")), 20_000);
		signal?.addEventListener("abort", aborted, { once: true });
		if (signal?.aborted) aborted();
		worker.once("message", (message: unknown) => {
			if (!message || typeof message !== "object") return finish(new Error("Invalid attachment parser response."));
			const response = message as { ok?: unknown; document?: ParsedDocument; error?: unknown };
			if (response.ok !== true) return finish(new Error(typeof response.error === "string" ? response.error : "Attachment parsing failed."));
			const value = response.document;
			if (!value || typeof value.text !== "string" || value.text.length > MAX_DOCUMENT_CHARACTERS || !Array.isArray(value.warnings) || value.warnings.length > 50 || !value.warnings.every(warning => typeof warning === "string" && warning.length <= 2_000)) {
				return finish(new Error("Invalid or oversized attachment parser response."));
			}
			finish(undefined, value);
		});
		worker.once("error", error => finish(new Error(`Attachment parser failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })));
		worker.once("exit", code => finish(new Error(`Attachment parser exited before completing (code ${code}). The document may exceed its memory limit.`)));
	});
}
