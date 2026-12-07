/** Renderer contract checks only. Native meshing/checkMesh acceptance uses separate native tests. */
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { candidateNativeMetrics, PARENT_CAD_CLASSIFICATION_METHOD } from "../src/app/shared/candidate-native-metrics.ts";
import type { CandidateMeshReview as Review } from "../src/app/shared/candidate-mesh.ts";
import { CandidateGeometryMetrics } from "../src/app/renderer/workflow/CandidateGeometryMetrics.tsx";
import { CandidateMeshReview } from "../src/app/renderer/workflow/CandidateMeshReview.tsx";

const source="a".repeat(64),labels="b".repeat(64);
// Deliberately disagreeing stage measurements detect accidental sampling/native fallback.
const manifest={sourceHash:source,labelSha256:labels,cells:100,method:"native-adaptive-material-assignment",classificationMethod:"original-CAD-native-cell-centroid",
	geometryEvidence:{scope:"CAD sampling grid used for refinement",samplingCells:999,maxBodyVolumeErrorPct:40,disconnectedRegions:["solid"],regions:[{region:"solid",components:99}]},
	regions:[{name:"solid",bodyId:"solid",kind:"solid",cells:100,nativeMm3:980,cadMm3:1000,relative:-.02,nativeComponents:2,nativeLargestComponentCells:90,nativePredictedMinimumDeterminant:.01,nativePredictedUnderdeterminedCells:3}],
	nativeMaterialQuality:{connectivityMethod:"native-regionSplit-blocked-material-faces"},
	cadClassificationEvidence:{sourceHash:source,labelsSha256:labels,cells:100,method:"native-centroid-cad-rays",regions:[{region:"solid",insideCentres:98,rays:20,pointClassifiedRays:2,maxSharedRayCoordinateDeviationMm:.0002,overlapsWith:{other:3}}]},
	sourceTensorAliasing:{cells:7,actualNativeMm3:15}};
const review:Review={id:"review",identity:"c".repeat(64),sourceSha256:source,settingsSha256:source,status:"ready",message:"Renderer fixture",regions:["solid"],receiptFile:"/fixture/receipt.json",geometryEvidence:manifest.geometryEvidence,nativeMetrics:candidateNativeMetrics(manifest)};
const html=renderToStaticMarkup(<CandidateGeometryMetrics review={review}/>);
const sampling=html.slice(0,html.indexOf("Recorded native candidate measurements"));
const native=html.slice(html.indexOf("Recorded native candidate measurements"));
assert.match(sampling,/Sampling cells: 999/);assert.match(sampling,/sampling-grid body volume error: 40%/);
assert.match(native,/Native components/);assert.match(native,/<td>2<\/td>/);assert.doesNotMatch(native,/<td>99<\/td>/);
assert.match(native,/<td>980<\/td>/);assert.match(native,/<td>-2<\/td>/);
assert.match(native,/native cell adjacency/);assert.match(native,/Pre-split determinant prediction/);
assert.match(native,/Source CAD classification at native centroids/);assert.match(native,/<td>98<\/td>/);assert.match(native,/<td>0.0002<\/td>/);
assert.match(native,/Sampling-grid labels changed by source-CAD native-centroid classification: 7 native cells \/ 15 mm³/);
assert.match(native,/source contact audit remains separate/);

const missing=structuredClone(manifest);delete (missing.regions[0] as Partial<typeof missing.regions[0]>).nativeComponents;
const missingMetrics=candidateNativeMetrics(missing)!;assert.equal(missingMetrics.regions[0].nativeComponents,undefined);
assert.match(renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:missingMetrics}}/>),/Not measured/);
const stale=structuredClone(manifest);stale.cadClassificationEvidence.labelsSha256="f".repeat(64);
const staleMetrics=candidateNativeMetrics(stale)!;assert.equal(staleMetrics.cadWitnesses,undefined);assert.equal(staleMetrics.issues.length,1);
assert.match(renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:staleMetrics}}/>),/do not match the candidate source, labels and cell inventory/);
const gridOnly=renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:undefined}}/>);
assert.match(gridOnly,/Sampling-grid values are not substituted/);

const final=renderToStaticMarkup(<CandidateMeshReview identity={review.identity} disabled={false} onAction={()=>{}} review={{...review,quality:{mode:"strict",passed:true,exitCode:0,problems:[],regions:[{name:"solid",status:"passed",cells:100,findings:[],metrics:{minDeterminant:.7}}]}}}/>);
assert.match(final,/Pre-split determinant prediction/);assert.match(final,/Measured minimum determinant/);assert.match(final,/<td>0.7<\/td>/);
const inherited={...structuredClone(manifest),classificationMethod:PARENT_CAD_CLASSIFICATION_METHOD,cells:800,
	labelSha256:"e".repeat(64),geometrySha256:"f".repeat(64),
	regions:manifest.regions.map(region=>({...region,cells:800})),
	parentCadAssignment:{cells:100,labelSha256:labels,geometrySha256:"d".repeat(64)},
	cadClassificationEvidence:{...manifest.cadClassificationEvidence,geometrySha256:"d".repeat(64)},
	childCentroidOwnershipAudit:{status:"not-run"}};
const inheritedMetrics=candidateNativeMetrics(inherited)!;
assert.equal(inheritedMetrics.cadWitnesses?.scope,"parent");assert.equal(inheritedMetrics.cadWitnesses?.cells,100);
assert.equal(inheritedMetrics.childOwnershipAudit?.status,"not-run");
const inheritedHtml=renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:inheritedMetrics}}/>);
assert.match(inheritedHtml,/Parent cell-centre CAD classification/);assert.match(inheritedHtml,/100 parent cell-centre labels recorded/);
assert.match(inheritedHtml,/does not classify the new child centroids/);assert.match(inheritedHtml,/Not run/);
assert.doesNotMatch(inheritedHtml,/800 native centroid labels recorded/);
for(const changedParent of [{cells:101},{geometrySha256:"0".repeat(64)},{labelSha256:"0".repeat(64)}]) {
	const invalidParent=candidateNativeMetrics({...inherited,parentCadAssignment:{...inherited.parentCadAssignment,...changedParent}})!;
	assert.equal(invalidParent.cadWitnesses,undefined);
	assert.ok(invalidParent.issues.some(issue=>issue.includes("Parent cell-centre CAD witnesses")));
}
assert.equal(candidateNativeMetrics({...inherited,cadClassificationEvidence:{...inherited.cadClassificationEvidence,sourceHash:"0".repeat(64)}})?.cadWitnesses,undefined);

const measured={...inherited,childCentroidOwnershipAudit:{status:"measured",method:"source-CAD-at-refined-native-centroids",
	sourceSha256:source,geometrySha256:inherited.geometrySha256,inheritedLabelsSha256:inherited.labelSha256,sourceLabelsSha256:"1".repeat(64),
	cells:800,mismatchedCells:20,mismatchedVolumeMm3:49}};
const measuredMetrics=candidateNativeMetrics(measured)!;
assert.equal(measuredMetrics.childOwnershipAudit?.status,"measured");
if(measuredMetrics.childOwnershipAudit?.status!=="measured")throw new Error("Expected measured child audit");
assert.equal(measuredMetrics.childOwnershipAudit.cellRatio,.025);assert.equal(measuredMetrics.childOwnershipAudit.volumeRatio,.05);
const measuredHtml=renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:measuredMetrics}}/>);
assert.match(measuredHtml,/Mismatched child cells: 20 \/ 800 \(2.5%\)/);
assert.match(measuredHtml,/Mismatched native volume: 49 mm³/);assert.match(measuredHtml,/fraction of total recorded native volume: 5%/);
for(const changedChild of [{sourceSha256:"0".repeat(64)},{geometrySha256:"0".repeat(64)},{inheritedLabelsSha256:"0".repeat(64)},
	{cells:100},{cells:0},{mismatchedCells:801},{mismatchedCells:-1},{mismatchedVolumeMm3:-1},{mismatchedVolumeMm3:981},{sourceLabelsSha256:"invalid"}]) {
	const invalidChild=candidateNativeMetrics({...measured,childCentroidOwnershipAudit:{...measured.childCentroidOwnershipAudit,...changedChild}})!;
	assert.equal(invalidChild.childOwnershipAudit?.status,"unverified");
	const staleHtml=renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:invalidChild}}/>);
	assert.match(staleHtml,/stale or invalid child report is not shown as measured evidence/);
	assert.doesNotMatch(staleHtml,/Mismatched child cells:/);assert.doesNotMatch(staleHtml,/Mismatched native volume:/);
}
const noNativeVolume={...measured,regions:measured.regions.map(({nativeMm3,...region})=>region)};
const noVolumeMetrics=candidateNativeMetrics(noNativeVolume)!;
assert.equal(noVolumeMetrics.childOwnershipAudit?.status,"measured");
if(noVolumeMetrics.childOwnershipAudit?.status!=="measured")throw new Error("Expected independently measured child audit");
assert.equal(noVolumeMetrics.childOwnershipAudit.volumeRatio,undefined);
assert.match(renderToStaticMarkup(<CandidateGeometryMetrics review={{...review,nativeMetrics:noVolumeMetrics}}/>),/fraction of total recorded native volume: Not measured/);
const overflowVolume={...measured,regions:[{...measured.regions[0],nativeMm3:1e308},{...measured.regions[0],name:"air",kind:"fluid",nativeMm3:1e308}]};
const overflowMetrics=candidateNativeMetrics(overflowVolume)!;
if(overflowMetrics.childOwnershipAudit?.status!=="measured")throw new Error("Expected finite child mismatch measurements");
assert.equal(overflowMetrics.childOwnershipAudit.volumeRatio,undefined,"nonfinite native total cannot produce a zero ratio");
console.log("PASS renderer scope contracts: sampling/native stages, parent versus child CAD classification, child ownership ratios, stale child evidence rejection, and final checkMesh measurements. No native acceptance is inferred from these UI fixtures.");
