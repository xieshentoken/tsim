import type { CadRepairTriage, CadTriageFinding, CadTriageStage } from "../../shared/cad-repair-triage.ts";
import type { LocateMeshSite } from "./CaseMeshEvidence.tsx";
import { CadSupportWitness } from "./CadSupportWitness.tsx";

const mm = (value: number) => `${Number(value.toPrecision(8))} mm`;
const xyz = (values: number[]) => values.map(v => Number(v.toPrecision(10))).join(", ");

function Finding({ row, onLocate }: { row: CadTriageFinding; onLocate?:LocateMeshSite }) {
	const entity = row.edgeIndex !== undefined ? `Edge ${row.edgeIndex}` : row.vertexIndex !== undefined
		? `Vertex ${row.vertexIndex}` : "Face";
	const reference = row.faceIndices?.length ? ` · faces ${row.faceIndices.join(", ")}` : "";
	const exchanged = row.receiverEdgeIndex === undefined ? "" : ` · readback edge ${row.receiverEdgeIndex}`;
	return <li>
		{entity}{reference}{exchanged}{row.approvedTrim && " · approved trim"}
		{row.observedDeviationMm !== undefined && ` · deviation ${mm(row.observedDeviationMm)}`}
		{row.originalToleranceMm !== undefined && ` · original tolerance ${mm(row.originalToleranceMm)}`}
		{row.stagedToleranceMm !== undefined && ` · staged tolerance ${mm(row.stagedToleranceMm)}`}
		{row.receiverToleranceMm !== undefined && ` · readback tolerance ${mm(row.receiverToleranceMm)}`}
		{row.witnessMm && <div>Witness XYZ {xyz(row.witnessMm)} mm</div>}
		<CadSupportWitness evidence={row.analyticSupport} id={`support-${row.bodyIndex}-${row.faceIndices?.[0]}-${row.edgeIndex}`} onLocate={onLocate}/>
		{row.anchorPointsMm && <div>Readback anchors XYZ {row.anchorPointsMm.map(xyz).join(" to ")} mm</div>}
		{!row.witnessMm && !row.anchorPointsMm && row.boundsMm &&
			<div>Bounds XYZ {xyz(row.boundsMm.slice(0, 3))} to {xyz(row.boundsMm.slice(3))} mm</div>}
		{row.statuses?.length ? <small>{row.statuses.join(" · ")}</small> : null}
	</li>;
}

function Stage({ label, phase, onLocate }: { label: string; phase: CadTriageStage; onLocate?:LocateMeshSite }) {
	return <section aria-label={label}>
		<h4>{label}</h4>
		{phase.reason && <p>{phase.reason}</p>}
		{phase.evidence && <p>Evidence <code>{phase.evidence.id}</code></p>}
		{phase.uncheckedOccurrences !== undefined && phase.uncheckedOccurrences > 0 &&
			<p>{phase.uncheckedOccurrences} instances outside the recorded coverage</p>}
		{phase.occurrences?.map(body => <details key={body.bodyIndex}>
			<summary>{body.cadName ?? "CAD instance"} · index {body.bodyIndex}
				{body.exact !== undefined && ` · exact check ${body.exact ? "passed" : "failed"}`}</summary>
			{body.instancePath && <p>{body.instancePath.join(" / ")}</p>}
			<p>{[
				body.standard !== undefined && `Ordinary check ${body.standard ? "passed" : "failed"}`,
				body.failedFacesObserved !== undefined && `${body.failedFacesObserved} affected faces observed`,
				body.failedEdgesObserved !== undefined && `${body.failedEdgesObserved} affected edges observed`,
				body.relationsScanned !== undefined && `${body.relationsScanned} relations checked`,
				body.maxMeasuredDeviationMm !== undefined && `Largest recorded deviation ${mm(body.maxMeasuredDeviationMm)}`,
			].filter(Boolean).join(" · ")}</p>
			{body.failedFaceIndices?.length ? <p>Affected faces {body.failedFaceIndices.join(", ")}</p> : null}
			{body.approvedTrimReadback && <p>{body.approvedTrimReadback.passed} of {body.approvedTrimReadback.approved} approved trims passed STEP readback
				{body.approvedTrimReadback.checked < body.approvedTrimReadback.approved &&
					` · ${body.approvedTrimReadback.checked} measured`}</p>}
			{body.coverageComplete !== true && <p>{body.coverageReasons?.length ?
				body.coverageReasons.join(" · ") : "Coverage could not be determined."}</p>}
			<ul>{body.findings.map((row, i) => <Finding key={i} row={row} onLocate={onLocate} />)}</ul>
			{body.omittedFindings > 0 && <p>Showing {body.findings.length} of {body.reportedFindings} recorded findings.</p>}
		</details>)}
	</section>;
}

export function CadRepairTriageDetails({ report, onLocate }: { report: CadRepairTriage; onLocate?:LocateMeshSite }) {
	const partition = report.partition.partition;
	const baseline = report.exchange.noEditBaseline;
	const volumeDifferences = partition?.issues.flatMap(issue => issue.relativeDifference ?? []) ?? [];
	return <>
		<p>Workflow revision {report.workflowRevision} · source <code>{report.sourceSha256}</code></p>
		<Stage label="Original CAD" phase={report.original} onLocate={onLocate}/>
		<Stage label="Default STEP exchange for this attempt" phase={report.exchange} />
		{baseline ? <details>
			<summary>No-edit STEP comparison</summary>
			{baseline.bodies.map(body => <div key={body.bodyIndex}>
				<p>Instance {body.bodyIndex} · {body.status === "compared" ?
					`readback exact check ${body.readback.exact ? "passed" : "failed"} · ${body.readback.failedFacesObserved} affected faces observed`
					: body.reason}</p>
				{body.status === "compared" && <>
					{!body.readback.coverage.complete && <p>Readback coverage · {body.readback.coverage.reasons.join(" · ")}</p>}
					<ul>{body.worstReadbackEdges.slice(0, 4).map((edge, i) => <li key={i}>
						Readback face {edge.readbackFaceIndex} · edge {edge.readbackEdgeIndex}
						{ ` · deviation ${mm(edge.maxDeviationMm)} · readback tolerance ${mm(edge.toleranceMm)}` }
						<div>Witness XYZ {xyz(edge.pointMm)} mm</div>
					</li>)}</ul>
					{body.worstReadbackEdges.length > 4 && <p>Showing 4 of {body.worstReadbackEdges.length} recorded witnesses.</p>}
				</>}
			</div>)}
		</details> : <p>No no-edit STEP comparison is linked to this review.</p>}
		<Stage label="Partition" phase={report.partition} />
		{partition && <details>
			<summary>{partition.issueCount} partition findings</summary>
			<p>OpenCASCADE default volume integration</p>
			{volumeDifferences.length > 0 && <p>Largest recorded relative volume difference {Math.max(...volumeDifferences)}</p>}
			<p>{Object.entries(partition.categoryCounts).map(([kind, count]) => `${count} ${kind.replaceAll("-", " ")}`).join(" · ")}</p>
			<ul>{partition.issues.slice(0, 8).map((issue, i) => <li key={i}>
				{issue.kind.replaceAll("-", " ")}{issue.sourceName && ` · ${issue.sourceName}`}
				{issue.sourceIndex !== undefined && ` · index ${issue.sourceIndex}`}
				{issue.fragmentTag !== undefined && ` · fragment ${issue.fragmentTag}`}
				{issue.fragmentVolumeMm3 !== undefined && ` · fragment volume ${issue.fragmentVolumeMm3} mm³`}
				{issue.ownerCount !== undefined && ` · ${issue.ownerCount} candidate owners`}
				{issue.owners?.length ? <div>Showing {issue.owners.length} of {issue.ownerCount} owners · {issue.owners.map(owner =>
					owner.sourceName ?? owner.region ?? "Unknown instance").join(", ")}</div> : null}
				{issue.sourceVolumeMm3 !== undefined && ` · source ${issue.sourceVolumeMm3} mm³`}
				{issue.partitionVolumeMm3 !== undefined && ` · fragment volume ${issue.partitionVolumeMm3} mm³`}
				{issue.relativeDifference !== undefined && ` · relative difference ${issue.relativeDifference}`}
				{issue.relativeTolerance !== undefined && ` · relative limit ${issue.relativeTolerance}`}
			</li>)}</ul>
			{partition.issueCount > 8 && <p>Showing {Math.min(8, partition.issues.length)} of {partition.issueCount} recorded findings.</p>}
			{partition.unmeasured.map((item, i) => <div key={i}>
				<p>{item.check} · {item.reason} · {item.count} unevaluated</p>
				{item.samples.length > 0 && <p>Examples · {item.samples.map(sample =>
					sample.sourceName ?? sample.region ?? (sample.fragmentTag === undefined ? "Unknown instance" : `fragment ${sample.fragmentTag}`)).join(", ")}</p>}
				{item.omittedSampleCount > 0 && <p>{item.omittedSampleCount} examples unavailable</p>}
			</div>)}
		</details>}
		{report.publication === false && <p>No STEP candidate was published.</p>}
	</>;
}
