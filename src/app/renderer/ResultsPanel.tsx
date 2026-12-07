import { useState } from "react";
import type { MetricValue, RunStatus, VerificationCheck } from "../../engine/types.ts";
import type { Study } from "../../engine/study.ts";
import type { RunContext } from "./workspace/runResults.ts";
import { duration } from "./MeshChoiceCard.tsx";
import { StudyTable } from "./StudyTable.tsx";
import { Icon, type IconName } from "./ui/Icon.tsx";
import type { ReviewGridCheckpoint } from "../shared/review-grid-checkpoint.ts";
import { ReviewGridCheckpointSummary } from "./workspace/ReviewGridCheckpointSummary.tsx";

const LABEL = { pass: "Pass", warning: "Note", fail: "Fail", notApplicable: "N/A" } as const;
const METRIC_NAMES: Record<string, string> = {
	maxTemperature: "Hottest point", averageTemperature: "Average temperature", thermalResistance: "Thermal resistance",
	heatTransferCoefficient: "Heat transfer coefficient", nusseltNumber: "Nusselt number", pressureDrop: "Pressure drop",
	outletTemperature: "Outlet temperature", effectiveConductivity: "Effective conductivity", heatedSurfaceTemperature: "Heated surface",
	surfaceTemperatureSpread: "Temperature spread", coolantTemperatureRise: "Coolant temperature rise",
	junctionToCaseResistance: "Junction-to-case resistance", timResistance: "TIM resistance",
	bondLineThickness: "Bond-line thickness (BLT)", warpage: "Warpage", vonMisesStress: "von Mises stress", interfaceStress: "Interface stress",
};
type Tab = "overview" | "checks" | "study";

function Metric({ name, value, unit, icon, detail }: { name: string; value: number; unit?: string; icon: IconName; detail?: string }) {
	return <div className="metric-summary" title={detail ?? (String(value) + (unit ? " " + unit : ""))}>
		<Icon name={icon} size={23} /><div><div className="metric-name">{name}</div><div className="metric-value">{value.toLocaleString(undefined, { maximumSignificantDigits: 7 })}{unit && <span className="metric-unit"> {unit}</span>}</div></div>
	</div>;
}

export function ResultsPanel({ run, context, checks, metrics, study, checkpoint, onOpenRunView }: {
	run?: RunStatus; context?: RunContext; checks: VerificationCheck[]; metrics: MetricValue[]; study?: Study;
	checkpoint?: ReviewGridCheckpoint;
	onOpenRunView?: () => void;
}) {
	const [tab, setTab] = useState<Tab>("overview");
	const active = tab === "study" && !study ? "overview" : tab;
	const failed = checks.filter((check) => check.status === "fail").length;
	const notes = checks.filter((check) => check.status === "warning").length;
	const passed = checks.filter((check) => check.status === "pass").length;
	const hot = metrics.find((metric) => metric.metric === "heatedSurfaceTemperature" && metric.where?.startsWith("maximum"))
		?? metrics.filter((metric) => metric.metric === "maxTemperature").reduce<MetricValue | undefined>((maximum, metric) => !maximum || metric.value > maximum.value ? metric : maximum, undefined);
	const pressure = metrics.find((metric) => metric.metric === "pressureDrop");
	const mechanical = metrics.find((metric) => metric.metric === "warpage");
	const secondary = pressure ?? mechanical ?? metrics.find((metric) => metric.metric === "thermalResistance");
	const checkTitle = failed ? failed + " check" + (failed === 1 ? "" : "s") + " failed" : notes ? "Review verification notes" : passed ? passed + " checks passed" : checks.length ? "No applicable checks" : "Not checked";
	const tabs: Tab[] = ["overview", "checks", ...(study ? ["study" as const] : [])];
	const chooseTab = (next: Tab) => { setTab(next); };
	const tabButton = (name: Tab, label: string, disabled = false) => <button key={name} id={"results-tab-" + name} role="tab"
		aria-controls={"results-panel-" + name} aria-selected={active === name} tabIndex={active === name ? 0 : -1}
		disabled={disabled} onClick={() => chooseTab(name)}
		onKeyDown={(event) => {
			if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
			event.preventDefault();
			const index = tabs.indexOf(active);
			const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1)! : tabs[(index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length];
			chooseTab(next);
			document.getElementById("results-tab-" + next)?.focus();
		}}>{label}{name === "checks" && checks.length > 0 && <span className={"tab-count" + (failed ? " has-failures" : "")}>{checks.length}</span>}</button>;

	return <section className="results" aria-label="Simulation results">
		<h2 className="sr-only">Simulation results</h2>
		{checkpoint && <ReviewGridCheckpointSummary checkpoint={checkpoint} />}
		<div className="result-tabs" role="tablist" aria-label="Result views">
			{tabButton("overview", "Overview")}{tabButton("checks", "Checks")}{tabButton("study", "Study", !study)}
		</div>
		{onOpenRunView && context && <div className="result-preview-context">
			<span title={context.runId}>Results for {context.title}</span>
			<button className="link" onClick={onOpenRunView}>Open run view</button>
		</div>}
		{failed > 0 && <div className="verification-alert" role="alert"><Icon name="warning" size={17} /><span>Some checks failed. These results need review before use.</span><button className="link" onClick={() => chooseTab("checks")}>Review checks</button></div>}
		<div className="result-body">
			<div role="tabpanel" id="results-panel-overview" aria-labelledby="results-tab-overview" hidden={active !== "overview"}>
				{!checkpoint && !run && !metrics.length && !study && <div className="results-empty"><Icon name="activity" size={26} /><div><h3>Your results, in context</h3><p>Open a saved run from Project &amp; results, or run a simulation to see its numbers and checks.</p></div></div>}
				{(metrics.length > 0 || run) && <div className="metrics-overview">
					{hot && <Metric name={hot.metric === "heatedSurfaceTemperature" ? "Hottest surface" : "Hottest point"} value={hot.value} unit={hot.unit} icon="temperature" detail={hot.where} />}
					{secondary && <Metric name={METRIC_NAMES[secondary.metric] ?? secondary.metric} value={secondary.value} unit={secondary.unit} icon={secondary === pressure ? "pressure" : "activity"} detail={secondary.where} />}
					{context?.cells !== undefined && context.runId === run?.runId
						? <Metric name="Mesh cells" value={context.cells} icon="cube" />
						: run && <Metric name={run.transient ? "Time steps" : "Iterations"} value={run.iteration} icon="activity" />}
					<button className={"verification-summary " + (failed ? "is-failed" : notes ? "has-notes" : passed ? "is-passed" : "is-unchecked")}
						onClick={() => chooseTab("checks")}><Icon name={failed || notes ? "warning" : passed ? "check" : "activity"} /><span>{checkTitle}</span><Icon name="chevron" size={15} /></button>
				</div>}
				{run && <div className="run-details">
					<strong>Run details</strong><span className={"state-" + run.state}>Status: {run.state}</span><span>{run.transient ? `${run.transient.timeS} / ${run.transient.endTimeS} s · ${run.iteration.toLocaleString()} time steps` : `Iterations: ${run.iteration.toLocaleString()}`}</span>
					{run.cores && <span>{run.cores} core{run.cores === 1 ? "" : "s"}</span>}
					{run.secondsPerIteration !== undefined && <span>{run.secondsPerIteration} s / iteration</span>}
					{run.remainingMinutes && <span>Estimated remaining: {duration(run.remainingMinutes[0])}–{duration(run.remainingMinutes[1])}</span>}
					{context && <span className="result-source" title={context.title}>Results: {context.title}</span>}
				</div>}
				{metrics.length > 0 && <details className="all-metrics"><summary>All result metrics <span className="muted">({metrics.length})</span></summary>
					<div className="table-scroll"><table className="metrics"><thead><tr><th>Metric</th><th>Value</th><th>Location</th></tr></thead><tbody>
						{metrics.map((metric, index) => <tr key={index}><td>{METRIC_NAMES[metric.metric] ?? metric.metric}</td><td className="num">{metric.value} <span className="metric-table-unit">{metric.unit}</span></td><td className="where">{metric.where}</td></tr>)}
					</tbody></table></div>
				</details>}
				{study && <button className="link open-study" onClick={() => chooseTab("study")}>View study: {study.title}<Icon name="chevron" size={14} /></button>}
			</div>
			<div role="tabpanel" id="results-panel-checks" aria-labelledby="results-tab-checks" hidden={active !== "checks"}>
				<div className="checks-heading"><h3>Verification</h3><span className="muted small">{passed} passed · {notes} notes · {failed} failed</span></div>
				{!checks.length && <p className="muted">Verification has not been reported for this result. A converged solver is not itself a verification result.</p>}
				<ul className="checks">{checks.map((check) => <li key={check.name}><span className={"badge badge-" + check.status}>{LABEL[check.status]}</span><div><strong>{check.name}</strong><div className="check-detail">{check.detail}</div></div></li>)}</ul>
			</div>
			{study && <div role="tabpanel" id="results-panel-study" aria-labelledby="results-tab-study" hidden={active !== "study"}><StudyTable study={study} /></div>}
		</div>
	</section>;
}
