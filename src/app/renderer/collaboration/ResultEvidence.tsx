import type { CandidateResult } from "../../../collaboration/contracts.ts";
import type { Difference, ValidationResult } from "../../../collaboration/validation/contracts.ts";
import { CadProposalView, CadRevisionView } from "./CadEvidence.tsx";
import { Constants, settingLabel, settingValue } from "./SharedSnapshot.tsx";

const severityLabel = {
	conflict: "Conflict",
	error: "Needs changes",
	warning: "Review",
} as const;

function Change({ change, automaticStep }: { change: Difference; automaticStep: boolean }) {
	if (change.kind === "cadRevision") return <CadRevisionView revision={change} automatic={automaticStep} />;
	if (change.kind === "materialConstants") {
		return <li>
			<strong>Thermal constants · {change.slotId}</strong>
			<div className="handoff-before-after">
				<div><span className="muted small">Before</span><Constants values={change.before} /></div>
				<div><span className="muted small">Proposed</span><Constants values={change.after} /></div>
			</div>
		</li>;
	}
	const label = change.kind === "heatSourcePower" ? `Heat source ${change.heatSourceId} · power`
		: change.kind === "boundaryTemperature" ? `${change.condition === "inlet" ? "Inlet" : "Fixed temperature"} ${change.boundaryId} · temperature`
			: `Material slot ${change.slotId}`;
	const unit = change.kind === "materialSlot" ? "" : ` ${change.unit}`;
	return <li>
		<strong>{label}</strong>
		<div className="handoff-before-after">
			<div><span className="muted small">Before</span><div>{change.before}{unit}</div></div>
			<div><span className="muted small">Proposed</span><div>{change.after}{unit}</div></div>
		</div>
	</li>;
}

function CandidateExplanation({ proposal }: { proposal: CandidateResult["proposal"] }) {
	return <>
		<pre className="handoff-text">{proposal.markdown}</pre>
		{proposal.evidence.length > 0 && <>
			<h4>Reported sources</h4>
			<ul className="handoff-items">{proposal.evidence.map((item, index) => <li key={index}>
				<strong>{item.title}</strong> <span className="muted small">· {item.source.replaceAll("_", " ")}</span>
				<div className="muted small">{item.locator.kind === "url" ? item.locator.url : [
					item.locator.referenceId, item.locator.page ? `page ${item.locator.page}` : undefined, item.locator.location,
				].filter(Boolean).join(" · ")}</div>
			</li>)}</ul>
		</>}
		{proposal.assumptions.length > 0 && <>
			<h4>Reported assumptions</h4>
			<ul>{proposal.assumptions.map((item, index) => <li key={index}>{item}</li>)}</ul>
		</>}
		{proposal.unresolvedIssues.length > 0 && <>
			<h4>Unresolved questions</h4>
			<ul>{proposal.unresolvedIssues.map((item, index) => <li key={index}>{item}</li>)}</ul>
		</>}
	</>;
}

function CandidateParameters({ proposal, saved }: { proposal: CandidateResult["proposal"]; saved: boolean }) {
	if (proposal.kind === "note") return null;
	if (proposal.kind === "cad") return <CadProposalView cad={proposal.cad} saved={saved} />;
	return <details className="handoff-disclosure">
		<summary>Submitted parameters</summary>
		{proposal.kind === "setup" ? <dl className="handoff-values">
			{proposal.changes.map((change, index) => <div key={index}><dt>{settingLabel(change)}</dt><dd>{settingValue(change)}</dd></div>)}
		</dl> : <ul className="handoff-items">
			{proposal.materials.map((material, index) => <li key={index}>
				<strong>{material.gradeOrSample}</strong> <code>{material.slotId}</code>
				<Constants values={material} />
				{material.conditions.temperatureC && <div className="muted small">Temperature range: {material.conditions.temperatureC.join(" to ")} °C</div>}
				{material.conditions.pressurePa && <div className="muted small">Absolute pressure range: {material.conditions.pressurePa.join(" to ")} Pa</div>}
				{material.conditions.composition && <div className="muted small">Composition: {material.conditions.composition}</div>}
				{material.evidenceIds.length > 0 && <div className="muted small">Evidence: {material.evidenceIds.join(", ")}</div>}
			</li>)}
		</ul>}
	</details>;
}

export function ResultEvidence({ candidate, artifact }: { candidate: CandidateResult; artifact?: ValidationResult }) {
	const report = artifact?.validation;
	const proposal = candidate.proposal;
	const automaticStep = proposal.kind === "cad" && proposal.cad.kind === "downloadedStep" && !!(proposal.cad.automatic || proposal.cad.browserJob);
	return <>
		{report && <>
			<h4>Proposed changes</h4>
			{report.changes.length > 0 ? <ul className="handoff-items">
				{report.changes.map((change, index) => <Change key={index} change={change} automaticStep={automaticStep} />)}
			</ul> : <p className="muted small">No changes available to adopt.</p>}
			{report.issues.length > 0 && <>
				<h4>Validation findings</h4>
				<ul className="handoff-items">{report.issues.map((issue, index) => <li key={index}>
					<strong className={issue.severity === "warning" ? "handoff-warning" : "warn"}>{severityLabel[issue.severity]}</strong>
					{" · "}{issue.message}<div className="muted small">{issue.field}</div>
				</li>)}</ul>
			</>}
		</>}
		<CandidateParameters proposal={proposal} saved={!!artifact} />
		<details className="handoff-disclosure">
			<summary>{artifact ? "Saved explanation (explanation.md)" : "Submitted explanation"}</summary>
			{artifact ? <pre className="handoff-text">{artifact.explanationMarkdown}</pre> : <CandidateExplanation proposal={candidate.proposal} />}
		</details>
		{artifact && <details className="handoff-disclosure">
			<summary>Saved manifest (manifest.json)</summary>
			<pre className="handoff-text">{JSON.stringify(artifact.manifest, null, 2)}</pre>
		</details>}
	</>;
}
