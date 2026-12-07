import type { MeshFailureEvidence } from "../../../engine/mesh-failure.ts";

import type { ViewBounds } from "../../shared/model-window.ts";
import { useEffect, useRef } from "react";

export type LocateMeshSite = (id:string, bounds:ViewBounds) => void;

const xyz = (point: number[]) => point.map(n => Number(n.toPrecision(6))).join(", ");

export function CaseMeshEvidence({ evidence, title = "Mesh failure evidence", onLocate, openRequest }: {
	evidence: MeshFailureEvidence; title?: string; onLocate?: LocateMeshSite; openRequest?: number;
}) {
	const details = useRef<HTMLDetailsElement>(null);
	useEffect(() => {
		if (openRequest !== undefined && details.current) details.current.open = true;
	}, [openRequest]);
	return <details ref={details} className="workflow-identity">
		<summary>{title}</summary>
		<p>{evidence.phase} · {evidence.message}</p>
		{evidence.ownedPatches&&<>
			{evidence.ownedPatches.stoppedAtCoverage
				? <p><strong>Overlap extends outside the selected repairs.</strong> The whole-assembly CAD, seam and material checks did not run.</p>
				: <>
					<p>Rebuilt assembly · {evidence.ownedPatches.sourceBodyCount} solids · {evidence.ownedPatches.patches.length} local repairs</p>
					<p>Exact CAD check · source {evidence.ownedPatches.sourceExact} · rebuilt assembly {evidence.ownedPatches.candidateExact}</p>
					<p>{evidence.ownedPatches.finalSeamFailureCount} final seam checks failed. {evidence.ownedPatches.coverage==="open-components-remain" ? "Overlap extends outside the selected repairs." : "Selected overlap components are enclosed."}</p>
				</>}
			{evidence.ownedPatches.outside && <div>
				Material checks outside all repairs · {evidence.ownedPatches.outside.checked} checked · {evidence.ownedPatches.outside.failed.length} failed
				{evidence.ownedPatches.outside.failed.map(row=><div key={row.label}>
					{row.label} · original {row.before.inside.join(" + ") || "no solid interior"} · rebuilt {row.after.inside.join(" + ") || "no solid interior"}
					{row.after.boundary.length>0 && " · on boundary of "+row.after.boundary.join(" + ")}
					{onLocate&&<button type="button" onClick={()=>{
						const [x,y,z]=row.pointMm;
						onLocate("outside-"+row.label,[x,x,y,y,z,z]);
					}}>Locate {row.label} in STEP</button>}
				</div>)}
			</div>}
			<ul>{evidence.ownedPatches.patches.map((patch,i)=><li key={i}>
				{patch.regions.join(" ↔ ")} · {patch.seamChecks} inside and outside seam checks · {patch.componentEnclosed?"enclosed":"continues outside this repair"}
				{onLocate&&<button type="button" onClick={()=>{
					const [x,y,z,X,Y,Z]=patch.boundsMm;
					onLocate("owned-patch-"+i,[x,X,y,Y,z,Z]);
				}}>{patch.componentEnclosed ? "Locate repair in STEP" : "Locate open repair bounds in STEP"}</button>}
			</li>)}</ul>
		</>}
		{evidence.sourceShell&&<>
			<p>Source-shell partition · {evidence.sourceShell.solidCount} source solids · {evidence.sourceShell.fragmentCount} fragments</p>
			<p>Maximum per-body volume difference {(100*evidence.sourceShell.maxRelativeVolumeError).toPrecision(4)}% (limit {100*evidence.sourceShell.volumeTolerance}%)</p>
			{evidence.sourceShell.nativeRepair && <p>Source solid repair · {evidence.sourceShell.nativeRepair.repairedCount} repaired · {evidence.sourceShell.nativeRepair.exactCount} passed exact BREP readback · largest volume change {(100*evidence.sourceShell.nativeRepair.maxRelativeVolumeChange).toPrecision(4)}%</p>}
			{evidence.sourceShell.enclosureVolumeBalance && <p>Enclosure volume balance · {evidence.sourceShell.enclosureVolumeBalance.passed ? "passed" : "requires repair"} ·
				{" "}{evidence.sourceShell.enclosureVolumeBalance.differenceMm3.toLocaleString("en-US", {maximumFractionDigits:3})} mm³
				{" "}({(100*evidence.sourceShell.enclosureVolumeBalance.relativeError).toPrecision(4)}%)</p>}
			{evidence.sourceShell.fluidCoverRepair && <p>Fluid partition repair · {evidence.sourceShell.fluidCoverRepair.status==="reconciled"
				? `${evidence.sourceShell.fluidCoverRepair.originalFragmentCount} → ${evidence.sourceShell.fragmentCount} fragments · ${evidence.sourceShell.fluidCoverRepair.removedInternalFaceCount} embedded solid interface faces removed from fluid`
				: evidence.sourceShell.fluidCoverRepair.reason}</p>}
			{evidence.sourceShell.nativeValidity&&<p>Exact CAD check · {evidence.sourceShell.nativeValidity.status}
				{evidence.sourceShell.nativeValidity.failedFragmentIndices0 && ` · ${evidence.sourceShell.nativeValidity.failedFragmentIndices0.length} of ${evidence.sourceShell.nativeValidity.readbackFragmentCount} fragments rejected`}
			</p>}
			{evidence.sourceShell.witnesses.length>0&&<ul>{evidence.sourceShell.witnesses.map(w=><li key={w.label}>
				{w.label} · {w.passed?"passed":"requires repair"} · expected {w.expectedRegion} · found {w.candidate.inside.join(" + ")||"no confirmed interior"}
				{(w.candidate.insideFragmentCount??0)>1&&` · inside ${w.candidate.insideFragmentCount} fragments`}
				{(w.candidate.unknownFragmentCount??0)>0&&` · ${w.candidate.unknownFragmentCount} unclassified`}
				{w.candidate.boundary.length>0&&" · on boundary of "+w.candidate.boundary.join(" + ")} · XYZ [{xyz(w.pointMm)}] mm
			{onLocate&&<button type="button" onClick={()=>{
					const [x,y,z] = w.pointMm;
					onLocate("partition-witness-"+w.label,[x,x,y,y,z,z]);
				}}>Locate {w.label} in STEP</button>}
			</li>)}</ul>}
		</>}
		{evidence.meshPartition && <>
			<p>{evidence.meshPartition.issueCount} partition issues · {evidence.meshPartition.fragmentCount ?? "Unknown"} fragments</p>
			<ul>{evidence.meshPartition.issues.map((issue, i) => <li key={i}>
				{issue.region ?? issue.sourceName ?? "Partition"} · {issue.kind}
				{issue.sourceVolumeMm3 !== undefined && issue.partitionVolumeMm3 !== undefined &&
					` · ${issue.sourceVolumeMm3.toPrecision(8)} → ${issue.partitionVolumeMm3.toPrecision(8)} mm³`}
				{issue.relativeDifference !== undefined && issue.relativeTolerance !== undefined &&
					` · ${(100 * issue.relativeDifference).toPrecision(4)}% difference (limit ${100 * issue.relativeTolerance}%)`}
			</li>)}</ul>
			{evidence.meshPartition.omittedIssueCount > 0 && <p>{evidence.meshPartition.omittedIssueCount} additional issues omitted.</p>}
		</>}
		{evidence.caseDirectory && <p><code>{evidence.caseDirectory}</code></p>}
		{evidence.gmsh?.log && <p>Gmsh log{evidence.gmsh.log.truncated ? " (tail)" : ""} · <code>{evidence.gmsh.log.file}</code></p>}
		{evidence.gmsh?.captureError && <p>{evidence.gmsh.captureError}</p>}
		{evidence.gmsh?.surfaces?.map(face => <p key={face.tag}>Gmsh face {face.tag} · XYZ [{xyz(face.centroidMm)}] mm
			{face.adjacentRegions?.length ? ` · ${face.adjacentRegions.join(" ↔ ")}` : null}
			{face.projectedPort && ` · ${face.projectedPort} projection`}
			{` · ${face.nodeCount} mesh nodes · ${face.elementCount} face elements`}</p>)}
		{evidence.gmsh?.nodes?.map(node => <p key={node.tag}>Gmsh node {node.tag} · XYZ [{xyz(node.xyzMm)}] mm</p>)}
		{evidence.gmsh?.messages?.map((message, index) => <p key={index}>{message}</p>)}
		{evidence.rectilinearRegions?.map(row => <p key={row.region}>{row.region} · {row.cadName} · XYZ [{xyz(row.boundsMm.min)}] to [{xyz(row.boundsMm.max)}] mm</p>)}
		{evidence.checks?.regions.filter(region => region.sets.length > 0).map(region => <div key={region.name}>
			<p>{region.name}{region.sourceCadPattern && ` · STEP assignment ${region.sourceCadPattern}`}</p>
			<ul>{region.sets.slice(0, 12).map(set => <li key={set.file}>
				{set.name} · {set.count} {set.kind}{set.count === 1 ? "" : "s"}
				{set.geometry && ` · XYZ [${xyz(set.geometry.boundsMm.min)}] to [${xyz(set.geometry.boundsMm.max)}] mm`}
			</li>)}</ul>
		</div>)}
	</details>;
}
