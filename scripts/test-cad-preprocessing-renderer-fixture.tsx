/** Isolated renderer fixture: no filesystem, CAD worker, provider or solver calls. */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Viewer } from "../src/app/renderer/Viewer.tsx";
import type { ViewPayload } from "../src/app/shared/api.ts";
import type { InterfacePreview } from "../src/app/shared/interface-repair.ts";
import type { WorkflowView, WorkflowAction } from "../src/app/shared/simulation-workflow.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { CadExportRequest, CadExportResult } from "../src/app/shared/cad-export.ts";
import "../src/app/renderer/styles/tokens.css";
import "../src/app/renderer/styles/viewer.css";

const project = "/synthetic/cad-review", taskId = "task", sourceSha256 = "a".repeat(64), identity = "review";
const sourceModel = { id: "source", name: "source.step", file: "source.step", sha256: sourceSha256, role: "setup" as const };
const source: ViewPayload = { request: { runId: "source.step", field: "T", display: "surface" },
	workflowScope: { project, taskId }, workflowModel: sourceModel, regionKinds: { case: "solid" },
	bundle: { preview: "geometry", time: "", twoD: false, rangeC: [0, 1], geometryParts: [{id:"case",name:"case",cadName:"case",bodyIndex:0,firstPoint:0,pointCount:4,firstTriangle:0,triangleCount:4,faceRanges:[[0,0,1],[1,1,1],[2,2,1],[3,3,1]]}], patches: [{ region: "case", patch: "case", role: "boundary", regionKind: "solid",
		positionsMm: Float32Array.from([100,200,300,120,200,300,100,220,300,100,200,320]), triangles: Uint32Array.from([0,2,1,0,1,3,0,3,2,1,2,3]), temperatureC: new Float32Array(0) }] } };
const revision:InterfacePreview = (window as Window & {__cadNativePreview?:InterfacePreview}).__cadNativePreview ?? { sourceRegions: [{ region: "case", positions: [100,200,300,120,200,300,100,220,300,100,200,320], indices: [0,2,1,0,1,3,0,3,2,1,2,3] }], sourceDeflectionMm: 0.05, regions: [{ region: "case", positions: [100,200,300,121,200,300,100,220,300,100,200,320], indices: [0,2,1,0,1,3,0,3,2,1,2,3] }] };
const view = { draft: { taskId, revision: 1, fields: [] }, models: [], setupProblems: [], previewModels: [sourceModel],
	modelReview: { identity, geometryFile: sourceModel.file, sourceSha256, previewIdentity: "native", previewAvailable: true,
		steps: ["inspection", "domains", "ports", "interfaces", "mesh"].map(step => ({ step, status: "blocked", message: "Synthetic interaction fixture: measured issue review." })) },
	modelWindow: { scope: { project, taskId }, source: { file: sourceModel.file, sha256: sourceSha256, revision: 1 }, preview: sourceModel, cad: [], mesh: { identity: "mesh", status: "unmeshed", message: "No mesh generated." } },
	cadPreprocessing: { identity, sourceSha256, taskId, settingsSha256: "b".repeat(64), selectedIssueId: "conflict", issues: [
		{ id: "conflict", title: "Measured material owner conflict", severity: "error", kind: "material-conflict", regions: ["case", "cover"], pointMm: [105,205,305], actualMaterials: ["case", "air"], expectedMaterial: "case", precision: "point", protection: ["Preserve measured positive air gap"], evidence: { label: "Saved partition occupancy record", sourceSha256, scope: "Historical partition attempt 1; one measured world point; no current partition check" }, proposal: { operation: "junction", parameters: { window: { regions: ["case", "cover"], minMm: [100,200,300], maxMm: [120,220,320] }, owner: "case", meshSizeMm: .2, witnesses: [{ expectedRegion: "air", pointMm: [101,201,301] }] } } },
		{ id: "bounds", title: "Partition volume bounds", severity: "warning", kind: "partition-volume", regions: ["case"], precision: "bounds", boundsMm: { min: [100,200,300], max: [120,220,320] }, protection: [], evidence: { label: "Synthetic partition volume", sourceSha256, scope: "Body bounds only" } },
	], overlapDiagnostics:[{issueId:"conflict",sourceSha256,settingsSha256:"b".repeat(64),issueSha256:"c".repeat(64),createdAt:"2026-12-03T00:00:00Z",bodyIndices:[0,1],
		whole:{status:"blocked",complete:false,repairEligible:false,boundsMm:{min:[100,200,300],max:[120,220,320]},volumeMm3:.2,blockers:["Full pair native Boolean remains unresolved"],evidenceId:"whole",evidenceFile:"whole.json",measuredCells:1,unresolvedCells:1,
			measuredBoundsMm:[{min:[101,201,301],max:[102,202,302]}],unresolvedBoundsMm:[{min:[110,210,310],max:[111,211,311]}]},
		pointWindow:{status:"measured",complete:false,repairEligible:false,boundsMm:{min:[104.75,204.75,304.75],max:[105.25,205.25,305.25]},volumeMm3:.01,blockers:[],evidenceId:"point",evidenceFile:"point.json",nativeLocations:{total:1,items:[{code:"BOPAlgo_AlertTooSmallEdge",kind:"edge",boundsMm:{min:[112,213,314],max:[112,213.5,314.5]},sourceEntities:[]}]}}}], candidate: { id: "candidate", issueId: "conflict", runId: "run", status: "blocked", message: "Measured ownership conflict remains unresolved.", blockers: ["Candidate failed original air-gap protection"], details: ["Native outside-window air-gap witnesses passed", "Measured candidate volume within tolerance"], canAdopt: false, canPreview: true, scope: "Local receipt diagnostic only", bindings: [
		{ id: "case", label: "Case material", sourceRegion: "case", candidateRegion: "case", status: "verified", sourceBodyIndices: [0], choices: ["case", "cover"] },
		{ id: "inlet", label: "Protected inlet", sourceRegion: "inlet", status: "protected", choices: [] },
	] } },
} as unknown as WorkflowView;
const calls: WorkflowAction[] = [];
const exportCalls: CadExportRequest[] = [];
let completeExport: ((result?: CadExportResult) => void) | undefined;
let resolvePreview: ((value: typeof revision) => void) | undefined;
let listener: ((event: AgentEvent) => void) | undefined;
let update: ((next: WorkflowView) => void) | undefined;
let updateSource: ((available:boolean)=>void) | undefined;
let sourceRequests=0;
const domainRequests: Array<(error: Error) => void> = [];
const api = { onAgentEvent(callback: typeof listener) { listener = callback; return () => { listener = undefined; }; },
	exportCad: (_scope: unknown, request: CadExportRequest) => {
		exportCalls.push(request);
		return new Promise<CadExportResult | undefined>(resolve => { completeExport = resolve; });
	},
	cancelCadExport: async () => completeExport?.(),
	cancelCandidateMeshPreview: async () => {}, previewInterfaceSurface: (_scope: unknown, _identity: string, _runId: string, includeSource?: boolean) => { if (!includeSource) throw new Error("Native comparison must explicitly request original source crop."); return new Promise<typeof revision>(resolve => { resolvePreview = resolve; }); },
	previewWorkflowDomains: () => new Promise<never>((_resolve, reject) => { domainRequests.push(reject); }),
};
Object.assign(window, { thermal: api, __cadHarness: {
	exportCalls, completeExport: (result: CadExportResult) => completeExport?.(result),
	calls, hideSource:()=>updateSource?.(false), resolveSource:()=>updateSource?.(true), sourceRequestCount:()=>sourceRequests, resolvePreview: () => resolvePreview?.(revision), resolveWithoutSource: () => resolvePreview?.({...revision,sourceRegions:[]}),
	failDomain: (index: number, message: string) => domainRequests[index](new Error(message)),
	replaceCandidate: () => { const next = structuredClone(view); next.cadPreprocessing!.candidate!.id = "candidate-next"; next.cadPreprocessing!.candidate!.runId = "run-next"; update?.(next); },
	openIssue: (issueId: string) => listener?.({ kind: "openModelReview", project, taskId, identity, step: "inspection", targetId: issueId } as AgentEvent),
	setPairedCandidate: (status: "running" | "blocked" | "adopted") => {
		const next = structuredClone(view);
		next.cadPreprocessing!.issues[0]!.pairedRepair = { ownerRegion: "case", windows: 2 };
		next.cadPreprocessing!.candidate = { ...next.cadPreprocessing!.candidate!, kind: "paired-ownership", status,
			receiptSha256: "d".repeat(64),
			canAdopt: false, blockers: ["Whole-pair coverage remains open."],
			nativeLocations: [{ label: "Too Small Edge", boundsMm: { min: [112,213,314], max: [112,213.5,314.5] } }] };
		update?.(next);
	},
	resetReview: () => update?.(structuredClone(view)),
	setOcct: () => {
		const next = structuredClone(view);
		next.occtPreprocessing = { identity, available: true, canMeasureGaps: true, canUseProtectedHealing: true,
			inventory: { count: 2, complete: true, overlapComplete: true, bodies: [{ index: 0, name: "case" }, { index: 1, name: "cover" }], problems: [] } };
		update?.(next);
	},
	setCandidateReady: (canAdopt=true) => { const next = structuredClone(view); next.cadPreprocessing!.candidate = { ...next.cadPreprocessing!.candidate!, status: "review", message:"Local preparation checks passed; review the verified scope before adoption.", blockers: canAdopt?[]:["Unresolved binding"], details:["Native outside-window air-gap witnesses passed", "Measured candidate volume within tolerance"], canAdopt, reviewId: "review-confirmed" }; update?.(next); },
	setLegacyCandidate: () => { const next = structuredClone(view); next.cadPreprocessing!.candidate = {...next.cadPreprocessing!.candidate!,status:"review",message:"Legacy local receipt remains reviewable.",details:undefined,blockers:[],canAdopt:true,reviewId:"review-confirmed"}; update?.(next); },
	changeIdentity: () => { const next = structuredClone(view); next.modelReview!.identity = "new-review"; next.cadPreprocessing!.identity = "new-review"; next.cadPreprocessing!.sourceSha256 = "c".repeat(64); update?.(next); },
} });
function Harness() {
	const [workflow, setWorkflow] = useState(view), [following, setFollowing] = useState(true);
	const [payload,setPayload]=useState<ViewPayload|undefined>(source),[modelNavigation,setModelNavigation]=useState(0);
	updateSource=available=>{setPayload(available?source:undefined);setModelNavigation(previous=>previous+1);};
	update = setWorkflow;
	async function onAction(action: WorkflowAction) {
		calls.push(action);
		if (action.kind === "cad-occt-inspect") setWorkflow(previous => {
			const finding = { id: "small-edge", message: "Small edge 4", detail: "0.01 mm", boundsMm: [100, 100.01, 200, 200, 300, 300] as [number, number, number, number, number, number] };
			return { ...previous, modelWindow: { ...previous.modelWindow!, cad: [finding] },
				occtPreprocessing: { ...previous.occtPreprocessing!, inspection: { evidenceId: "evidence", complete: true, kernelVersion: "8.0",
					bodyIndex: action.bodyIndex, smallFeatureMm: action.smallFeatureMm, standard: true, exact: false,
					message: "Bounded pcurve repair is available.", canHeal: true, nativeIdentity: "geometry",
					faceCount: 10, edgeCount: 24, problems: [finding] } } };
		});
		if (action.kind === "cad-preprocessing-select") setWorkflow(previous => ({ ...previous, cadPreprocessing: { ...previous.cadPreprocessing!, selectedIssueId: action.issueId } }));
		if (action.kind === "cad-preprocessing-measure-alert") setWorkflow(previous => {
			const next = structuredClone(previous);
			const diagnostic = next.cadPreprocessing!.overlapDiagnostics!.find(row => row.issueId === action.issueId)!;
			diagnostic.alertWindow = {
				code: "BOPAlgo_AlertTooSmallEdge", target: action.target, measurement: {
					...diagnostic.pointWindow!, evidenceId: "native-window", evidenceFile: "native-window.json",
					status: "blocked", volumeMm3: undefined,
					blockers: ["partition-overlap-clip · Source instance 1: The clipped source failed exact native validity."],
					nativeLocations: { total: 1, items: [{ code: "ThermalSim_InvalidClippedFace", kind: "face",
						boundsMm: { min: [112,213,314], max: [112.25,213.25,314.25] }, sourceEntities: [] }] },
					sourceNeighborhood: { centreMm: [112,213,314], searchRadiusMm: .08, sources: [
						{ bodyIndex: 0, partial: false, faces: [], sharedEdges: [] },
						{ bodyIndex: 1, partial: false, faces: [
							{ index: 286, pointMm: [112.01,213,314], distanceMm: .01 },
							{ index: 287, pointMm: [112.02,213,314], distanceMm: .02 },
						], sharedEdges: [{ index: 751, faceIndices: [286,287], pointMm: [112.03,213,314], distanceMm: .03,
							matchingSplineRail: "reversed", joinedSupportDeviationMm: [1e-13, 6e-14] }] },
					] },
				},
			};
			return next;
		});
		if (action.kind === "cad-preprocessing-reject") setWorkflow(previous => ({ ...previous, cadPreprocessing: { ...previous.cadPreprocessing!, candidate: { ...previous.cadPreprocessing!.candidate!, status: "rejected" } } }));
	}
	return <Viewer following={following} canFollow canSelect onSelectView={() => setFollowing(false)} onFollowStep={() => setFollowing(true)} payload={payload} modelNavigation={modelNavigation} onShowWorkflowModel={()=>{sourceRequests++;}} modelWindow={workflow.modelWindow} reviewController={{ project, taskId, view: workflow, disabled: false, stopping: false, onAction }}/>
}
createRoot(document.getElementById("root")!).render(<Harness/>);
