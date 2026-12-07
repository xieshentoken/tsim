import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { WebSearchResult } from "../../app/shared/research.ts";
import { publicUrl } from "./transport.ts";

type Node = DefaultTreeAdapterMap["node"];
const skipped = new Set(["script", "style", "noscript", "nav", "footer", "form", "svg", "canvas", "iframe"]);
const blocks = new Set(["p", "div", "section", "article", "main", "h1", "h2", "h3", "h4", "li", "tr", "br", "pre"]);
function children(node: Node): Node[] { return "childNodes" in node ? node.childNodes : []; }
function find(node: Node, tag: string): Node | undefined { return "tagName" in node && node.tagName === tag ? node : children(node).map(n => find(n, tag)).find(Boolean); }
function text(node: Node): string {
	if ("value" in node) return node.value;
	const tag = "tagName" in node ? node.tagName : "";
	if (skipped.has(tag)) return "";
	return `${blocks.has(tag) ? "\n" : tag === "td" || tag === "th" ? "\t" : ""}${children(node).map(text).join("")}`;
}
const clean = (value: string) => value.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
export const plainMarkup = (value: string) => clean(text(parseFragment(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"))));

export function extractHtml(html: string): { title: string; text: string } {
	const doc = parse(html);
	const title = clean(text(find(doc, "title") ?? parseFragment("")));
	const content = clean(text(find(doc, "main") ?? find(doc, "article") ?? find(doc, "body") ?? doc));
	if (/^(just a moment|access denied|security check|verify you are human|attention required)/i.test(title) || content.length < 100 && /captcha|access denied|verify.*human/i.test(content)) throw new Error("Source returned an access challenge, not readable evidence. Try its published PDF or another source.");
	if (!content) throw new Error("Source contains no readable text; it may require JavaScript or authentication.");
	return { title, text: content };
}

export function parsePublicSearch(xml: string): WebSearchResult[] {
	if (!/<rss[\s>]/i.test(xml)) throw new Error("Public search returned an unexpected response. Configure Brave Search or a public SearXNG endpoint in Settings.");
	return [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].flatMap(([, item]) => {
		const value = (tag: string) => plainMarkup(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i").exec(item)?.[1] ?? "");
		try {
			const url = publicUrl(value("link")).href;
			return [{ url, title: value("title") || new URL(url).hostname, excerpt: value("description").slice(0, 1600) }];
		} catch { return []; }
	});
}

export async function extractPdf(body: Buffer, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	if (body.subarray(0, 5).toString() !== "%PDF-") throw new Error("Source claims to be PDF but has no PDF header.");
	const dir = await mkdtemp(join(tmpdir(), "thermal-web-pdf-"));
	try {
		const path = join(dir, "source.pdf");
		await writeFile(path, body, { mode: 0o600 });
		const output = await new Promise<string>((resolve, reject) => {
			const executable = ["/opt/homebrew/bin/pdftotext", "/usr/local/bin/pdftotext", "/usr/bin/pdftotext"].find(existsSync) ?? "pdftotext";
			execFile(executable, ["-layout", "-nopgbrk", path, "-"], { encoding: "utf8", timeout: 12_000, maxBuffer: 4_000_000, signal }, (error, stdout) => {
				if (signal?.aborted) reject(signal.reason);
				else if (error) reject(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "PDF reading needs pdftotext (Poppler) installed on this computer. Use the source's HTML version meanwhile." : "PDF text extraction failed or exceeded its time/output limit; try the HTML source or a smaller PDF."));
				else resolve(stdout);
			});
		});
		if (!output.trim()) throw new Error("This PDF has no extractable text (it may be scanned). OCR is not available in web research.");
		return output.trim();
	} finally { await rm(dir, { recursive: true, force: true }); }
}
