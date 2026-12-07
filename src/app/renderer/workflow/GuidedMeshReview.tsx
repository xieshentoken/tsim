import type { GuidedMeshView } from "../../shared/guided-mesh.ts";
import type { WorkflowAction } from "../../shared/simulation-workflow.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import type { MeshReport } from "../../../engine/types.ts";

export function GuidedMeshReview({ view, revision, specHash, disabled, onAction, spec, actual }: {
	view: GuidedMeshView; revision: number; specHash?: string; disabled: boolean;
	onAction(action: WorkflowAction): void; spec?: SimulationSpec; actual?: MeshReport;
}) {
	const regionName = (name: string) => {
		const body = spec?.geometry.kind === "cad" ? spec.geometry.bodies.find(body => body.id === name) : undefined;
		return body ? `${body.cadName} (${name})` : name;
	};
	return <section className="workflow-review" aria-label="Mesh resolution decision">
		<h3>Mesh resolution</h3>
		<p>Coarse, medium, and fine use the same mesh estimates and parameters as the chat tools. Estimated cell counts and solver memory do not establish actual mesh quality; the generated mesh must pass strict checks.</p>
		{view.selected ? <p role="status">Selected: {view.selected.label} · {view.selected.scheme}
			{view.selected.cellSizeMm !== undefined && ` · Target size ${view.selected.cellSizeMm} mm`}
			{view.selected.layers !== undefined && ` · ${view.selected.layers} layers`}
			{` · Estimated ${view.selected.cells.toLocaleString()} cells`}</p>
			: view.chatSelected && spec ? <p role="status">Selected in chat: {spec.mesh.mesher} · {spec.mesh.resolution}
				{spec.mesh.cellSizeMm !== undefined && ` · Target size ${spec.mesh.cellSizeMm} mm`}</p>
			: <p role="status">Estimate and select a mesh resolution, then confirm the setup to generate it.</p>}
		{!view.report && <button disabled={disabled || !specHash} onClick={() => specHash && onAction({ kind: "guided-mesh-estimate", revision, specHash })}>{view.selected || view.chatSelected ? "Reestimate and change mesh resolution" : "Estimate coarse / medium / fine meshes"}</button>}
		{view.problem && <p role="alert">{view.problem}</p>}
		{view.report && <>
			<ul>{view.report.options.map(option => <li key={option.id}>
				<strong>{option.label}</strong> · {option.available ? `Estimated ${option.cells.toLocaleString()} cells · ${option.memoryGB} GB solver memory` : option.reason}
				<p>{option.detail}{!option.fits && option.available && ` ${option.reason ?? "Exceeds budget"}`}</p>
				{option.cellSizeMm !== undefined && <p>Target size {option.cellSizeMm} mm{option.layers !== undefined && ` · ${option.layers} layers`}</p>}
				<button disabled={disabled || !specHash || !option.available || !option.fits} onClick={() => specHash && onAction({
					kind: "guided-mesh-select", revision, specHash, identity: view.identity, optionId: option.id,
				})}>Select {option.label}</button>
			</li>)}</ul>
			{view.report.notes.map(note => <p key={note}>{note}</p>)}
		</>}
		{actual && <>
			<p>Actual mesh: {actual.cells.toLocaleString()} cells · {actual.regions.length} regions · {actual.checkMeshPassed ? "Strict checks passed" : "Checks failed"}</p>
			{spec?.mesh.cellSizeMm !== undefined && <p>Selected target size {spec.mesh.cellSizeMm} mm.</p>}
			{actual.resolutionEvidence?.regions.map(region => <div key={region.name}>
				{region.status === "measured" ? <>
					<p>{regionName(region.name)} · Measured edge lengths {region.minEdgeMm!.toPrecision(5)}–{region.maxEdgeMm!.toPrecision(5)} mm</p>
					<ul>{region.axes!.map(axis => <li key={axis.axis}>{axis.axis.toUpperCase()} direction: {axis.extentMm.toPrecision(5)} mm / {axis.layers} layers · Spacing {axis.minSpacingMm.toPrecision(5)}–{axis.maxSpacingMm.toPrecision(5)} mm</li>)}</ul>
				</> : <p>{regionName(region.name)} · Local sizes and cells across thin layers were not measured: {region.reason}</p>}
			</div>)}
			{!actual.resolutionEvidence && <p>Actual local sizes and cells across thin layers were not measured.</p>}
			<p>For complete axis-aligned rectangular regions, directional layer counts can be measured from the saved mesh. For unstructured meshes, bounding boxes and target sizes cannot establish local thin-layer resolution. Passing strict quality checks still requires mesh convergence verification.</p>
			{actual.quality && <details><summary>Actual strict mesh quality</summary><pre>{JSON.stringify(actual.quality, null, 2)}</pre></details>}
		</>}
	</section>;
}
