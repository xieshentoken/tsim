import type { CandidateResult } from "../../../collaboration/contracts.ts";
import type { Difference } from "../../../collaboration/validation/contracts.ts";

type CadProposal = Extract<CandidateResult["proposal"], { kind: "cad" }>["cad"];
export type CadRevisionEvidence = Extract<Difference, { kind: "cadRevision" }>;

const geometryNumber = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 8 });
const percentage = new Intl.NumberFormat(undefined, { style: "percent", maximumSignificantDigits: 4 });

export function CadProposalView({ cad, saved }: { cad: CadProposal; saved: boolean }) {
	return <section aria-label="Requested CAD change">
		<h4>{cad.kind === "axisPlaneSplit" ? "Local plane split" : cad.browserJob ? "Browser STEP receipt" :
			cad.automatic ? "Automatic STEP receipt" : "STEP download manifest"}</h4>
		{cad.kind === "axisPlaneSplit" ? <>
			<dl className="handoff-values">
				<div><dt>Cut plane</dt><dd>{cad.axis.toUpperCase()} = {cad.positionMm} mm</dd></div>
				<div><dt>Body indices</dt><dd>{cad.bodyIndices?.join(", ") ?? "All intersecting bodies"}</dd></div>
			</dl>
			<p className="muted small">ThermalSim checks a flat cut in the original STEP and saves a separate revision if it passes. This action does not create holes or edit curved features.</p>
		</> : <>
			<dl className="handoff-values">
				<div><dt>File</dt><dd>{cad.fileName}</dd></div>
				<div><dt>Size</dt><dd>{cad.sizeBytes.toLocaleString()} bytes</dd></div>
				<div><dt>SHA-256</dt><dd><code>{cad.sha256}</code></dd></div>
				{cad.automatic && <>
					<div><dt>Original size</dt><dd>{cad.automatic.sourceSizeBytes.toLocaleString()} bytes</dd></div>
					<div><dt>Original SHA-256</dt><dd><code>{cad.automatic.sourceSha256}</code></dd></div>
				</>}
			</dl>
			{!saved && <p className="muted small">{cad.browserJob
			? "Choose project import for the full STEP, or validate it for the rectangular solid mapping workflow."
				: cad.automatic
					? "Validate and save to inspect the received STEP and prepare it for mapping. If validation cannot finish, retry here or ask ChatGPT for a STEP download and a manual import manifest."
					: "Download this STEP file from your signed-in ChatGPT conversation, then select it here. ThermalSim checks the STEP format, size and SHA-256 before inspecting the geometry."}</p>}
		</>}
	</section>;
}

export function CadRevisionView({ revision, automatic }: { revision: CadRevisionEvidence; automatic: boolean }) {
	return <li>
		<strong>Inspected STEP revision</strong>
		<dl className="handoff-values">
			<div><dt>Saved file</dt><dd>{revision.file}</dd></div>
			<div><dt>Origin</dt><dd>{revision.source === "downloadedStep" ? automatic ? "Received from ChatGPT" : "Manually imported download" : "Local plane split"}</dd></div>
			<div><dt>Size</dt><dd>{revision.sizeBytes.toLocaleString()} bytes</dd></div>
			<div><dt>SHA-256</dt><dd><code>{revision.sha256}</code></dd></div>
			<div><dt>Units</dt><dd>{revision.units}</dd></div>
			<div><dt>Overlap check</dt><dd>Complete · {revision.testedPairs} {revision.testedPairs === 1 ? "pair" : "pairs"} tested</dd></div>
			<div><dt>Solid bodies</dt><dd>{revision.sourceBodyCount === undefined ? revision.bodies.length : `${revision.sourceBodyCount} before → ${revision.bodies.length} after`}</dd></div>
			{revision.sourceSha256 && <div><dt>Original SHA-256</dt><dd><code>{revision.sourceSha256}</code></dd></div>}
			{revision.volumeRelativeDifference !== undefined && <div><dt>Total volume difference</dt><dd>{percentage.format(revision.volumeRelativeDifference)}</dd></div>}
		</dl>
		<details className="handoff-disclosure">
			<summary>Inspected bodies ({revision.bodies.length})</summary>
			<ul className="handoff-items">{revision.bodies.map(body => <li key={body.cadName}>
				<strong>{body.cadName}</strong>
				<dl className="handoff-values">
					<div><dt>Bounds (X, Y, Z)</dt><dd>{body.minMm.map(value => geometryNumber.format(value)).join(", ")} to {body.maxMm.map(value => geometryNumber.format(value)).join(", ")} mm</dd></div>
					<div><dt>Dimensions (X × Y × Z)</dt><dd>{body.maxMm.map((value, axis) => geometryNumber.format(value - body.minMm[axis])).join(" × ")} mm</dd></div>
					<div><dt>Signed volume</dt><dd>{geometryNumber.format(body.volumeMm3)} mm³</dd></div>
					<div><dt>Thinnest measured extent</dt><dd>{geometryNumber.format(body.thinnestMm)} mm</dd></div>
					<div><dt>Shape</dt><dd>{body.boxShaped ? "Box" : "Non-box geometry"}</dd></div>
				</dl>
			</li>)}</ul>
		</details>
		<p className="muted small">This workflow maps axis-aligned solid boxes, fixed-temperature faces, optional heat sources and perfect thermal contacts. Mesh and resource checks still run during simulation review.</p>
	</li>;
}
