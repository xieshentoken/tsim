import { PARENT_CAD_CLASSIFICATION_METHOD } from "../../shared/candidate-native-metrics.ts";
import type { CandidateMeshReview } from "../../shared/candidate-mesh.ts";

const value=(number:number|undefined)=>number===undefined?"Not measured":Number(number.toPrecision(7)).toLocaleString("en-US",{maximumSignificantDigits:7});

export function CandidateGeometryMetrics({review}:{review:CandidateMeshReview}) {
	const grid=review.geometryEvidence,native=review.nativeMetrics;
	const parentClassification=native?.classificationMethod===PARENT_CAD_CLASSIFICATION_METHOD;
	const childAudit=native?.childOwnershipAudit;
	return <section aria-label="Candidate measurement scopes">
		{grid&&<>
			<h4>CAD sampling grid</h4>
			<p>Scope: {typeof grid.scope==="string"?grid.scope:"source sampling/material grid"}. Sampling labels, connectivity and volume error describe this grid; they are not measurements of the final adaptive native mesh.</p>
			<p>Sampling cells: {value(typeof grid.samplingCells==="number"?grid.samplingCells:undefined)} · maximum sampling-grid body volume error: {typeof grid.maxBodyVolumeErrorPct==="number"?`${value(grid.maxBodyVolumeErrorPct)}%`:"Not measured"} · disconnected sampling assignments: {Array.isArray(grid.disconnectedRegions)?grid.disconnectedRegions.length:"Not measured"} · double-occupied sampling cells: {value(typeof grid.doubleOccupiedCells==="number"?grid.doubleOccupiedCells:undefined)} · fallback sampling rays: {value(typeof grid.fallbackRays==="number"?grid.fallbackRays:undefined)}</p>
			<details><summary>Sampling-grid measurements</summary><pre>{JSON.stringify(grid,null,2)}</pre></details>
		</>}
		<h4>Recorded native candidate measurements</h4>
		{!native?<p>Native connectivity, control-volume and source-CAD centroid measurements are not recorded for this candidate. Sampling-grid values are not substituted.</p>:<>
			<p>Volumes come from native control volumes. Connected components come from native cell adjacency with material interfaces blocked, when recorded. Determinant predictions precede final region checks; strict checkMesh reports the measured final result separately.</p>
			<p>Classification: {native.classificationMethod??"Not measured"} · connectivity method: {native.connectivityMethod??"Not measured"}</p>
			<table><thead><tr><th>Native region</th><th>Native cells</th><th>Native volume (mm³)</th><th>Source CAD volume (mm³)</th><th>Native volume error (%)</th><th>Native components</th><th>Largest component (cells)</th><th>Pre-split determinant prediction</th><th>Predicted underdetermined cells</th></tr></thead><tbody>
				{native.regions.map(region=><tr key={region.name}><td>{region.name}</td><td>{value(region.cells)}</td><td>{value(region.nativeMm3)}</td><td>{value(region.cadMm3)}</td><td>{value(region.relative===undefined?undefined:100*region.relative)}</td><td>{value(region.nativeComponents)}</td><td>{value(region.largestComponentCells)}</td><td>{value(region.predictedMinimumDeterminant)}</td><td>{value(region.predictedUnderdeterminedCells)}</td></tr>)}
			</tbody></table>
			{native.sourceTensorAliasing&&<p>Sampling-grid labels changed by {parentClassification?"parent cell-centre CAD classification":"source-CAD native-centroid classification"}: {value(native.sourceTensorAliasing.cells)} {parentClassification?"parent cells":"native cells"} / {value(native.sourceTensorAliasing.nativeMm3)} mm³. This discrepancy is not an acceptance metric.</p>}
			<h4>{parentClassification?"Parent cell-centre CAD classification":"Source CAD classification at native centroids"}</h4>
			{!native.cadWitnesses?<p>{parentClassification?"Parent cell-centre CAD witnesses are not recorded or do not match the source and parent assignment.":"Source-CAD native-centroid witnesses are not recorded or do not match this candidate."}</p>:<>
				<p>{value(native.cadWitnesses.cells)} {parentClassification?"parent cell-centre":"native centroid"} labels recorded · method: {native.cadWitnesses.method??"Not recorded"}. {parentClassification&&"Child labels inherit these parent control-volume assignments; this evidence does not classify the new child centroids. "}Ray grouping and fallback point classification are recorded below. These witnesses do not validate contact at material interfaces; the source contact audit remains separate.</p>
				<table><thead><tr><th>Source region</th><th>Centres inside source solid</th><th>CAD rays</th><th>Point-classified rays</th><th>Maximum shared-ray coordinate deviation (mm)</th><th>Centres overlapping another source solid</th></tr></thead><tbody>
					{native.cadWitnesses.regions.map(region=><tr key={region.region}><td>{region.region}</td><td>{value(region.insideCentres)}</td><td>{value(region.rays)}</td><td>{value(region.pointClassifiedRays)}</td><td>{value(region.maxSharedRayCoordinateDeviationMm)}</td><td>{value(region.overlapCentres)}</td></tr>)}
				</tbody></table>
			</>}
			{childAudit&&<section aria-label="Child cell-centre CAD ownership audit">
				<h4>Child cell-centre CAD ownership audit</h4>
				{childAudit.status==="not-run"?<p>Not run. Source-CAD ownership at the new child centroids is unverified.</p>:childAudit.status==="unverified"?<p>Unverified. A stale or invalid child report is not shown as measured evidence.</p>:<>
					<p>Measured against source CAD at {value(childAudit.cells)} refined native child centroids · method: {childAudit.method}.</p>
					<p>Mismatched child cells: {value(childAudit.mismatchedCells)} / {value(childAudit.cells)} ({value(100*childAudit.cellRatio)}%).</p>
					<p>Mismatched native volume: {value(childAudit.mismatchedVolumeMm3)} mm³ · fraction of total recorded native volume: {childAudit.volumeRatio===undefined?"Not measured":`${value(100*childAudit.volumeRatio)}%`}.</p>
					<p>This ownership comparison does not adopt geometry, contact or thermal behavior.</p>
				</>}
			</section>}
			{native.issues.map((issue,index)=><p key={index} role="status">{issue}</p>)}
		</>}
	</section>;
}
