import type { JunctionRequest } from "../../shared/interface-repair.ts";

type LayerCounts = NonNullable<JunctionRequest["transfiniteCells"]>;

export function TransfiniteCellInputs({value,onChange}:{value:LayerCounts;onChange:(next:LayerCounts)=>void}) {
	const counts = [
		["tangential","Cells along each tangential direction"],
		["solidNormal","Cells through each solid"],
		["fluidNormal","Cells through the air layer"],
	] as const;
	return <div className="local-interface-fields">
		<label>Layer normal axis<select value={value.normalAxis} onChange={e=>onChange({...value,normalAxis:Number(e.target.value)})}>
			{["X","Y","Z"].map((axis,i)=><option key={axis} value={i}>{axis}</option>)}
		</select></label>
		{counts.map(([key,label])=><label key={key}>{label}<input type="number" min={2} max={256} step={1}
			value={value[key]||""} onChange={e=>onChange({...value,[key]:Number(e.target.value)})}/></label>)}
	</div>;
}
