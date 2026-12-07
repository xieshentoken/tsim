import { createElement, memo, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { normalizeMathDelimiters } from "./markdown/mathDelimiters.ts";
import "katex/dist/katex.min.css";

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins: Parameters<typeof ReactMarkdown>[0]["rehypePlugins"] = [[rehypeKatex, { trust: false, maxExpand: 1000, maxSize: 20 }]];

/** Markdown stays presentation-only: no raw HTML, executable links or remote image requests. */
export const Markdown = memo(function Markdown({ source, headingOffset = 1 }: { source: string; headingOffset?: number }) {
	const components = useMemo<Components>(() => {
		const result: Components = {
			a: ({ children, href, title }) => <a href={href} title={title} target="_blank" rel="noreferrer">{children}</a>,
			img: ({ src, alt }) => <a href={src} target="_blank" rel="noreferrer">{alt || "View image"}</a>,
			table: ({ children }) => <div className="markdown-table" tabIndex={0} aria-label="Scrollable table"><table>{children}</table></div>,
		};
		for (let level = 1; level <= 6; level++) {
			result[("h" + level) as "h1"] = ({ children }) => createElement("h" + Math.min(6, level + headingOffset), {}, children);
		}
		return result;
	}, [headingOffset]);
	const text = useMemo(() => normalizeMathDelimiters(source), [source]);
	return <div className="markdown"><ReactMarkdown skipHtml remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>{text}</ReactMarkdown></div>;
});
