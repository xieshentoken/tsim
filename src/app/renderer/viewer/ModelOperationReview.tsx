import { CadPreprocessingReview } from "../workflow/CadPreprocessingReview.tsx";
import { OcctPreprocessingPanel } from "../workflow/OcctPreprocessingPanel.tsx";
import { occtReviewTarget } from "../../shared/occt-preprocessing.ts";
import { CadHealingComparison } from "../workflow/CadHealingComparison.tsx";
import type { useCadPreprocessingView } from "./useCadPreprocessingView.ts";
import { cadIssueFocus } from "./cadPreprocessingDisplay.ts";
import type { CadPreprocessingBinding } from "../../shared/cad-preprocessing.ts";
import type { SceneFocus } from "./modelWindowFocus.ts";
import { LocalInterfaceReview } from "../workflow/LocalInterfaceReview.tsx";
import type { useInterfaceSurface } from "./useInterfaceSurface.ts";
import { CandidateMeshReview } from "../workflow/CandidateMeshReview.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WorkflowReviewController } from "../workflow/SimulationWorkflowCard.tsx";
import { GuidedRepairReview } from "../workflow/GuidedRepairReview.tsx";
import { GuidedMeshReview } from "../workflow/GuidedMeshReview.tsx";
import { CadRepairCard } from "../workflow/CadRepairCard.tsx";
import type { WorkflowPreviewModel } from "../../shared/simulation-workflow.ts";
import type { useDomainReview } from "./useDomainReview.ts";
import { DomainReviewDetails } from "./DomainReviewDetails.tsx";
import { MeshRepairReview } from "../workflow/MeshRepairReview.tsx";
import type { ViewBounds } from "../../shared/model-window.ts";
import { CaseMeshEvidence } from "../workflow/CaseMeshEvidence.tsx";
import { firstUnconfirmedModelReview, modelReviewLabels as labels, type ModelReviewStep } from "../../shared/model-operation-review.ts";

export interface ModelReviewNavigation { identity: string; step: ModelReviewStep; targetId?: string; request: number; openOnly?: boolean; }
const isDomainStep = (step: ModelReviewStep) => step === "domains" || step === "ports" || step === "interfaces";
export function ModelOperationReview({ controller, domains, inspection, onPreview, onShowMesh, onLocateMesh, navigation, onLocateTarget, candidatePreview, interfaceSurface, onInterfaceSource, cadComparison, onCadLocate, onCadSource, onCadInspectBinding }: {
	cadComparison?:ReturnType<typeof useCadPreprocessingView>; onCadLocate?(focus:SceneFocus):void; onCadSource?():void; onCadInspectBinding?(binding:CadPreprocessingBinding):void;
	controller: WorkflowReviewController; domains: ReturnType<typeof useDomainReview>; inspection?: ReactNode;
	onPreview?: (model: WorkflowPreviewModel) => void; navigation?: ModelReviewNavigation; onLocateTarget?(step: "inspection" | "mesh", id?: string): void;
	interfaceSurface?:ReturnType<typeof useInterfaceSurface>; onInterfaceSource?():void;
	candidatePreview?: ReturnType<typeof import("./useCandidateMeshView.ts").useCandidateMeshView>;
	onShowMesh?(): void; onLocateMesh?(id: string, bounds: ViewBounds): void;
}) {
	const { view, disabled, onAction } = controller;
	const review = view.modelReview;
	const [tab, setTab] = useState<keyof typeof labels>("inspection");
	const navigationIssue = view.cadPreprocessing?.issues.find(issue => issue.id === navigation?.targetId);
	const agentCadTarget = navigation?.identity === review?.identity && navigation?.step === "inspection" ? occtReviewTarget(navigation.targetId) : undefined;
	const handledNavigation = useRef<string>(undefined);
	useEffect(() => {
		if (!navigation || navigation.identity !== review?.identity) return;
		const navigationKey = JSON.stringify([navigation.identity, navigation.request, !!navigationIssue]);
		if (handledNavigation.current === navigationKey) return;
		handledNavigation.current = navigationKey;
		// A late Pi preparation reply can repeat the issue the user is already comparing.
		// Its navigation request must not cancel that newer manual preview intent.
		if (navigation.step === "inspection" && navigationIssue && cadComparison?.issueId === navigationIssue.id && (cadComparison.pending || cadComparison.shown)) return;
		setTab(navigation.step);interfaceSurface?.hide();cadComparison?.hide();
		if (navigation.openOnly) {
			if (navigation.step !== "mesh") candidatePreview?.hide();
			if (!isDomainStep(navigation.step)) domains.hide();
			return;
		}
		if(navigation.targetId==="local-interface" || agentCadTarget){domains.hide();return;}
		if (navigationIssue) { const focus = cadIssueFocus(navigationIssue, navigation.request); domains.hide(); onCadSource?.(); if (focus) onCadLocate?.(focus); return; }
		if (isDomainStep(navigation.step)) { if (!review.domainFailure) void domains.load(); }
		else { domains.hide(); onLocateTarget?.(navigation.step as "inspection" | "mesh", navigation.targetId); }
	}, [navigation?.request, !!navigationIssue]);
	useEffect(() => {
		if (!navigation?.targetId || navigation.targetId==="local-interface" || !domains.data || navigation.identity !== review?.identity) return;
		if (navigation.step === "domains") domains.selectRegion(navigation.targetId);
		if (navigation.step === "ports") domains.selectFace(navigation.targetId);
		if (navigation.step === "interfaces") domains.selectInterface(navigation.targetId);
	}, [navigation?.request, domains.data]);
	if (!review) return null;
	const geometryName = view.previewModels?.find(model => model.file === review.geometryFile)?.name ?? view.draft.model?.name ?? review.geometryFile.split(/[\\/]/).at(-1);
	const step = review.steps.find(row => row.step === tab);
	const reviewGrid = view.currentReviewGrid?.status === "current" ? view.currentReviewGrid.selection : undefined;
	const hasCheckedGrid = !!reviewGrid && !view.checkedMesh && review.steps.find(row => row.step === "mesh")?.status !== "confirmed";
	const settings = view.setup?.spec ?? view.reviewSpec;
	const model = (file?: string) => view.previewModels?.find(row => row.file === file);
	const canPrepare = view.setup && !view.checkedMesh && view.execution?.stage !== "mesh_ready" && view.execution?.stage !== "preparing" &&
		(!view.guidedMesh || !!view.guidedMesh.selected || !!view.guidedMesh.chatSelected) && !["blocked", "decision"].includes(view.guidedRepair?.status ?? "") &&
		!firstUnconfirmedModelReview(review);
	return <section className="model-operation-review" aria-label="Model operation review" data-review-identity={review.identity} data-review-step={tab}>
		<header><strong>Model operation review</strong><small title={review.geometryFile}>{geometryName}</small></header>
		<nav aria-label="Model review stages">{review.steps.map(row => <button key={row.step} aria-pressed={tab === row.step} onClick={() => { interfaceSurface?.hide(); cadComparison?.hide(); if (row.step !== "mesh") candidatePreview?.hide(); if (!isDomainStep(row.step)) domains.hide(); setTab(row.step); }}>
			{labels[row.step]} {row.step === "mesh" && hasCheckedGrid ? <span aria-label="Review grid checked; final mesh acceptance pending">· grid checked</span> : <span aria-label={row.status}>{row.status === "confirmed" ? "✓" : row.status === "blocked" ? "!" : row.status === "unavailable" ? "—" : "·"}</span>}
		</button>)}</nav>
		<div className="model-operation-content">
			<p role="status">{tab === "mesh" && hasCheckedGrid ? `The selected review grid passed strict checks in all ${reviewGrid!.regions.length} regions (${reviewGrid!.cells.toLocaleString()} cells). CAD fidelity and physical contacts still require review for final mesh acceptance.` : step?.message}</p>
			{interfaceSurface&&(tab==="inspection"||tab==="interfaces"||tab==="mesh")&&<LocalInterfaceReview reveal={navigation?.targetId==="local-interface"&&navigation.step===tab} controller={controller} surface={interfaceSurface} onSource={onInterfaceSource} onLocate={onLocateMesh} operation={tab==="inspection"?"junction":tab==="interfaces"?"contacts":"refinement"}/>}
			{controller.error && <p role="alert" className="msg-error">{controller.error}</p>}
			{tab === "inspection" && <>
				<OcctPreprocessingPanel controller={controller} reconstructionTarget={navigationIssue?.id}
					agentTarget={agentCadTarget} navigationRequest={navigation?.request}
					onSwitch={() => cadComparison?.hide()}
					onLocate={id => { cadComparison?.hide(); interfaceSurface?.hide(); domains.hide(); onLocateTarget?.("inspection", id); }}>
					{cadComparison && view.cadPreprocessing && <CadPreprocessingReview controller={controller} comparison={cadComparison} targetId={navigation?.targetId} onSource={onCadSource} onLocate={focus => { onCadSource?.(); onCadLocate?.(focus); }} onInspectBinding={onCadInspectBinding}/>}
				</OcctPreprocessingPanel>
				{!view.occtPreprocessing && cadComparison && <CadPreprocessingReview controller={controller} comparison={cadComparison} targetId={navigation?.targetId} onSource={onCadSource} onLocate={focus => { onCadSource?.(); onCadLocate?.(focus); }} onInspectBinding={onCadInspectBinding}/>}
				{inspection}
				<details><summary>Simulation geometry checks</summary>
					<button disabled={disabled} onClick={() => void onAction({ kind: "model-review-inspect", identity: review.identity })}>Inspect current geometry</button>
				</details>
				{cadComparison && <CadHealingComparison comparison={cadComparison} onClose={onCadSource} />}
				{view.guidedRepair && <GuidedRepairReview key={view.guidedRepair.identity} view={view.guidedRepair} disabled={disabled} onAction={action => void onAction(action)}
					onPreview={pairId => { const preview = view.previewModels?.find(row => row.id === `guided-repair-${pairId}`); if (preview) onPreview?.(preview); }} />}
				{view.cad && <CadRepairCard key={view.cad.plan.id} view={view.cad} disabled={disabled} pending={controller.pending} stopping={controller.stopping} progress={controller.progress}
					onLocateSource={!view.cad.stale && view.cad.plan.sourceSha256===review.sourceSha256 && onLocateMesh ? (id,bounds)=>{onInterfaceSource?.();onLocateMesh(id,bounds);} : undefined}
					onAction={onAction} onPreview={candidate => { const preview = model(candidate ? view.cad?.candidate?.outputFile : view.cad?.plan.sourceFile); if (preview) onPreview?.(preview); else void onAction({ kind: "cad-preview", planId: view.cad!.plan.id, candidate }); }}
					continueCase={view.cad.plan.id === view.preparation?.cadPlanId && view.preparation?.stage === "candidate_review"} />}
			</>}
			{isDomainStep(tab) && <DomainReviewDetails onLocate={onLocateMesh && ((id, bounds) => { onInterfaceSource?.(); onLocateMesh(id, bounds); })} key={review.identity} controller={controller} domains={domains} step={tab}
				openEvidence={navigation?.openOnly && navigation.step === tab ? navigation.request : undefined} />}
			{tab === "mesh" && <>
				<CandidateMeshReview identity={review.identity} review={view.candidateMesh} preview={candidatePreview} disabled={disabled} onAction={action => void onAction(action)} />
				{view.guidedMesh && <GuidedMeshReview view={view.guidedMesh} revision={view.draft.revision} specHash={view.guidedMesh.specHash ?? view.setup?.hash} disabled={disabled} onAction={action => void onAction(action)} spec={settings}
					actual={view.execution?.fingerprint === view.setup?.hash ? view.execution?.mesh : undefined} />}
				{view.execution?.meshFailure && <CaseMeshEvidence onLocate={onLocateMesh} evidence={view.execution.meshFailure} />}
				{view.preparation?.meshFailure && <CaseMeshEvidence onLocate={onLocateMesh} evidence={view.preparation.meshFailure} />}
				{inspection}
				{view.modelWindow?.mesh.status === "local" && <button onClick={() => { domains.hide(); onShowMesh?.(); }}>View native mesh and quality issues</button>}
				{canPrepare && <button className="primary" disabled={disabled} onClick={() => { domains.hide(); void onAction({ kind: "prepare", revision: view.draft.revision, specHash: view.setup!.hash }); }}>Confirm mesh plan and generate mesh</button>}
				{view.preparation && view.setup && <MeshRepairReview key={view.preparation.meshRepair?.id} preparation={view.preparation} revision={view.draft.revision} specHash={view.setup.hash} disabled={disabled} onAction={action => void onAction(action)} onLocate={onLocateMesh} />}
			</>}
			{step?.status === "pending" && <button className="primary" disabled={disabled || (tab !== "inspection" && tab !== "mesh" && !domains.data)} onClick={() => void onAction({ kind: "model-review-confirm", identity: review.identity, step: tab })}>
				{tab === "mesh" ? "Accept checked mesh" : `Confirm ${labels[tab]}`}
			</button>}
			{tab === "inspection" && step?.status === "blocked" && step.canAcknowledge && !step.acknowledged && <button disabled={disabled} onClick={() => void onAction({ kind: "model-review-confirm", identity: review.identity, step: "inspection" })}>Acknowledge reviewed issues</button>}
			{tab === "inspection" && step?.acknowledged && step.status === "blocked" && <p role="status">Issues acknowledged. Geometry defects remain unresolved and continue to block subsequent actions.</p>}
			{step?.status === "confirmed" && <p role="status">This step is confirmed. Review it again after the model or settings change.</p>}
		</div>
	</section>;
}
