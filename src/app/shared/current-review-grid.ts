import type { CandidateMeshReview } from "./candidate-mesh.ts";

/** A user-selected diagnostic grid. This is not a solver Case or mesh acceptance. */
export interface ReviewGridSelection {
	version:1;
	candidateId:string;
	identity:string;
	sourceSha256:string;
	settingsSha256:string;
	workflowSettingsSha256?:string;
	meshSha256:string;
	caseDir:string;
	strictReceiptFile:string;
	selectedAt:string;
	cells:number;
	regions:string[];
}
export interface CurrentReviewGridView { status:"current"|"checking"|"failed"|"stale"; message:string; selection?:ReviewGridSelection; candidate?:CandidateMeshReview; }
export interface ReviewMeshProgress {
	phase:"generating"|"generated"|"checking"|"checked"|"staged"|"failed"|"stale";
	label:string;
	detail:string;
	evidence:string[];
}

export function reviewMeshProgress(candidate?:CandidateMeshReview,selected?:CurrentReviewGridView):ReviewMeshProgress|undefined {
	const selectedEvidence=[selected?.selection?.caseDir,selected?.selection?.strictReceiptFile,selected?.selection?.meshSha256&&`mesh SHA-256 ${selected.selection.meshSha256}`].filter((value):value is string=>!!value);
	if(selected?.status==="current"&&selected.selection)return{phase:"staged",label:"Review grid checked",detail:`Current review grid: ${selected.selection.cells.toLocaleString("en")} cells in ${selected.selection.regions.length} regions passed strict checks. CAD fidelity, contact physics and final mesh acceptance remain separate; this grid is not solver/export ready.`,evidence:selectedEvidence};
	if(selected?.status==="checking")return{phase:"checking",label:"Rechecking current review grid",detail:selected.message,evidence:selectedEvidence};
	if(selected?.status==="failed")return{phase:"failed",label:"Selected review grid check failed",detail:selected.message,evidence:selectedEvidence};
	const evidence=[candidate?.caseDir,candidate?.strictReceiptFile,candidate?.meshSha256&&`mesh SHA-256 ${candidate.meshSha256}`].filter((value):value is string=>!!value);
	if(candidate?.status==="generating")return{phase:"generating",label:"Generating review grid",detail:candidate.message,evidence};
	if(candidate?.status==="checking")return{phase:"checking",label:"Checking review grid",detail:candidate.message,evidence};
	if(candidate?.status==="ready")return{phase:"generated",label:"Review grid generated",detail:`Cartesian candidate generated${candidate.cells!==undefined?` with ${candidate.cells.toLocaleString("en")} cells`:""}. Run strict checks, then explicitly stage it as the current review grid.`,evidence};
	if(candidate?.status==="passed"&&candidate.quality?.passed&&candidate.meshSha256)return{phase:"checked",label:"Candidate checked · not staged",detail:"Cartesian candidate passed strict topology/geometry checks. Explicitly stage its source/settings/hash-bound receipt to use it as the current review grid. It is not accepted for solver/export.",evidence};
	if(candidate?.status==="failed"||candidate?.status==="cancelled")return{phase:"failed",label:"Review grid needs checks",detail:candidate.message,evidence};
	if(selected?.status==="stale")return{phase:"stale",label:"Review grid stale",detail:selected.message,evidence};
}

export function reviewGridFindings(candidate:CandidateMeshReview):string[] {
	const findings:string[]=[];
	const rows=candidate.nativeMetrics?.regions;
	if(rows){
		const disconnected=rows.filter(row=>row.kind==="solid"&&row.nativeComponents!==undefined&&row.nativeComponents>1);
		if(disconnected.length)findings.push(`Disconnected native solids: ${disconnected.map(row=>`${row.name} (${row.nativeComponents} components)`).join(", ")}.`);
		for(const fluid of rows.filter(row=>row.kind==="fluid"&&row.nativeComponents!==undefined&&row.nativeComponents>1)){
			const largest=fluid.largestComponentCells!==undefined?` The largest contains ${fluid.largestComponentCells.toLocaleString("en")} cells.`:"";
			findings.push(`Fluid region ${fluid.name} contains ${fluid.nativeComponents!.toLocaleString("en")} connected components.${largest} Check enclosed pockets against the source CAD.`);
		}
		const solids=rows.filter(row=>row.kind==="solid"&&row.relative!==undefined);
		if(solids.length){
			const worst=solids.reduce((largest,row)=>Math.abs(row.relative!)>Math.abs(largest.relative!)?row:largest);
			findings.push(`Maximum recorded native solid-volume difference from CAD: ${(100*Math.abs(worst.relative!)).toPrecision(5)}% (${worst.name}, ${worst.relative!<0?"below":"at or above"} CAD volume).`);
		}
	}else findings.push("Native solid connectivity and control-volume agreement with CAD are not recorded.");
	const grid=candidate.geometryEvidence;
	if(typeof grid?.maxBodyVolumeErrorPct==="number")findings.push(`Maximum sampling-grid body-volume difference from CAD: ${grid.maxBodyVolumeErrorPct.toPrecision(5)}% (sampling grid, not final native cells).`);
	if(candidate.nativeMetrics?.childOwnershipAudit?.status==="measured"){
		const audit=candidate.nativeMetrics.childOwnershipAudit;
		if(audit.mismatchedCells)findings.push(`Child source ownership differs in ${audit.mismatchedCells.toLocaleString("en")} cells / ${audit.mismatchedVolumeMm3.toPrecision(5)} mm³.`);
	}else if(candidate.nativeMetrics?.classificationMethod?.includes("inherited"))findings.push("Source ownership at refined child centroids is not verified.");
	findings.push("Contact physics and final mesh acceptance remain unresolved for this diagnostic route. Existing solver and export gates still apply.");
	return findings;
}
