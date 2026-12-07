/** The analysis stages as a compact strip: status by symbol and word (never colour alone), reason on hover and in the list. */
import type { StageId, StageState, StageStatus } from "../../../workflow/stages.ts";

const MARK: Record<StageStatus, { symbol: string; word: string }> = {
	done: { symbol: "✓", word: "done" },
	active: { symbol: "●", word: "in progress" },
	blocked: { symbol: "!", word: "blocked" },
	open: { symbol: "○", word: "open" },
	notApplicable: { symbol: "–", word: "not needed" },
	unavailable: { symbol: "·", word: "not available yet" },
};

export function WorkflowStages({ stages, current, runId, meshContext }: {
	stages: StageState[]; current?: StageId; runId?: string;
	meshContext?: { grid: string; engineering: string };
}) {
	const now = stages.find((s) => s.id === current);
	const reportReady = now?.id === "report" && now.status === "open" && stages.find((s) => s.id === "verify")?.status === "done";
	return (
		<div className="workflow-stages">
			<ol aria-label="Analysis stages">
				{stages.map((s) => (
					<li key={s.id} className={`stage stage-${s.status}${s.id === current ? " stage-current" : ""}`} title={s.detail} aria-current={s.id === current ? "step" : undefined}>
						<span className="stage-mark" aria-hidden="true">{MARK[s.status].symbol}</span>
						<span>{s.label}{s.progressLabel&&<small> · {s.progressLabel}</small>}</span>
						<span className="visually-hidden">: {MARK[s.status].word}</span>
					</li>
				))}
			</ol>
			{meshContext && <div role="group" aria-label="Mesh status">
				<p>Review grid · {meshContext.grid}</p>
				<p>Engineering mesh · {meshContext.engineering}</p>
			</div>}
			{now && <p className="stage-detail"><strong>{now.label}</strong> ({MARK[now.status].word}): {now.detail}</p>}
			{reportReady && runId && <p>Send <code>{`/report ${runId}`}</code> in the conversation to generate the report.</p>}
		</div>
	);
}
