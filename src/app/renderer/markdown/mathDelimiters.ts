import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

/** Convert assistant-style delimiters only in prose, using CommonMark's code boundaries. */
export function normalizeMathDelimiters(source: string): string {
	const literal: Array<{ start: number; end: number }> = [];
	const collect = (node: Nodes) => {
		if (node.type === "code" || node.type === "inlineCode" || node.type === "html") {
			const start = node.position?.start.offset;
			const end = node.position?.end.offset;
			if (start !== undefined && end !== undefined) literal.push({ start, end });
		} else if ("children" in node) node.children.forEach(collect);
	};
	collect(fromMarkdown(source));
	let result = "";
	let cursor = 0;
	for (const range of literal) {
		result += normalizeProse(source.slice(cursor, range.start));
		result += source.slice(range.start, range.end);
		cursor = range.end;
	}
	return result + normalizeProse(source.slice(cursor));
}

function normalizeProse(source: string): string {
	let result = "";
	let index = 0;
	while (index < source.length) {
		if (source[index] === "\\" && source[index + 1] === "\\") {
			result += source.slice(index, index + 2);
			index += 2;
			continue;
		}
		if (source[index] === "\\" && (source[index + 1] === "(" || source[index + 1] === "[")) {
			const display = source[index + 1] === "[";
			const end = source.indexOf(display ? "\\]" : "\\)", index + 2);
			if (end >= 0) {
				const math = source.slice(index + 2, end);
				result += display ? "\n\n$$\n" + math.trim() + "\n$$\n\n" : "$" + math + "$";
				index = end + 2;
				continue;
			}
		}
		result += source[index++];
	}
	return result;
}
