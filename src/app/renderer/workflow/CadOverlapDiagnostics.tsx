import type { SceneFocus } from "../viewer/modelWindowFocus.ts";
import { canMeasureOverlapLocation, type CadOverlapAlertTarget, type CadOverlapDiagnostic, type CadOverlapMeasurement } from "../../shared/cad-preprocessing.ts";

const nativeLabels: Record<string,string> = {
	BOPAlgo_AlertTooSmallEdge: "Small edge",
	BOPAlgo_AlertAcquiredSelfIntersection: "Self-intersection during Boolean",
	BOPAlgo_AlertBadPositioning: "Positioning conflict",
	BOPAlgo_AlertFaceBuilderUnusedEdges: "Unused edges during face construction",
	BOPAlgo_AlertSolidBuilderUnusedFaces: "Unused faces during solid construction",
	ThermalSim_InvalidClippedEdge: "Invalid edge in local clip",
	ThermalSim_InvalidClippedFace: "Invalid face in local clip",
};

function Measurement({value,whole,alertCode,alertTarget,onLocate,onMeasure,disabled}:{
	value:CadOverlapMeasurement;whole:boolean;alertCode?:string;alertTarget?:CadOverlapAlertTarget;onLocate?(focus:SceneFocus):void;
	onMeasure?(target:CadOverlapAlertTarget):void;disabled?:boolean;
}) {
	const locate=(box:CadOverlapMeasurement["boundsMm"],suffix:string)=>onLocate?.({id:`overlap:${value.evidenceId}:${suffix}`,request:Date.now(),
		bounds:[box.min[0],box.max[0],box.min[1],box.max[1],box.min[2],box.max[2]],marker:true});
	const locateSource = (pointMm: [number, number, number], suffix: string) => onLocate?.({
		id: `overlap:${value.evidenceId}:${suffix}`, request: Date.now(), pointMm,
		bounds: [pointMm[0], pointMm[0], pointMm[1], pointMm[1], pointMm[2], pointMm[2]],
	});
	return <section aria-label={alertCode?"Native alert window measurement":whole?"Full pair overlap measurement":"Point window overlap measurement"}>
		<h5>{alertCode ? nativeLabels[alertCode] ?? alertCode : whole?"Full pair attempt":"Measured point · 0.5 mm diagnostic window"} · {value.status}</h5>
		{alertTarget&&<p>{alertTarget.scope === "whole" ? "Full pair" : "Point window"} native alert {alertTarget.index + 1}</p>}
		<p>{whole?"Full pair coverage":"Point window coverage"}: {value.complete?"complete":"incomplete"}</p>
		{value.volumeMm3!==undefined&&<p>{whole&&value.complete?"Measured overlap volume":"Partial measured overlap volume"}: {value.volumeMm3} mm³</p>}
		{value.independentCoverage&&<p>Independent volume coverage: {value.independentCoverage.passed?"passed":"unproved"} · {value.independentCoverage.method}</p>}
		{value.sourceControls&&<p>Source controls verified: {value.sourceControls.verified}/{value.sourceControls.total} · Failed cell checks: {value.sourceControls.failedCellChecks}</p>}
		{value.sourceBoundsMm?.map((box,i)=><p key={i}>Source instance {i+1} bounds: [{box.min.join(", ")}] – [{box.max.join(", ")}] mm</p>)}
		{value.measuredCells!==undefined&&<p>Measured cells: {value.measuredCells} · Unresolved cells: {value.unresolvedCells}</p>}
		<p>Measurement bounds minimum: {value.boundsMm.min.join(", ")} mm<br/>Measurement bounds maximum: {value.boundsMm.max.join(", ")} mm</p>
		{value.measuredBoundsMm?.map((box,i)=><button key={`measured-${i}`} disabled={!onLocate} onClick={()=>locate(box,`measured-${i}`)}>Locate measured piece {i+1}</button>)}
		{value.unresolvedBoundsMm?.map((box,i)=><button key={`pending-${i}`} disabled={!onLocate} onClick={()=>locate(box,`unresolved-${i}`)}>Locate unresolved cell {i+1}</button>)}
		{(value.measuredPieceCount??0)>8&&<p>Showing the first 8 of {value.measuredPieceCount} measured pieces. Read the saved receipt for the complete list.</p>}
		{(value.unresolvedCells??0)>8&&<p>Showing the first 8 of {value.unresolvedCells} unresolved cells. Read the saved receipt for the complete list.</p>}
		{!!value.blockers.length&&<ul>{value.blockers.map((reason,i)=><li key={i}>{reason}</li>)}</ul>}
		{value.nativeLocationsError && <p role="status">{value.nativeLocationsError}</p>}
		{!!value.nativeLocations?.items.length && <details>
			<summary>Native Boolean locations ({value.nativeLocations.total})</summary>
			<ul>{value.nativeLocations.items.map((row, i) => <li key={i}>
				<strong>{nativeLabels[row.code] ?? row.code}</strong> · {row.kind}
				<p>[{row.boundsMm.min.join(", ")}] – [{row.boundsMm.max.join(", ")}] mm</p>
				<p>{row.sourceEntities.length ? row.sourceEntities.map(entity =>
					`Source instance ${entity.bodyIndex}, ${row.kind} ${entity.index}`).join(" · ")
					: "The native report has no direct source entity mapping."}</p>
				<button disabled={!onLocate} onClick={() => locate(row.boundsMm, `native-${i}`)}>Locate native alert {i + 1}</button>
				{onMeasure && canMeasureOverlapLocation(row) && <button disabled={disabled} onClick={() =>
					onMeasure({ scope: whole ? "whole" : "pointWindow", evidenceId: value.evidenceId, index: i })}>
					Measure native alert {i + 1}
				</button>}
			</li>)}</ul>
			{value.nativeLocations.total > value.nativeLocations.items.length &&
				<p>Showing {value.nativeLocations.items.length} locations. Read the saved receipt for the full list.</p>}
		</details>}
		{value.sourceNeighborhoodError && <p role="status">Original source face search failed. {value.sourceNeighborhoodError}</p>}
		{value.sourceNeighborhood && <details>
			<summary>Original source faces and shared edges</summary>
			<p>Nearby trimmed surfaces and their exact STEP adjacency. Distances are measured from the window centre.</p>
			{value.sourceNeighborhood.sources.map(source => <section key={source.bodyIndex} aria-label={`Source instance ${source.bodyIndex} neighborhood`}>
				<h6>Source instance {source.bodyIndex}</h6>
				{source.partial && <p>Partial search result.</p>}
				{!source.faces.length && <p>No trimmed face found within the search radius.</p>}
				{source.faces.map(face => <p key={face.index}>
					<button disabled={!onLocate} onClick={() => locateSource(face.pointMm, `source-${source.bodyIndex}-face-${face.index}`)}>Locate source face {face.index}</button>
					{" · "}{Number(face.distanceMm.toPrecision(4))} mm
				</p>)}
				{source.sharedEdges.map(edge => <p key={edge.index}>
					<button disabled={!onLocate} onClick={() => locateSource(edge.pointMm, `source-${source.bodyIndex}-edge-${edge.index}`)}>Locate shared edge {edge.index}</button>
					{" · Faces "}{edge.faceIndices.join(" and ")}{" · "}{Number(edge.distanceMm.toPrecision(4))} mm
					{edge.matchingSplineRail && ` · Matching spline supports (${edge.matchingSplineRail} parameter direction)`}
					{edge.joinedSupportDeviationMm && ` · ${edge.joinedSupportScope === "complete-source-support" ? "Complete source support" : edge.joinedSupportScope === "first-source-span" ? "First source span" : "Joined support"} rounding bound ${Math.max(...edge.joinedSupportDeviationMm).toExponential(2)} mm`}
				</p>)}
			</section>)}
		</details>}
		<p>Repair eligible: {value.repairEligible?"yes":"no"}</p>
		<details><summary>Measurement receipt</summary><p>Evidence ID: <code>{value.evidenceId}</code></p><p>Receipt: <code>{value.evidenceFile}</code></p></details>
	</section>;
}

export function CadOverlapDiagnostics({diagnostic,onLocate,onMeasure,disabled}:{
	diagnostic:CadOverlapDiagnostic;onLocate?(focus:SceneFocus):void;onMeasure?(target:CadOverlapAlertTarget):void;disabled?:boolean;
}) {
	return <section aria-label="Saved overlap diagnostics">
		<h4>Source-bound overlap diagnostics</h4>
		<p>Native source instances: {diagnostic.bodyIndices.join(" ↔ ")} · {diagnostic.createdAt}</p>
		<Measurement value={diagnostic.whole} whole onLocate={onLocate} onMeasure={onMeasure} disabled={disabled}/>
		{diagnostic.pointWindowError&&<p role="status">Point window diagnostic failed: {diagnostic.pointWindowError}</p>}
		{diagnostic.pointWindow&&<Measurement value={diagnostic.pointWindow} whole={false} onLocate={onLocate} onMeasure={onMeasure} disabled={disabled}/>}
		{diagnostic.alertWindow&&<Measurement value={diagnostic.alertWindow.measurement} whole={false} alertCode={diagnostic.alertWindow.code} alertTarget={diagnostic.alertWindow.target} onLocate={onLocate}/>}
		<p>A partial volume reports only measured cells or a finite window. Unresolved regions remain unknown. Connected repair components and preserved positive air gaps require separate verification.</p>
		<p>This diagnostic does not generate or adopt a repair. Candidate generation still requires supported measured parameters, user confirmation and all existing protection checks.</p>
	</section>;
}
