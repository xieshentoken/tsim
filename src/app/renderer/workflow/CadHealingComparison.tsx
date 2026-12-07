import type { useCadPreprocessingView } from "../viewer/useCadPreprocessingView.ts";

export function CadHealingComparison({ comparison, onClose }: {
	comparison: ReturnType<typeof useCadPreprocessingView>; onClose?(): void;
}) {
	if (!comparison.validHealing) return null;
	const active = comparison.kind === "healing";
	return <section aria-label="Healing candidate comparison" className="cad-preprocessing-review">
		<h4>Healing candidate comparison</h4>
		<div className="cad-comparison-controls">
			{(["source", "candidate", "overlay"] as const).map(mode => <button type="button" key={mode}
				aria-pressed={active && comparison.mode === mode} disabled={active && comparison.pending}
				onClick={() => void comparison.show(mode, "healing")}>{mode === "source" ? "Source" : mode === "candidate" ? "Candidate" : "Overlay"}</button>)}
			{active && comparison.mode && <button type="button" onClick={() => { comparison.hide(); onClose?.(); }}>Close comparison</button>}
		</div>
		{active && comparison.pending && <p role="status">Loading native healing surfaces…</p>}
		{active && comparison.error && <p role="alert">{comparison.error}</p>}
		{active && comparison.shown && <>
			<p>Original STEP in blue. Healed occurrence in orange. Coordinates in mm.</p>
			{comparison.sourceWarnings.map((warning, index) => <p key={index}>{warning}</p>)}
		</>}
	</section>;
}
