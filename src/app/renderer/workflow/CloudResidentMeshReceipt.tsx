import type { CloudJobView } from "../../shared/cloud-job.ts";
import { cloudNumber } from "./CloudJobResourcesForm.tsx";

export function CloudResidentMeshReceipt({ mesh, matchesSetup }: {
	mesh: NonNullable<CloudJobView["residentMesh"]>;
	matchesSetup: boolean;
}) {
	return <section className="cloud-resident-mesh" aria-label="Remote mesh acceptance">
		<h4>Remote mesh acceptance</h4>
		<p><strong>{cloudNumber(mesh.cells)} accepted cells</strong> · Strict checkMesh passed · {mesh.regions.length} regions</p>
		<p>Mesh location <strong>{mesh.targetLabel}</strong></p>
		<p>Mesh job <code>{mesh.jobId}</code></p>
		{!matchesSetup && <p role="status">This receipt belongs to an earlier setup.</p>}
		<details>
			<summary>Mesh acceptance evidence</summary>
			<ul>{mesh.regions.map(region => <li key={region.name}>
				{region.name} · {cloudNumber(region.cells)} cells
			</li>)}</ul>
			<p>The receipt binds the checked geometry, boundaries and region interfaces to this job.</p>
			<p>{cloudNumber(mesh.meshFiles)} mesh files covered by the receipt</p>
			<p>Receipt SHA-256 <code>{mesh.receiptSha256}</code></p>
		</details>
	</section>;
}
