import type { InterfaceProposal } from "./interface-repair.ts";
import type { OverlapSourceNeighborhood } from "../../engine/cad/local-overlap.ts";

export interface CadPreprocessingIssue {
	id:string; title:string; severity:"warning"|"error"|"info";
	kind:"material-conflict"|"positive-gap"|"partition-volume"|"diagnostic";
	regions:string[]; pointMm?:[number,number,number]; boundsMm?:{min:[number,number,number];max:[number,number,number]};
	bodyIndices?:number[]; face?:{bodyIndex:number;faceIndex:number;trianglesMm:number[]};
	actualMaterials?:string[]; expectedMaterial?:string; toleranceMm?:number;
	precision:"point"|"bounds"|"face"|"unknown";
	evidence:{label:string;sourceSha256:string;file?:string;sha256?:string;scope:string};
	proposal?:InterfaceProposal;
	pairedRepair?: { ownerRegion: string; windows: number };
	protection:string[];
}
export interface CadPreprocessingBinding {
	id:string; label:string; sourceRegion:string; candidateRegion?:string;
	sourceBodyIndices?:number[];
	candidateFaceId?:string;
	status:"verified"|"unresolved"|"protected"; choices:string[];
}
export interface CadPreprocessingCandidate {
	id:string; issueId:string; runId:string;
	kind?: "paired-ownership";
	status:"running"|"blocked"|"review"|"adopted"|"rejected"|"stale";
	message:string; blockers:string[]; details?:string[]; receiptSha256?:string; canAdopt:boolean; canPreview?:boolean;
	nativeLocations?: Array<{ label: string; boundsMm: NonNullable<CadPreprocessingIssue["boundsMm"]> }>;
	bindings:CadPreprocessingBinding[]; reviewId?:string; scope:string;
}
export interface CadPreprocessingFeedback {
	id:string; identity:string; taskId:string; sourceSha256:string; settingsSha256:string;
	candidateId?:string; issueId:string; action:"selected"|"measured"|"generated"|"binding"|"reviewed"|"rejected"|"adopted";
	message:string; bindingId?:string; region?:string; createdAt:string;
}
export interface CadOverlapLocation {
	code: string;
	kind: "face" | "edge" | "vertex" | "solid";
	boundsMm: CadOverlapMeasurement["boundsMm"];
	sourceEntities: Array<{ bodyIndex: number; index: number }>;
}
export function canMeasureOverlapLocation(row: CadOverlapLocation) {
	return row.kind === "edge" && row.boundsMm.min.every((min, i) => row.boundsMm.max[i] - min <= .5);
}
export interface CadOverlapMeasurement {
	status:"measured"|"blocked"; boundsMm:{min:[number,number,number];max:[number,number,number]};
	complete:boolean; volumeMm3?:number; repairEligible:boolean; blockers:string[];
	measuredBoundsMm?:Array<{min:[number,number,number];max:[number,number,number]}>;
	unresolvedBoundsMm?:Array<{min:[number,number,number];max:[number,number,number]}>;
	measuredPieceCount?:number;
	independentCoverage?:{method:string;passed:boolean}; sourceControls?:{total:number;verified:number;failedCellChecks:number};
	sourceBoundsMm?:Array<{min:[number,number,number];max:[number,number,number]}>;
	evidenceId:string; evidenceFile:string; measuredCells?:number; unresolvedCells?:number;
	nativeLocations?: { items: CadOverlapLocation[]; total: number };
	nativeLocationsError?: string;
	sourceNeighborhood?: OverlapSourceNeighborhood;
	sourceNeighborhoodError?: string;
}
export interface CadOverlapDiagnostic {
	issueId:string; settingsSha256:string; sourceSha256:string; issueSha256:string; createdAt:string;
	bodyIndices:[number,number]; whole:CadOverlapMeasurement; pointWindow?:CadOverlapMeasurement; pointWindowError?:string;
	alertWindow?: { measurement: CadOverlapMeasurement; code: string; target?: CadOverlapAlertTarget };
}
export interface CadOverlapAlertTarget {
	scope: "whole" | "pointWindow";
	evidenceId: string;
	index: number;
}
export interface CadPreprocessingView {
	identity:string; sourceSha256:string; taskId:string; settingsSha256:string;
	issues:CadPreprocessingIssue[]; selectedIssueId?:string; candidate?:CadPreprocessingCandidate;
	feedback?:CadPreprocessingFeedback;
	overlapDiagnostics?:CadOverlapDiagnostic[];
}
export type CadPreprocessingAction =
	| {kind:"cad-preprocessing-select"|"cad-preprocessing-generate";identity:string;issueId:string}
	| {kind:"cad-preprocessing-generate-pair";identity:string;issueId:string}
	| {kind:"cad-preprocessing-measure-overlap";identity:string;issueId:string}
	| {kind:"cad-preprocessing-measure-alert";identity:string;issueId:string;target:CadOverlapAlertTarget}
	| {kind:"cad-preprocessing-bind";identity:string;candidateId:string;bindingId:string;region:string}
	| {kind:"cad-preprocessing-review"|"cad-preprocessing-reject"|"cad-preprocessing-cancel-pair"|"cad-preprocessing-restore-pair";identity:string;candidateId:string}
	| {kind:"cad-preprocessing-adopt";identity:string;candidateId:string;reviewId:string};
