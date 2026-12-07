import { Select, SelectOption } from "../ui/Select.tsx";
import { useEffect, useState } from "react";
import type { ContourSettings } from "../../shared/contours.ts";
import { FlowStyleEditor, type FlowStyleControls } from "./FlowStyleEditor.tsx";
import { FlowScaleEditor } from "./FlowScaleEditor.tsx";
import { DEFAULT_FLOW_SCALE, validContourRange } from "../../shared/contours.ts";
import type { useContourView } from "./useContourView.ts";
import "../styles/contours.css";

export function ContourEditor({view,range,unit,fixed,onRange,onCamera,onSave,onReset,onRevert,onExport,canExport,speedRange,positionPending,flowStyle,samplingPending}: {
	speedRange?:[number,number];positionPending?:boolean;flowStyle?:FlowStyleControls;samplingPending?:boolean;
	view: ReturnType<typeof useContourView>; range:[number,number]; unit:string; fixed:boolean;
	onRange:(range?:[number,number])=>void; onCamera:(view:"iso"|"x"|"y"|"z")=>void;
	onSave:()=>void; onReset:()=>void; onRevert:()=>void; onExport:()=>void; canExport:boolean;
}) {
	const [min,setMin] = useState(String(range[0])), [max,setMax] = useState(String(range[1]));
	const [speedPending,setSpeedPending] = useState(false);
	const [flowPending,setFlowPending] = useState(false);
	const [invalid,setInvalid] = useState("");
	useEffect(()=>{setMin(String(Number(range[0].toPrecision(7))));setMax(String(Number(range[1].toPrecision(7))));setInvalid("");},[range[0],range[1],view.settings.field,view.revision]);
	const pendingLimits = !min.trim() || !max.trim() || Number(min) !== Number(range[0].toPrecision(7)) || Number(max) !== Number(range[1].toPrecision(7));
	const toggle = (key:"reverse"|"legend"|"hotspot"|"edges",label:string) => <label className="toggle"><input type="checkbox" checked={view.settings[key]} onChange={e=>view.update({[key]:e.target.checked} as Partial<ContourSettings>)} />{label}</label>;
	return <aside className="contour-editor" aria-label="Contour editor" data-unit={unit}>
		<header><strong>Contour editor</strong><span>{fixed ? "Fixed scale" : "Auto scale"}</span></header>
		<div className="contour-body">
		<section inert={view.busy}><h3>{speedRange ? "Solid temperature (°C)" : "Colour scale"}</h3>
			<form onSubmit={e=>{e.preventDefault();const next:[number,number]=[Number(min),Number(max)];if(!min.trim()||!max.trim()||!validContourRange(next)){setInvalid("Enter finite limits with minimum below maximum.");return;}setInvalid("");onRange(next);}}>
				<div className="contour-limits"><label>Minimum<input aria-label="Contour minimum" type="number" step="any" value={min} onChange={e=>setMin(e.target.value)} /></label><label>Maximum<input aria-label="Contour maximum" type="number" step="any" value={max} onChange={e=>setMax(e.target.value)} /></label></div>
				{invalid && <p className="contour-error" role="alert">{invalid}</p>}
				<div className="contour-actions"><button type="submit">Apply limits</button><button type="button" onClick={()=>{setInvalid("");setMin(String(Number(range[0].toPrecision(7))));setMax(String(Number(range[1].toPrecision(7))));onRange(undefined);}}>Auto range</button></div>
			</form>
			{fixed && <p className="contour-hint">Out-of-range values use the end colours.</p>}
			<label className="contour-row">Colour bands<Select aria-label="Contour bands" value={view.settings.bands} onValueChange={value =>view.update({bands:Number(value)})}><SelectOption value="0">Continuous</SelectOption>{[4,8,12,16,24,32].map(n=><SelectOption key={n} value={n}>{n} bands</SelectOption>)}</Select></label>
			{toggle("reverse","Reverse colours")}
		</section>
		{speedRange && <section inert={view.busy}><FlowScaleEditor scale={view.settings.flowScale ?? DEFAULT_FLOW_SCALE} range={speedRange} revision={view.revision} onChange={flowScale=>view.update({flowScale})} onPending={setSpeedPending} /></section>}
		{flowStyle && <section inert={view.busy}><FlowStyleEditor {...flowStyle} revision={view.revision} onPending={setFlowPending} /></section>}
		<section inert={view.busy}><h3>Annotations</h3><div className="contour-toggles">{toggle("legend","Show legend")}{toggle("hotspot","Mark maximum")}{toggle("edges","Mesh edges")}</div></section>
		<section inert={view.busy}><h3>View direction</h3><div className="contour-actions" role="group" aria-label="View direction">{(["iso","x","y","z"] as const).map(v=><button key={v} aria-label={`View ${v === "iso" ? "isometric" : v.toUpperCase()}`} onClick={()=>onCamera(v)}>{v === "iso" ? "3D" : {x:"YZ",y:"XZ",z:"XY"}[v]}</button>)}</div></section>
			<div className="contour-actions"><button disabled={view.busy} onClick={onReset}>Reset view</button><button disabled={view.busy||!view.saved} onClick={onRevert}>Revert to saved</button></div>
		</div>
		<footer><div className="contour-actions"><button className="primary" disabled={view.busy||pendingLimits||speedPending||flowPending||positionPending||samplingPending} onClick={onSave}>Save view</button><button disabled={view.busy||pendingLimits||speedPending||flowPending||positionPending||samplingPending||!canExport} onClick={onExport}>Export PNG</button></div>
			{flowPending && <p role="status">Apply spacing before saving or exporting.</p>}
			{samplingPending && <p role="status">Wait for the current section before saving or exporting.</p>}
			{positionPending && <p role="status">Apply position before saving or exporting.</p>}
			{(pendingLimits||speedPending) && <p role="status">Apply limits before saving or exporting.</p>}
			{view.busy && <p role="status">Preparing view…</p>}{view.notice && <p className="contour-notice" role="status">{view.notice}</p>}{view.error && <p className="contour-error" role="alert">{view.error}</p>}
		</footer>
	</aside>;
}
