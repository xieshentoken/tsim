import { Modal } from "./ui/Modal.tsx";
import { HeatLoadSummary } from "./HeatLoadSummary.tsx";
/**
 * The spec review card: nothing is generated or run until the user confirms.
 * Every value the user did not state is listed with the assistant's reason.
 */
import { useState } from "react";
import type { ReviewDecision } from "../../engine/types.ts";
import { bodiesOf } from "../../spec/bodies.ts";
import { goalsText } from "../../engine/goals.ts";
import type { ReviewRequest } from "../shared/api.ts";

const SOURCE_LABEL = { default: "Default", inferred: "Inferred", user: "You said" } as const;

export function ReviewCard({ request, onDecide, pending = false, error }: { request: ReviewRequest; onDecide: (d: ReviewDecision) => void; pending?: boolean; error?: string }) {
	const [changing, setChanging] = useState(false);
	const [feedback, setFeedback] = useState("");
	const { spec, summary } = request;
	const bodies = spec ? bodiesOf(spec.geometry) : [];
	const title = request.geometryTitle ?? "Review simulation setup";

	return (
		<Modal label={title} className="review">
			{error && <div className="decision-error msg-error" role="alert">{error}</div>}
			<fieldset className="dialog-fields" disabled={pending} aria-busy={pending}>
				<h2>{title}</h2>
				{spec && <p className="review-title">{spec.title}</p>}
				<pre className="review-summary">{summary}</pre>
				{spec && <><HeatLoadSummary spec={spec} />
				{spec.goals && (
					<>
						<h3>Goals</h3>
						<p className="review-list">{goalsText(spec.goals)}. Every run is judged against them.</p>
					</>
				)}
				<h3>Parts and materials</h3>
				<ul className="review-list">
					{bodies.map((b) => (
						<li key={b.id}>
							<strong>{b.id}</strong>: {spec.materials[b.material]?.name ?? b.material} <small>({b.role})</small>
						</li>
					))}
				</ul>
				{spec.assumptions.length > 0 && (
					<>
						<h3>Assumptions ({spec.assumptions.length})</h3>
						<ul className="review-list">
							{spec.assumptions.map((a) => (
								<li key={a.path}>
									<span className={`badge badge-${a.source}`}>{SOURCE_LABEL[a.source]}</span> <code>{a.path}</code>: {a.rationale}
								</li>
							))}
						</ul>
					</>
				)}
				</>}
				{changing ? (
					<div className="review-feedback">
						<textarea autoFocus value={feedback} placeholder="What should change?" onChange={(e) => setFeedback(e.target.value)} />
						<div className="row">
							<button onClick={() => setChanging(false)}>Back</button>
							<button className="primary" disabled={!feedback.trim()} onClick={() => onDecide({ confirmed: false, feedback: feedback.trim() })}>
								Send changes
							</button>
						</div>
					</div>
				) : (
					<div className="row">
						<button onClick={() => setChanging(true)}>Ask for changes</button>
						<button className="primary" onClick={() => onDecide({ confirmed: true })}>
							{request.geometryTitle ?? "Confirm setup"}
						</button>
					</div>
				)}
			</fieldset>
		</Modal>
	);
}
