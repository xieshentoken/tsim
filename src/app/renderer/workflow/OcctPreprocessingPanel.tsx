import { useEffect, useState, type ReactNode } from "react";
import { MAX_PLANAR_GAP_MM, occtPreprocessingMethods, type OcctPreprocessingMethod, type occtReviewTarget } from "../../shared/occt-preprocessing.ts";
import type { CadProblem } from "../../shared/model-window.ts";
import type { WorkflowReviewController } from "./SimulationWorkflowCard.tsx";
import { ProtectedHealingEditor } from "./ProtectedHealingEditor.tsx";

function Problems({ problems, locate }: { problems: CadProblem[]; locate?(id: string): void }) {
	return problems.length > 0 && <ul>{problems.map(problem => <li key={problem.id}>
		{problem.message} <small>{problem.detail}</small>
		{(problem.face || problem.boundsMm || problem.bodyIndices?.length) && locate && <button type="button" onClick={() => locate(problem.id)}>Locate {problem.face ? "face" : problem.boundsMm ? "finding" : "body"}</button>}
	</li>)}</ul>;
}

export function OcctPreprocessingPanel({ controller, reconstructionTarget, agentTarget, navigationRequest, onLocate, onSwitch, children }: {
	controller: WorkflowReviewController; reconstructionTarget?: string; agentTarget?: ReturnType<typeof occtReviewTarget>;
	navigationRequest?: number; onLocate?(id: string): void; onSwitch?(): void; children?: ReactNode;
}) {
	const { view, onAction, disabled, pending } = controller;
	const native = view.occtPreprocessing;
	const [method, setMethod] = useState<OcctPreprocessingMethod>(() => agentTarget?.method ?? (reconstructionTarget ? "reconstruct" : "inspect"));
	const [body, setBody] = useState<number | null>(agentTarget?.bodyIndex ?? null);
	const [threshold, setThreshold] = useState<string>();
	const [gapLimit, setGapLimit] = useState<string>();
	useEffect(() => {
		if (agentTarget) {
			setMethod(agentTarget.method);
			if (agentTarget.bodyIndex !== undefined) setBody(agentTarget.bodyIndex);
		} else if (reconstructionTarget) setMethod("reconstruct");
	}, [navigationRequest, reconstructionTarget, agentTarget?.method, agentTarget?.bodyIndex]);
	if (!native || native.identity !== view.modelReview?.identity) return null;
	const { identity, inventory, inspection } = native;
	const selected = body ?? inspection?.bodyIndex ?? (inventory?.bodies.length === 1 ? inventory.bodies[0].index : undefined);
	const result = inspection?.bodyIndex === selected ? inspection : undefined;
	const busy = disabled || pending?.startsWith("cad-occt-");
	const displayedThreshold = threshold ?? String(result?.smallFeatureMm ?? 0.05);
	const displayedGapLimit = gapLimit ?? String(native.gaps?.maxGapMm ?? 0.1);
	const validLimit = (value: string) => Number(value) > 0 && Number(value) <= 10;
	return <section aria-label="OCCT CAD preprocessing" className="cad-preprocessing-review occt-preprocessing">
		<label>Preprocessing method <select value={method} disabled={busy} onChange={event => { onSwitch?.(); setMethod(event.target.value as OcctPreprocessingMethod); }}>
			{Object.entries(occtPreprocessingMethods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
		</select></label>
		{method === "reconstruct" ? children ?? <p>Confirm the current computational regions to review a local reconstruction.</p> : <>
			<button type="button" disabled={busy} onClick={() => void onAction({ kind: "cad-occt-inventory", identity })}>Inspect assembly</button>
			{pending?.startsWith("cad-occt-") && pending !== "cad-occt-restore" && <div>
				<span role="status">Reading current CAD evidence…</span>
				<button type="button" disabled={controller.stopping} onClick={() => void onAction({ kind: "cad-occt-cancel", identity })}>Cancel inspection</button>
			</div>}
			{inventory && <>
				<p role="status">{inventory.count} bodies · Overlap check {inventory.overlapComplete ? "complete" : "incomplete"}.</p>
				<Problems problems={inventory.problems} locate={onLocate} />
				{inventory.complete ? <label>Source body <select value={selected ?? ""} onChange={event => setBody(Number(event.target.value))}>
					<option value="" disabled>Choose a body</option>
					{inventory.bodies.map(item => <option key={item.index} value={item.index}>{item.name} · {item.index + 1}</option>)}
				</select></label> : <p>Full occurrence inventory is unavailable for this assembly. Inspect a supported STEP subset.</p>}
				{inventory.complete && <>
					<label>Small-feature threshold (mm) <input type="number" min="0" max="10" step="any" value={displayedThreshold} onChange={event => setThreshold(event.target.value)} /></label>
					<button type="button" disabled={busy || selected === undefined || !native.available || !validLimit(displayedThreshold)}
						onClick={() => { if (selected !== undefined) void onAction({ kind: "cad-occt-inspect", identity, bodyIndex: selected, smallFeatureMm: Number(displayedThreshold) }); }}>Check selected body</button>
					{method === "inspect" && native.canMeasureGaps && <div>
						<label>Maximum planar gap (mm) <input type="number" min="0" max={MAX_PLANAR_GAP_MM} step="any" value={displayedGapLimit} onChange={event => setGapLimit(event.target.value)} /></label>
						<button type="button" disabled={busy || !(Number(displayedGapLimit) > 0 && Number(displayedGapLimit) <= MAX_PLANAR_GAP_MM)}
							onClick={() => void onAction({ kind: "cad-occt-gaps", identity, maxGapMm: Number(displayedGapLimit) })}>Measure planar gaps</button>
					</div>}
				</>}
			</>}
			{method === "inspect" && native.gaps && <>
				<p role="status">{native.gaps.count} planar gap candidates within {native.gaps.maxGapMm} mm. Showing up to 24.</p>
				<Problems problems={native.gaps.problems} locate={onLocate} />
			</>}
			{!native.available && <p>Native OCCT diagnostics require the local CAD runtime.</p>}
			{result && <>
				<p role="status">OCCT {result.kernelVersion} · Standard {result.standard ? "passed" : "failed"} · Exact {result.exact ? "passed" : "failed"} · Coverage {result.complete ? "complete" : "incomplete"}.</p>
				<p>{result.message} Small edges ≤ {result.smallFeatureMm} mm and faces ≤ {Number((result.smallFeatureMm ** 2).toPrecision(6))} mm².</p>
				<Problems problems={result.problems} locate={onLocate} />
				{method === "heal" && <button type="button" disabled={busy || !result.canHeal} onClick={() => void onAction({
					kind: "cad-occt-stage-healing", identity, bodyIndex: result.bodyIndex, evidenceId: result.evidenceId,
				})}>Review pcurve repair plan</button>}
				{method === "heal" && native.canUseProtectedHealing && <ProtectedHealingEditor key={result.evidenceId} identity={identity}
					inspection={result} disabled={!!busy} onStage={action => void onAction(action)} />}
			</>}
			{method === "heal" && <p>Review the repair plan before creating a separate candidate. The native checks verify the original geometry and selected tolerances.</p>}
		</>}
	</section>;
}
