import type { OpenFoamDiagnosis } from "../../../engine/foam/failure-diagnosis.ts";
import type { SolverPrecheckResult } from "../../../engine/solver-precheck.ts";

export function SolverCaseReview({ check, diagnosis, disabled, checking, diagnosing, onCheck, onDiagnose }: {
	check?: SolverPrecheckResult;
	diagnosis?: OpenFoamDiagnosis;
	disabled: boolean;
	checking: boolean;
	diagnosing: boolean;
	onCheck?: () => void;
	onDiagnose?: () => void;
}) {
	if (!onCheck && !onDiagnose && !check && !diagnosis) return null;
	return <section className="workflow-receipt" aria-label="Solver checks and diagnostics">
		{(onCheck || check) && <section aria-label="Solver precheck">
			{(checking || check) && <p role="status"><strong>{checking ? "Checking solver inputs…" : !check?.applicable ? "OpenFOAM precheck unavailable for this Case" :
				check.passed ? "Solver precheck passed" : "Solver precheck blocked"}</strong></p>}
			{check?.applicable && <p>{check.effectiveCores} {check.effectiveCores === 1 ? "process" : "processes"} · {check.caseDir}</p>}
			{!!check?.issues.length && <ul>{check.issues.map((issue, index) => <li key={index}>
				<strong>{issue.message}</strong> <small>({issue.severity})</small>
				<SolverLocation region={issue.region} file={issue.file} patch={issue.patch} />
				<p>{issue.evidence}</p><p>{issue.recommendation}</p>
			</li>)}</ul>}
			{onCheck && <button type="button" disabled={disabled} onClick={onCheck}>{check ? "Recheck solver inputs" : "Check solver inputs"}</button>}
		</section>}
		{(onDiagnose || diagnosis) && <section aria-label="OpenFOAM failure diagnosis">
			{onDiagnose && <button type="button" disabled={disabled} onClick={onDiagnose}>{diagnosing ? "Reading failure evidence…" : "Diagnose solver failure"}</button>}
			{diagnosis && <>
				<p role="status"><strong>Solver diagnosis</strong> · {diagnosis.stage}</p>
				{diagnosis.source?.caseName && <p>Case <code>{diagnosis.source.caseName}</code></p>}
				{!!diagnosis.findings.length && <ul>{diagnosis.findings.map((finding, index) => <li key={index}>
					<strong>{finding.summary}</strong> <small>({finding.certainty})</small>
					<SolverLocation region={finding.region} file={finding.file} patch={finding.patch} />
					{finding.candidates.map((action, i) => <p key={i}>{action.instruction}</p>)}
					{diagnosis.evidence.filter(item => finding.evidenceIds.includes(item.id)).map(item => <details key={item.id}>
						<summary>{item.file} · {item.byteOffset ? `excerpt near byte ${item.byteOffset.toLocaleString()}` : `from line ${item.lineOffset + 1}`}</summary>
						<pre className="solver-log-excerpt">{item.lines.join("\n")}</pre>
					</details>)}
				</li>)}</ul>}
				{diagnosis.limitations.map(text => <p key={text} className="small muted">{text}</p>)}
			</>}
		</section>}
	</section>;
}

function SolverLocation({ file, region, patch }: { file?: string; region?: string; patch?: string }) {
	const location = [region && `Region ${region}`, patch && `Patch ${patch}`].filter(Boolean).join(" · ");
	return location || file ? <p>{location}{location && file && " · "}{file && <code>{file}</code>}</p> : null;
}
