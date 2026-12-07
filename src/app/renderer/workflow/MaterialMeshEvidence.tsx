import type { MeshReport } from "../../../engine/types.ts";
import type { ViewBounds } from "../../shared/model-window.ts";

type Props = {
	mesh?: MeshReport;
	sourceSha256: string;
	onLocate?(id:string,bounds:ViewBounds):void;
};

export function MaterialMeshEvidence({mesh,sourceSha256,onLocate}:Props) {
	const ownership = mesh?.materialOwnership;
	if (!ownership || ownership.sourceSha256 !== sourceSha256) return null;
	const {coverage} = ownership;
	const acceptance = mesh?.materialMeshAcceptance;
	return <details>
		<summary>Material ownership · {ownership.passed ? "passed" : "requires review"}</summary>
		<p>Cell centres checked · {coverage.checkedCellCentres.toLocaleString()} / {coverage.totalCells.toLocaleString()}</p>
		<p>Near-boundary points checked · {coverage.checkedNearBoundaryPoints.toLocaleString()} / {coverage.totalBoundaryFaces.toLocaleString()}</p>
		<p>{ownership.mismatched.toLocaleString()} material mismatches · {ownership.uncertain.toLocaleString()} uncertain classifications</p>
		{ownership.examples.map((row,i)=>{
			const point = row.pointMm;
			if (!Array.isArray(point) || point.length!==3 || !point.every(Number.isFinite)) return null;
			const [x,y,z] = point as number[];
			return <p key={i}>{String(row.region)} · cell {String(row.cell)} · {String(row.reason??row.category)}{" "}
				{onLocate&&<button onClick={()=>onLocate("material-point-"+i,[x-0.5,x+0.5,y-0.5,y+0.5,z-0.5,z+0.5])}>Locate in STEP</button>}
			</p>;
		})}
		{acceptance && <p>Maximum deviation · material volume {(acceptance.maxRelativeVolumeError*100).toPrecision(3)}% · interface area {(acceptance.maxRelativeInterfaceAreaError*100).toPrecision(3)}%</p>}
	</details>;
}
