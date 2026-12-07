import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "../ui/Icon.tsx";
import "../styles/preview-summary.css";

/** Preview statistics follow the rendered filename width, with an explicit disclosure. */
export function PreviewSummary({ label, summary, titleRef }: {
	label: string;
	summary?: string;
	titleRef: RefObject<HTMLSpanElement | null>;
}) {
	const measure = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	const [overflow, setOverflow] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const detailsId = useId();
	useLayoutEffect(() => {
		const title = titleRef.current;
		const natural = measure.current;
		if (!title || !natural) return;
		const update = () => {
			const nextWidth = Math.max(0, title.getBoundingClientRect().width);
			const nextOverflow = !!summary && natural.getBoundingClientRect().width > nextWidth + 1;
			setWidth(nextWidth);
			setOverflow(nextOverflow);
			if (!nextOverflow) setExpanded(false);
		};
		update();
		const observer = new ResizeObserver(update);
		observer.observe(title);
		observer.observe(natural);
		return () => observer.disconnect();
	}, [label, summary, titleRef]);
	return <div className="preview-summary" data-overflow={overflow} style={{ width }}>
		<div ref={measure} className="preview-summary-measure" aria-hidden="true">
			<span className="status-chip neutral">{label}</span>{summary && <span className="preview-summary-stats">· {summary}</span>}
		</div>
		<div className="preview-summary-row">
			<span className="status-chip neutral preview-summary-label" title={label}>{label}</span>
			{summary && <span className="preview-summary-stats" title={summary}>· {summary}</span>}
			{overflow && <button className="preview-summary-toggle" aria-label={expanded ? "Collapse preview details" : "Expand preview details"} aria-expanded={expanded} aria-controls={detailsId} title={expanded ? "Collapse details" : "Show full preview details"} onClick={() => setExpanded(value => !value)}>
				<Icon name="chevron" size={12} />
			</button>}
		</div>
		{expanded && <div id={detailsId} className="preview-summary-full" role="region" aria-label="Full preview details" tabIndex={0}>{summary}</div>}
	</div>;
}
