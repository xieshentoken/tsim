import { CadRepairTriageDetails } from "./CadRepairTriageDetails.tsx";
import { CadSupportWitness } from "./CadSupportWitness.tsx";
import type { LocateMeshSite } from "./CaseMeshEvidence.tsx";
import type { CadRepairView } from "../../shared/cad-workflow.ts";
import { MESH_STAGE_LABELS } from "../../shared/mesh-progress.ts";

const exactResult = (status?: boolean) => status === undefined ? undefined : status ? "exact geometry passed" : "exact geometry failed";
const micrometers = (mm: number) => `${Number((mm * 1000).toPrecision(7)).toLocaleString(undefined, { maximumSignificantDigits: 7 })} µm`;
const countLabel = (count: number | undefined, name: string) => count === undefined ? undefined : `${count} ${name}`;

export function CadRepairFailure({ failure, plan, onLocate }: { failure: NonNullable<CadRepairView["failure"]>; plan: CadRepairView["plan"]; onLocate?:LocateMeshSite }) {
	const names = plan.strategy === "edge-surface-reconstruction" ? new Map(plan.bodies.map(body => [body.index, body.cadName])) : undefined;
	return <details>
		<summary>Repair diagnostics</summary>
		<p>{MESH_STAGE_LABELS[failure.phase as keyof typeof MESH_STAGE_LABELS] ?? failure.phase}</p>
		{failure.runtimeStatus === "timeout" && <p>The worker timed out. Unmeasured checks remain unknown.</p>}
		{failure.runtimeStatus === "stopped" && <p>The worker was stopped. Unmeasured checks remain unknown.</p>}
		{failure.runtimeStatus === "dependency" && <p>The worker could not load a dependency. Unmeasured checks remain unknown.</p>}
		{failure.evidenceFile && <p>{failure.evidenceFile}</p>}
		{failure.diagnosticNote && <p role="status">{failure.diagnosticNote}</p>}
		{failure.diagnostics && <CadRepairTriageDetails report={failure.diagnostics} onLocate={onLocate} />}
		{!failure.diagnostics && failure.reconstruction?.candidatePublished === false && <p>No STEP candidate was published.</p>}
		{!failure.diagnostics && failure.reconstruction?.bodyChecks?.map(body => {
			const native = [exactResult(body.nativeExact), countLabel(body.nativeFailedFaces, "failing faces")].filter(Boolean);
			const readback = body.readback;
			const exchanged = readback && [exactResult(readback.exact), countLabel(readback.failedFaces, "mapped failing faces"),
				countLabel(readback.unmatchedFaces, "unmapped failing faces"), countLabel(readback.failedEdges, "mapped failing edges"),
				countLabel(readback.toleranceIncreases, "tolerance increases")].filter(Boolean);
			return <div key={body.bodyIndex}>
				<strong>{names?.get(body.bodyIndex) ?? "CAD instance"} · body index {body.bodyIndex}</strong>
				{native.length > 0 && <p>Native reconstruction · {native.join(" · ")}</p>}
				{exchanged && exchanged.length > 0 && <p>Default STEP readback · {exchanged.join(" · ")}</p>}
				{!!body.approvedExteriorTrims?.length && <ul aria-label="Approved exterior trims">
					{body.approvedExteriorTrims.map(trim => <li key={`${trim.edgeIndex}:${trim.targetFaceIndex}`}>
						Edge {trim.edgeIndex} · editable face {trim.targetFaceIndex} · native 2D trim deviation {micrometers(trim.nativeResidualMm)}
						{ ` · original tolerance ${micrometers(trim.sourceToleranceMm)}` }
						{trim.readback && ` · default STEP trim ${trim.readback.passed ? "passed" : "failed"} at ${micrometers(trim.readback.residualMm)}`}
					</li>)}
				</ul>}
				{!!body.approvedConicGuides?.length && <ul aria-label="Approved trim edges">
					{body.approvedConicGuides.map(guide => <li key={guide.edgeIndex}>
						Edge {guide.edgeIndex} · {guide.passed ? "passed" : "failed"} default STEP readback
						 · original tolerance {micrometers(guide.originalToleranceMm)}
						 · measured deviation {micrometers(guide.observedDeviationMm)}
						 · readback tolerance {micrometers(guide.receiverToleranceMm)}
					</li>)}
				</ul>}
			</div>;
		})}
		{!failure.diagnostics && failure.reconstruction && <details>
			<summary>Partial native reconstruction findings</summary>
			{failure.reconstruction.stage && <p>{failure.reconstruction.stage.replaceAll("-", " ")}</p>}
			<pre>{JSON.stringify(failure.reconstruction.details, null, 2).slice(0, 12_000)}</pre>
		</details>}
		{!failure.diagnostics && failure.validity?.bodies.map(body => <div key={body.bodyIndex}>
			<p><strong>{body.name}</strong> · {body.instancePath.join(" / ")}</p>
			<p>Standard {body.standard ? "passed" : "failed"} · Exact {body.exact ? "passed" : "failed"} · {body.failedFacesObserved} affected faces</p>
			<p>{body.policy.reason}</p>
			<ul>{body.faces.slice(0, 8).map(face => <li key={face.faceIndex}>Face {face.faceIndex} · {face.surfaceKind}
				{face.edges.slice(0, 3).map(edge => <div key={edge.edgeIndex}>
					Edge {edge.edgeIndex} · tolerance {edge.toleranceMm.toPrecision(4)} mm
					{edge.deviation && ` · deviation ${edge.deviation.maxDeviationMm.toPrecision(4)} mm`}
					<CadSupportWitness evidence={edge.analyticSupport} id={`support-${body.bodyIndex}-${face.faceIndex}-${edge.edgeIndex}`} onLocate={onLocate}/>
				</div>)}
			</li>)}</ul>
		</div>)}
	</details>;
}
