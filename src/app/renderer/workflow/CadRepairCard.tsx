import { cadAdoptionSetupGuidance, cadFailureGuidance } from "../../shared/cad-failure-guidance.ts";
import { useState } from "react";
import type { CadRepairView } from "../../shared/cad-workflow.ts";
import type { WorkflowAction } from "../../shared/simulation-workflow.ts";
import { meshStageLabel, type MeshProgressUpdate } from "../../shared/mesh-progress.ts";

import { ReconstructionScope, ReconstructionVerification } from "./CadReconstructionDetails.tsx";
import { CadRepairFailure } from "./CadRepairFailure.tsx";
import type { LocateMeshSite } from "./CaseMeshEvidence.tsx";

const labels: Record<CadRepairView["stage"], string> = {
	review: "Review repair plan",
	repairing: "Creating candidate",
	candidate: "Review candidate",
	blocked: "Blocked",
	cancelled: "Cancelled",
	interrupted: "Interrupted",
	adopted: "Candidate adopted",
	meshing: "Checking strict mesh",
	mesh_verified: "Strict mesh checks passed",
	mesh_failed: "Mesh checks failed",
};

export function cadRepairStatus(view: CadRepairView) {
	return view.stale ? "Review expired" : labels[view.stage];
}

interface Props {
	view: CadRepairView;
	disabled: boolean;
	stopping: boolean;
	pending?: WorkflowAction["kind"];
	progress?: MeshProgressUpdate;
	continueCase?: boolean;
	onAction: (action: WorkflowAction) => Promise<void>;
	onPreview?: (candidate: boolean) => void;
	onLocateSource?: LocateMeshSite;
}

export function CadRepairCard({ view, disabled, stopping, pending, progress, continueCase, onAction, onPreview, onLocateSource }: Props) {
	const { plan, candidate, stage, stale, problem, adoptionProblem, meshSetupProblems, meshSpecHash, meshRevision, mesh } = view;
	const settings = view.settings ?? plan.settings;
	const [acknowledged, setAcknowledged] = useState<string>();
	const [separationHash, setSeparationHash] = useState<string>();
	const reviewed = !!view.adoptionReviewId && acknowledged === view.adoptionReviewId;
	const separated = !!meshSpecHash && separationHash === meshSpecHash;
	const active = stage === "repairing" || stage === "meshing" || pending === "cad-create-candidate" || pending === "cad-prepare-mesh";
	const unavailable = disabled || active || !!stale;
	const issue = problem ?? adoptionProblem;
	const setupGuidance = !problem && candidate && stage === "candidate" && adoptionProblem ? cadAdoptionSetupGuidance(adoptionProblem) : undefined;
	const issueSummary = issue ? setupGuidance ?? (problem ? cadFailureGuidance(problem) : adoptionProblem) : undefined;
	const values = (list: number[]) => list.map(n => Number(n.toPrecision(10))).join(", ");
	const overlap = plan.strategy === undefined || plan.strategy === "overlap-trim" ? plan.measuredOverlap : undefined;
	const preview = (candidate: boolean) => onPreview ? onPreview(candidate) : void onAction({ kind: "cad-preview", planId: plan.id, candidate });
	return <div className="simulation-workflow cad-review">
		<div className="workflow-content">
			<p>{plan.description}</p>
			<dl className="cad-review-properties">
				{plan.strategy === "edge-surface-reconstruction" ? <ReconstructionScope plan={plan} />
					: plan.strategy === "protected-healing" ? <div>
					<dt>{plan.operation.method === "sew" ? "Sew approved free edges" : "Unify adjacent planar faces"}</dt>
					<dd>{plan.body.cadName} · native faces {plan.operation.selectedFaceIndices.join(", ")} · {plan.operation.toleranceMm} mm</dd>
					{plan.operation.approvedFreeEdgePairs?.map(([a, b]) => <dd key={a}>Free edges {a} and {b}</dd>)}
				</div>
					: plan.strategy === "pcurve-reprojection" ? <div>
					<dt>Repair parameter curves</dt><dd>{plan.body.cadName} · {plan.instancePath.join(" / ")}</dd>
				</div> : <>
					<div><dt>Keep</dt><dd>{plan.retain.cadName} · instance {plan.retain.index + 1}</dd></div>
					<div><dt>Trim</dt><dd>{plan.trim.cadName} · instance {plan.trim.index + 1}</dd></div>
				</>}
				{plan.strategy !== "edge-surface-reconstruction" &&
					<div><dt>Repair window, XYZ in mm</dt><dd>{values(plan.boundsMm.min)} to {values(plan.boundsMm.max)}</dd></div>}
				{overlap && <div><dt>Verified overlap</dt><dd>{Number(overlap.manifest.volumeMm3.toPrecision(8))} mm³</dd></div>}
			</dl>
			{plan.strategy === "edge-surface-reconstruction" && plan.pcurveFit && <p>
				Search targets for E{plan.pcurveFit.settings.edgeIndex} · {plan.pcurveFit.settings.targets
					.map(target => `F${target.faceIndex}: ${Number(target.targetMm.toPrecision(7))} mm`).join(" · ")}
			</p>}
			{overlap && <details className="workflow-identity">
				<summary>Measured overlap and protections</summary>
				<ul>{overlap.manifest.components.map(({ boundsMm, volumeMm3 }, index) => <li key={index}>
					{Number(volumeMm3.toPrecision(8))} mm³ · XYZ {values(boundsMm.min)} to {values(boundsMm.max)} mm
				</li>)}</ul>
				<p>{overlap.manifest.protectedTrim.faceIndices.length} protected faces · {overlap.manifest.protectedTrim.edgeIndices.length} protected edges</p>
				<p>Overlap evidence {overlap.manifest.overlapEvidenceId}</p>
				<p>Generated protection JSON SHA-256 <code>{overlap.sha256}</code></p>
			</details>}
			<details className="workflow-identity">
				<summary>Source and evidence</summary>
				<p>{plan.sourceFile}</p>
				<code>{plan.sourceSha256}</code>
				<p>Probe {plan.probeEvidenceId} · Setup revision {plan.workflowRevision}</p>
				{(plan.strategy === "pcurve-reprojection" || plan.strategy === "edge-surface-reconstruction" || plan.strategy === "protected-healing") &&
					<p>Native validity evidence {plan.cadValidityEvidenceId}</p>}
				{plan.strategy === "edge-surface-reconstruction" && plan.protectionAttachment &&
					<p>Protection attachment SHA-256 <code>{plan.protectionAttachment.sha256}</code></p>}
				<code>{plan.specHash}</code>
			</details>
			{stale && <p className="msg-error" role="alert">{stale}</p>}
			{issue && <div className={setupGuidance ? "workflow-review" : "msg-error"} role={setupGuidance ? "status" : "alert"}><p>{issueSummary}</p><details><summary>{problem ? "Native diagnostic details" : "Adoption review details"}</summary><pre>{issue}</pre></details></div>}
			{view.failure && <CadRepairFailure failure={view.failure} plan={plan} onLocate={onLocateSource} />}
			{candidate && <details className="workflow-identity">
				<summary>Candidate verification</summary>
				<p>{candidate.bodyMapping.length.toLocaleString()} mapped instances</p>
				{candidate.schemaVersion === 4 ? <ReconstructionVerification result={candidate} />
					: candidate.schemaVersion === 5 ? <p>Closed native shell and exact STEP readback passed. {candidate.faceCorrespondence.length} source faces have verified two-way coverage.</p>
					: candidate.schemaVersion === 3 ? <>
					<p>Exact native and STEP readback checks passed. Native tolerances preserved.</p>
					<ul>{candidate.verification.reprojected.map(row => <li key={`${row.faceIndex}/${row.edgeIndex}`}>
						Face {row.faceIndex} · edge {row.edgeIndex} · deviation {row.deviationBeforeMm.toPrecision(4)} → {row.deviationAfterMm.toPrecision(4)} mm
					</li>)}</ul>
				</> : <><p>{candidate.removedVolumeMm3.toPrecision(5)} mm³ removed · {candidate.residualOverlapMm3} mm³ remaining in selected overlap · {candidate.contactAreaMm2.toPrecision(5)} mm² contact</p>
					{candidate.schemaVersion === 2 && candidate.verification.outsideOwnership && <p>Material occupancy outside the protected scope was verified before and after repair and by independently rereading STEP: both directional differences are 0 mm³{candidate.verification.outsideOwnership.native.sourceEmpty && candidate.verification.outsideOwnership.native.candidateEmpty ? "; both topology sets outside the protected scope were confirmed empty" : ""}.</p>}</>}
				<code>{candidate.outputSha256}</code>
			</details>}
			{!!view.faceRebinding?.length && <div aria-label="Verified face bindings">
				<strong>Verified face bindings</strong>
				<ul>{view.faceRebinding.map(row => <li key={row.id}>{row.id} · {row.sourceFaces} → {row.candidateFaces} faces · {Number(row.areaMm2.toPrecision(6))} mm²</li>)}</ul>
			</div>}
			{["review", "candidate"].includes(stage) && <div>
				<strong>Settings to review</strong>
				{settings.boundaries.length > 0 && <div>Boundaries · {settings.boundaries.join(", ")}</div>}
				{settings.heatSources.length > 0 && <div>Heat sources · {settings.heatSources.join(", ")}</div>}
				{settings.interfaces.length > 0 && <div>Interfaces · {settings.interfaces.map(pair => pair.join(" / ")).join(", ")}</div>}
				{!settings.boundaries.length && !settings.heatSources.length && !settings.interfaces.length && <div>No affected settings are currently assigned.</div>}
			</div>}
			{stage === "candidate" && view.adoptionReviewId && !stale && !adoptionProblem && <label className="cad-review-check">
				<input type="checkbox" checked={reviewed} disabled={unavailable} onChange={event => setAcknowledged(event.target.checked ? view.adoptionReviewId : undefined)} />
				<span>I reviewed the affected settings and approve retaining their assignments on the repaired STEP.</span>
			</label>}
			{active && <p role="status">{progress ? `${meshStageLabel(progress)} · ${Math.floor(progress.elapsedMs / 1000)} s` : labels[stage]}</p>}
			{meshSetupProblems && meshSetupProblems.length > 0 && <ul className="workflow-problems">{meshSetupProblems.slice(0, 8).map((item, index) => <li key={index}>{item}</li>)}</ul>}
			{mesh && <div className="workflow-receipt">
				{mesh.mesh && <p>{mesh.mesh.cells.toLocaleString()} cells · {mesh.mesh.regions.length} regions</p>}
				{plan.strategy === "edge-surface-reconstruction" && mesh.mesh &&
					<p>Mesh evidence covers OpenFOAM quality and shared-face counts by region pair. Local contact footprints and clearance require measurements on the mesh.</p>}
				{mesh.separationEvidence && <p>{mesh.separationEvidence.regions.join(", ")} · zero shared faces verified</p>}
				{mesh.mesh?.conformalInterfaces?.map(link => <div key={link.regions.join("/")}>{link.regions.join(" / ")} · {link.faces.toLocaleString()} shared faces</div>)}
				{mesh.problems.map((item, index) => <p key={index} role="alert">{item}</p>)}
				{mesh.evidenceFile && <details><summary>Mesh evidence</summary>{mesh.evidenceFile}</details>}
			</div>}
			{(view.separableRegions?.length ?? 0) > 1 && ["adopted", "mesh_failed"].includes(stage) && <label className="cad-review-check">
				<input type="checkbox" checked={separated} disabled={unavailable} onChange={event => setSeparationHash(event.target.checked ? meshSpecHash : undefined)} />
				<span>These regions must have zero shared faces: {view.separableRegions!.join(", ")}.</span>
			</label>}
			<div className="workflow-actions">
				<button disabled={active} onClick={() => preview(false)}>Preview source</button>
				{candidate && <button disabled={active} onClick={() => preview(true)}>Preview candidate</button>}
				{stage === "review" && <button className="primary" disabled={unavailable} onClick={() => void onAction({ kind: "cad-create-candidate", planId: plan.id })}>Approve and create candidate</button>}
				{stage === "candidate" && view.currentSetup && (stale || !view.adoptionReviewId) &&
					<button disabled={disabled || active} onClick={() => void onAction({ kind: "cad-review-candidate", planId: plan.id, ...view.currentSetup! })}>Review candidate with current setup</button>}
				{stage === "candidate" && view.adoptionReviewId && <button className="primary" disabled={unavailable || !reviewed || !!adoptionProblem}
					onClick={() => void onAction({ kind: "cad-adopt", planId: plan.id, reviewId: view.adoptionReviewId!, reviewedSettings: reviewed })}>
					{continueCase ? "Adopt STEP and continue mesh checks" : "Adopt repaired STEP"}</button>}
				{meshSpecHash && meshRevision !== undefined && ["adopted", "mesh_failed"].includes(stage) &&
					<button className="primary" disabled={unavailable || !!meshSetupProblems?.length} onClick={() => void onAction({ kind: "cad-prepare-mesh", planId: plan.id, specHash: meshSpecHash, meshRevision, separated })}>Prepare strict mesh</button>}
				{view.canRestoreHealing && <button type="button" disabled={unavailable}
					onClick={() => void onAction({ kind: "cad-occt-restore", planId: plan.id })}>Restore original geometry</button>}
				{(active || ["review", "candidate", "blocked"].includes(stage)) && <button disabled={stopping || (disabled && !active)} onClick={() => void onAction({ kind: "cad-cancel", planId: plan.id })}>{active ? "Stop CAD operation" : "Dismiss review"}</button>}
			</div>
		</div>
	</div>;
}
