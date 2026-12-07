import type { CadAnalyticSupportEvidence } from "../../../engine/cad/cad-validity.ts";
import type { LocateMeshSite } from "./CaseMeshEvidence.tsx";

export function CadSupportWitness({ evidence, id, onLocate }: {
	evidence?: CadAnalyticSupportEvidence; id:string; onLocate?:LocateMeshSite;
}) {
	if (evidence?.status !== "exceeds_saved_tolerance") return null;
	const [x,y,z] = evidence.pointMm;
	const mm = (n:number) => Number(n.toPrecision(8));
	return <div>
		Source edge to {evidence.supportKind.toLowerCase()} · distance at least {mm(evidence.lowerBoundMm)} mm
		{" · saved edge tolerance "}{mm(evidence.toleranceMm)} mm
		<div>Source edge XYZ {evidence.pointMm.map(mm).join(", ")} mm</div>
		{onLocate && <button type="button" onClick={()=>onLocate(id,[x,x,y,y,z,z])}>Locate source edge point</button>}
	</div>;
}
