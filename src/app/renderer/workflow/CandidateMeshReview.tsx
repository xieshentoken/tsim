import { CartesianMeshActions } from "./CartesianMeshActions.tsx";
import { CandidateGeometryMetrics } from "./CandidateGeometryMetrics.tsx";
import { SourceContactAuditReview } from "./SourceContactAuditReview.tsx";
import { useState } from "react";
import type { CandidateMeshReview as Review, CandidateMeshAction } from "../../shared/candidate-mesh.ts";

export function CandidateMeshReview({ identity, review, disabled, onAction, preview }: {
	identity: string; review?: Review; disabled: boolean; onAction(action: CandidateMeshAction): void; preview?: ReturnType<typeof import("../viewer/useCandidateMeshView.ts").useCandidateMeshView>;
}) {
	const [patch,setPatch] = useState("");
	const nativeWorking = review?.status === "generating" || review?.status === "checking";
	const working = nativeWorking || review?.sourceContactAudit?.status === "running";
	return <section aria-label="Candidate mesh geometry checks" className="workflow-identity">
		<h4>Candidate mesh geometry checks</h4>
		<p>Generate an orthogonal Cartesian candidate from the current STEP and declared regions, or select an existing source-bound candidate. Checks cover topology and cell geometry. Geometry, contact and thermal acceptance remain separate.</p>
		<CartesianMeshActions identity={identity} review={review} disabled={disabled} onAction={onAction}/>
		{review && <>
			<SourceContactAuditReview review={review} disabled={disabled} onAction={onAction} />
			{review.caseDir && preview && <div>
				<label>Candidate surface <select value={patch} disabled={working||preview.pending} onChange={event=>setPatch(event.target.value)}><option value="">Whole assembly material surfaces</option>{review.boundaries?.filter(p=>p.faces>0).map(p=><option key={`${p.region}/${p.name}`} value={JSON.stringify({region:p.region,patch:p.name})}>{p.region} / {p.name} · {p.faces.toLocaleString()} faces</option>)}</select></label>
				<button disabled={working||preview.pending} onClick={()=>void preview.show(patch?JSON.parse(patch):undefined)}>View sampled candidate surface</button>
				{preview.shown&&<button onClick={preview.hide}>Return to STEP view</button>}{preview.pending&&<button onClick={preview.hide}>Cancel surface preview</button>}
				{preview.payload?.bundle.previewNote&&<p role="status">{preview.payload.bundle.previewNote}</p>}{preview.pending&&<p role="status">Reading and sampling actual candidate boundary polygons…</p>}{preview.error&&<p role="alert">{preview.error}</p>}
				<p>Approximate display of bounded native polygon samples. Whole assembly view hides the air enclosure; select a boundary patch to inspect a covered material interface.</p>
			</div>}
			<CandidateGeometryMetrics review={review} />
			<p role="status">{review.status}: {review.message}</p>
			{review.caseDir && <p>Candidate: <code>{review.caseDir}</code></p>}
			<p>{review.regions.length} declared regions{review.cells !== undefined && ` · ${review.cells.toLocaleString()} cells`}</p>
			{review.quality && <><p>{review.quality.regions.filter(r => r.status === "passed").length}/{review.regions.length} regions passed strict checks</p>
				<table><thead><tr><th>Region</th><th>Strict result</th><th>Cells</th><th>Failed checks</th><th>Measured minimum determinant</th></tr></thead><tbody>{review.quality.regions.map(r => <tr key={r.name}><td>{r.name}</td><td>{r.status}</td><td>{r.cells?.toLocaleString() ?? "Unknown"}</td><td>{r.failedChecks ?? (r.status === "passed" ? 0 : "Incomplete")}</td><td>{r.metrics?.minDeterminant===undefined?"Not measured":Number(r.metrics.minDeterminant.toPrecision(6)).toString()}</td></tr>)}</tbody></table>
				{review.quality.problems.map((problem, index) => <p key={index}>{problem}</p>)}</>}
			{review.boundaries && <details><summary>{review.boundaries.length} boundary patches and interface face counts</summary><table><thead><tr><th>Region</th><th>Patch</th><th>Faces</th><th>Neighbour</th></tr></thead><tbody>{review.boundaries.map(p => <tr key={`${p.region}/${p.name}`}><td>{p.region}</td><td>{p.name}</td><td>{p.faces.toLocaleString()}</td><td>{p.neighbour ?? "External"}</td></tr>)}</tbody></table></details>}
			<details><summary>Candidate identity and evidence</summary><p>STEP SHA-256: <code>{review.sourceSha256}</code></p><p>Current review settings SHA-256: <code>{review.settingsSha256}</code></p>{review.meshSha256 && <p>Checked mesh SHA-256: <code>{review.meshSha256}</code></p>}<p>Receipt: <code>{review.receiptFile}</code></p>{review.strictReceiptFile&&<p>Retained strict-run receipt: <code>{review.strictReceiptFile}</code></p>}{review.logFile && <p>Native log: <code>{review.logFile}</code></p>}</details>
		</>}
	</section>;
}
