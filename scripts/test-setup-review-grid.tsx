/** Main Setup/stage display contracts; real native/hash selection is tested separately. */
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowView } from "../src/app/shared/simulation-workflow.ts";
import type { CandidateMeshReview } from "../src/app/shared/candidate-mesh.ts";
import type { CurrentReviewGridView, ReviewGridSelection } from "../src/app/shared/current-review-grid.ts";
import { reviewMeshProgress, reviewGridFindings } from "../src/app/shared/current-review-grid.ts";
import { workflowStages } from "../src/workflow/stages.ts";
import { CloudSolvePanel } from "../src/app/renderer/workflow/CloudSolvePanel.tsx";
import type { ThermalApi } from "../src/app/shared/api.ts";
import { LocalInterfaceReview } from "../src/app/renderer/workflow/LocalInterfaceReview.tsx";
import { measuredJ2Junction } from "../src/app/shared/measured-interface-windows.ts";
import { SetupReviewGrid } from "../src/app/renderer/workflow/SetupReviewGrid.tsx";
import { ModelOperationReview } from "../src/app/renderer/viewer/ModelOperationReview.tsx";
import { WorkflowStages } from "../src/app/renderer/workflow/WorkflowStages.tsx";

const sha="a".repeat(64);
const gridA:CandidateMeshReview={id:"a",identity:sha,status:"passed",message:"Strict checks passed",sourceSha256:sha,settingsSha256:sha,settingsBound:true,meshSha256:sha,cells:100,regions:["solid"],caseDir:"/fixture/grid-a",receiptFile:"/fixture/latest.json",strictReceiptFile:"/fixture/check-a.json",quality:{mode:"strict",passed:true,exitCode:0,problems:[],regions:[{name:"solid",status:"passed",cells:100,findings:[]}]},geometryEvidence:{maxBodyVolumeErrorPct:40},nativeMetrics:{regions:[{name:"solid",kind:"solid",cells:100,nativeComponents:2,relative:-.02}],issues:[]}};
const chosen:ReviewGridSelection={version:1,candidateId:gridA.id,identity:sha,sourceSha256:sha,settingsSha256:sha,meshSha256:sha,caseDir:gridA.caseDir!,strictReceiptFile:gridA.strictReceiptFile!,selectedAt:"2026-12-02T00:00:00Z",cells:100,regions:["solid"]};
const selected:CurrentReviewGridView={status:"current",selection:chosen,candidate:gridA,message:"Bytes hashed at selection; native metadata checked on reopen."};
const gridB:CandidateMeshReview={...gridA,id:"b",caseDir:"/fixture/grid-b",strictReceiptFile:"/fixture/check-b.json",cells:777,status:"failed",message:"B strict checks failed",quality:{...gridA.quality!,passed:false},nativeMetrics:{regions:[{name:"solid",kind:"solid",nativeComponents:9,relative:.9}],issues:[]}};
const progress=reviewMeshProgress(gridB,selected)!;
assert.equal(progress.phase,"staged");assert.ok(progress.detail.includes("100 cells"));assert.ok(progress.evidence.includes("/fixture/grid-a"));assert.ok(!progress.evidence.includes("/fixture/grid-b"));
const input={specErrors:[],confirmed:false,meshed:false,decisions:[],reportSupported:true,cadStage:"blocked",cadMessage:"CAD contact fidelity unresolved",meshFailure:"Original Gmsh HXT failed",reviewMesh:progress};
const stages=workflowStages(input);
assert.equal(stages.stages.find(stage=>stage.id==="mesh")?.status,"active");assert.equal(stages.stages.find(stage=>stage.id==="mesh")?.progressLabel,"Review grid checked");
assert.equal(stages.stages.find(stage=>stage.id==="solve")?.status,"blocked");assert.equal(stages.stages.find(stage=>stage.id==="geometry")?.status,"blocked");
assert.equal(input.meshed,false);assert.equal(input.meshFailure,"Original Gmsh HXT failed");
const strip=renderToStaticMarkup(<WorkflowStages stages={stages.stages} current={stages.current}/>);assert.match(strip,/Review grid checked/);
const base={draft:{revision:1},models:[],setupProblems:[],modelReview:{identity:sha},candidateMesh:gridB,currentReviewGrid:selected,reviewMesh:progress,execution:{stage:"failed",meshFailure:{phase:"gmsh",message:"Original Gmsh HXT failed"}}} as unknown as WorkflowView;
const html=renderToStaticMarkup(<SetupReviewGrid view={base} disabled={false} onAction={()=>{}}/>);
assert.match(html,/Generate Cartesian review grid/);assert.match(html,/Run strict checks/);assert.match(html,/Use checked mesh as current review grid/);
assert.match(html,/Show selected grid case/);assert.match(html,/Show selected grid strict evidence/);assert.match(html,/Previous Gmsh route failure history/);assert.match(html,/Original Gmsh HXT failed/);
assert.match(html,/Disconnected native solids: solid \(2 components\)/);assert.match(html,/Maximum recorded native solid-volume difference from CAD: 2.0000%/);
const cloudControls = (review: CurrentReviewGridView) => renderToStaticMarkup(
	<CloudSolvePanel api={{} as ThermalApi} scope={{ project: "sample", taskId: "task" }}
		view={{ ...base, currentReviewGrid: review }} disabled={false} mayExport={false}
		onPending={() => {}} onImported={() => {}} />
);
const validationHtml = cloudControls(selected);
assert.match(validationHtml, /disabled=""[^>]*>Export cloud solve package/);
assert.match(validationHtml, /<button>Export Colab validation ZIP and notebook/);
assert.doesNotMatch(cloudControls({ status: "stale", message: "Files changed" }), /Export Colab validation ZIP and notebook/);
const selectedBlock=html.slice(html.indexOf('aria-label="Selected current review grid"'),html.indexOf("Candidate method"));
assert.match(selectedBlock,/grid-a/);assert.match(selectedBlock,/100 cells/);assert.doesNotMatch(selectedBlock,/grid-b|777/);
assert.match(html,/Available candidate · not the current review grid/);assert.match(html,/B strict checks failed/);
// Two imported folders can both be named "case"; keep the available path visible
// above the collapsed evidence and never substitute an unmeasured cell count.
const imported={...gridB,status:"ready" as const,caseDir:"/fixture/imported-full-assembly/case",cells:undefined,quality:undefined};
const importedHtml=renderToStaticMarkup(<SetupReviewGrid view={{...base,candidateMesh:imported}} disabled={false} onAction={()=>{}}/>);
const available=importedHtml.slice(importedHtml.indexOf("Available candidate"),importedHtml.indexOf("<details><summary>Current mesh"));
assert.match(available,/Candidate folder: <strong>imported-full-assembly \/ case<\/strong>/);
assert.match(available,/Case path: <code>\/fixture\/imported-full-assembly\/case<\/code>/);
assert.match(available,/Cell count not yet measured; run strict checks/);assert.doesNotMatch(available,/Unknown generated cells|777/);
const measuredHtml=renderToStaticMarkup(<SetupReviewGrid view={{...base,candidateMesh:{...imported,status:"passed",cells:999999,quality:gridA.quality}}} disabled={false} onAction={()=>{}}/>);
const measuredAvailable=measuredHtml.slice(measuredHtml.indexOf("Available candidate"),measuredHtml.indexOf("<details><summary>Current mesh"));
assert.match(measuredAvailable,/100 cells measured by strict checks/);assert.doesNotMatch(measuredAvailable,/999,999|Unknown generated cells/);
assert.match(html,/existing CAD, physical-contact and simulation gates/);
assert.doesNotMatch(html,/>Start solver<|>Export ready-to-run/);
const reviewModel: NonNullable<WorkflowView["modelReview"]> = {
	identity:sha,geometryFile:"fixture.step",sourceSha256:sha,previewAvailable:true,previewIdentity:sha,
	steps:[{step:"inspection",status:"confirmed",message:"Inspected"},{step:"mesh",status:"blocked",message:"Original mesh unavailable"}],
};
function renderPreviewNav(view:WorkflowView){
	const controller={view,project:"fixture",taskId:"local",stopping:false,disabled:false,onAction:async()=>{}} satisfies Parameters<typeof ModelOperationReview>[0]["controller"];
	return renderToStaticMarkup(<ModelOperationReview controller={controller} domains={{} as Parameters<typeof ModelOperationReview>[0]["domains"]}/>);
}
assert.match(renderPreviewNav({...base,modelReview:reviewModel}),/Review grid checked; final mesh acceptance pending/);
assert.doesNotMatch(renderPreviewNav({...base,modelReview:reviewModel,currentReviewGrid:undefined}),/grid checked/);
const selectedHtml=renderToStaticMarkup(<SetupReviewGrid view={{...base,candidateMesh:gridA}} disabled={false} onAction={()=>{}}/>);
assert.match(selectedHtml,/<button disabled="">Current review grid selected<\/button>/);
const airPocketGrid = {...gridA,nativeMetrics:{regions:[{name:"air",kind:"fluid" as const,nativeComponents:3,largestComponentCells:27}],issues:[]}};
assert.match(reviewGridFindings(airPocketGrid).join(" "),/Fluid region air contains 3 connected components. The largest contains 27 cells/,"air pocket coverage");
const unselected=reviewMeshProgress(gridA)!;assert.equal(unselected.phase,"checked");assert.match(unselected.label,/not staged/);
assert.equal(reviewMeshProgress({...gridB,status:"checking"},selected)?.phase,"staged","unrelated B checking does not change selected A stage");
assert.equal(reviewMeshProgress(gridA,{...selected,status:"checking"})?.label,"Rechecking current review grid");
assert.equal(reviewMeshProgress(gridA,{...selected,status:"failed"})?.phase,"failed");
console.log("PASS main Setup review-grid controls, selected-grid stage precedence, physical/solver gates, route-specific failure history and explicit unstaged state.");

const draftProposal={operation:"junction" as const,parameters:measuredJ2Junction};
const localView:WorkflowView={...base,modelReview:{...reviewModel,materialRegionIds:["case","cover","air"],solidRegionIds:["case","cover"]},interfaceRepair:{proposal:draftProposal,runs:{}}};
const localController={view:localView,project:"fixture",taskId:"local",disabled:false,stopping:false,onAction:async()=>{}};
const localSurface={pending:false,show:async()=>{},hide:()=>{},payload:undefined,run:undefined,error:"",regions:[],hidden:[],toggle:()=>{}} satisfies Parameters<typeof LocalInterfaceReview>[0]["surface"];
const localForm=(operation:Parameters<typeof LocalInterfaceReview>[0]["operation"])=>renderToStaticMarkup(<LocalInterfaceReview controller={localController} surface={localSurface} operation={operation}/>);
assert.match(localForm("junction"),/Cells through the air layer/);
assert.match(localForm("refinement"),/First region/);
assert.match(localForm("refinement"),/<option>air<\/option>/);
assert.match(localForm("contacts"),/First solid/);
assert.doesNotMatch(localForm("contacts"),/<option>air<\/option>/);
