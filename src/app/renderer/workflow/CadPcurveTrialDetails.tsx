import type { CadPcurveTrialReceipt } from "../../shared/cad-pcurve-trial.ts";

const microns = (mm: number) => `${Number((mm * 1000).toPrecision(6))} µm`;

export function CadPcurveTrialDetails({ receipt }: { receipt: CadPcurveTrialReceipt }) {
	const { guard, authorization, trial, historicalProtections } = receipt;
	return <div className="simulation-workflow workflow-diagnostics">
		<div className="workflow-content">
			<strong>Parameter-curve exception trial</strong>
			<p>Body {guard.bodyIndex} · E{guard.edgeIndex} · {guard.faceIndices.map(face => `F${face}`).join(" / ")}</p>
			<p>Protected geometry includes the original 3D guide, supports, endpoints, tolerances, contacts and all other trims.</p>
			{trial.problem && <p role="status">{trial.problem}</p>}
			<ul>{trial.sides.map(side => <li key={side.faceIndex}>
				<strong>F{side.faceIndex}</strong> · {side.fit === "fitted" ? "Fit verified" : side.fit === "failed" ? "Fit failed" : "Fit pending or unavailable"}
				{side.beforeMm !== undefined && ` · source deviation ${microns(side.beforeMm)}`}
				{side.toleranceMm !== undefined && ` · native tolerance ${microns(side.toleranceMm)}`}
				{side.fitTargetMm !== undefined && ` · fit target ${microns(side.fitTargetMm)}`}
				{side.fittedMm !== undefined && ` · fitted deviation ${microns(side.fittedMm)}`}
				{side.readback && ` · STEP readback ${side.readback.passed ? "passed" : "failed"} (receiver tolerance ${microns(side.readback.receiverToleranceMm)})`}
				{side.problem && <div>{side.problem}</div>}
			</li>)}</ul>
			{trial.native && <p>Whole-solid native exact check {trial.native.exact ? "passed" : "failed"}
				{trial.native.failedFaceIndices.length > 0 && ` · ${trial.native.failedFaceIndices.map(index => `F${index}`).join(", ")}`}</p>}
			<details className="workflow-identity"><summary>Authorization and protection evidence</summary>
				<blockquote>{authorization.userQuote}</blockquote>
				<p>Boundary evidence {receipt.request.boundaryEvidenceId}</p>
				<p>Historical CAD reviews {historicalProtections.map(row => row.planId).join(", ")}</p>
				<code>{guard.sourceSha256}</code>
			</details>
		</div>
	</div>;
}
