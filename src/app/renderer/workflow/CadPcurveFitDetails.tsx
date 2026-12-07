import type { CadPcurveFitResult } from "../../shared/cad-pcurve-fit.ts";

const mm = (value: number) => `${Number(value.toPrecision(7))} mm`;
const check = (passed?: boolean) => passed === undefined ? "not reached" : passed ? "passed" : "failed";
const location = (witness: { parameter: number; pointMm: number[] }) =>
	`t=${Number(witness.parameter.toPrecision(9))} · XYZ ${witness.pointMm.map(value => Number(value.toPrecision(10))).join(", ")} mm`;

export function CadPcurveFitDetails({ result }: { result: CadPcurveFitResult }) {
	const { report, query, request } = result.receipt;
	return <div className="simulation-workflow workflow-diagnostics">
		<div className="workflow-content">
			<strong>Full-edge parameter-curve fit</strong>
			<p>Body {report.bodyIndex} · E{report.edgeIndex}{report.sourceStepEdgeEntity && ` · STEP #${report.sourceStepEdgeEntity}`} · {query.target.mode} target</p>
			<p>Default target = min(original edge tolerance, {mm(report.confusionMm)}) / {report.defaultDivisor}</p>
			<ul>{report.sides.map(side => {
				const best = side.best ?? side.rejectedBest;
				return <li key={side.faceIndex}>
				<strong>F{side.faceIndex}</strong> · {side.fit === "fitted" ? "Fit verified" : side.fit === "failed" ? "Fit failed" : "Fit not reached"}
				{side.targetMm !== undefined && <div>Target {mm(side.targetMm)} · original edge tolerance {mm(side.toleranceMm!)}</div>}
				{side.original && <div>Source deviation {mm(side.original.maxDeviationMm)}</div>}
				{best && <div>{side.best ? "Best measured deviation" : "Best rejected measurement"} {mm(best.maxDeviationMm)}
						<div>Worst point at {location(best)}</div>
					</div>}
				{side.problem && <div>{side.problem}</div>}
				{side.readback && <div>STEP trim readback {check(side.readback.passed)}
					{side.readback.residualMm !== null && ` · ${mm(side.readback.residualMm)}`}
					{side.readback.witness && <div>STEP worst point at {location(side.readback.witness)}</div>}</div>}
				</li>;
			})}</ul>
			<p>Whole-solid strict native check {check(report.native?.exact)}
				{!!report.native?.failedFaceIndices.length && ` · ${report.native.failedFaceIndices.map(face => `F${face}`).join(", ")}`}</p>
			<p>Whole-solid strict STEP readback {check(report.readback && report.readback.exact && report.readback.transportPassed)}
				{!!report.readback?.failedFaceIndices.length && ` · ${report.readback.failedFaceIndices.map(face => `F${face}`).join(", ")}`}</p>
			{report.readback?.transportIssues.map(issue => <div key={issue}>{issue}</div>)}
			{!!report.readback?.outsideTrimDriftCount && <p>{report.readback.outsideTrimDriftCount} untouched trim drift findings after STEP exchange</p>}
			{report.problem && <p role="status">{report.problem}</p>}
			<details className="workflow-identity"><summary>Fit evidence</summary>
				<p>Source STEP <code>{request.sourceSha256}</code></p>
				<p>Receipt <code>{result.receiptSha256}</code></p>
			</details>
		</div>
	</div>;
}
