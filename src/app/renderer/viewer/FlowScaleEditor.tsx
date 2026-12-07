import { useEffect, useState } from "react";
import { Select, SelectOption } from "../ui/Select.tsx";
import { COLORMAPS, type ColormapId } from "../../shared/colormap.ts";
import { validContourRange, type FlowContourScale } from "../../shared/contours.ts";

/** Speed uses its own display scale; neither edits nor reinterprets temperature values. */
export function FlowScaleEditor({scale,range,revision,onChange,onPending}: {scale:FlowContourScale;range:[number,number];revision:number;onChange:(value:FlowContourScale)=>void;onPending:(value:boolean)=>void}) {
	const [min,setMin] = useState(String(range[0])), [max,setMax] = useState(String(range[1]));
	const [error,setError] = useState("");
	useEffect(()=>{setMin(String(Number(range[0].toPrecision(7))));setMax(String(Number(range[1].toPrecision(7))));setError("");},[range[0],range[1],revision]);
	const pending = !min.trim() || !max.trim() || Number(min) !== Number(range[0].toPrecision(7)) || Number(max) !== Number(range[1].toPrecision(7));
	useEffect(()=>{onPending(pending);return ()=>onPending(false);},[pending,onPending]);
	return <><h3>Speed magnitude (m/s)</h3>
		<form onSubmit={e=>{e.preventDefault();const next:[number,number]=[Number(min),Number(max)];if(!min.trim()||!max.trim()||!validContourRange(next)||next[0]<0){setError("Enter non-negative finite limits with minimum below maximum.");return;}setError("");onChange({...scale,range:next});}}>
			<div className="contour-limits"><label>Minimum<input aria-label="Speed minimum" type="number" min="0" step="any" value={min} onChange={e=>setMin(e.target.value)} /></label><label>Maximum<input aria-label="Speed maximum" type="number" min="0" step="any" value={max} onChange={e=>setMax(e.target.value)} /></label></div>
			{error && <p className="contour-error" role="alert">{error}</p>}
			<div className="contour-actions"><button type="submit">Apply speed limits</button><button type="button" onClick={()=>{setMin(String(Number(range[0].toPrecision(7))));setMax(String(Number(range[1].toPrecision(7))));setError("");onChange({...scale,range:null});}}>Auto speed range</button></div>
		</form>
		<p className="contour-hint">{scale.range ? "Fixed scale; out-of-range values use the end colours." : "Auto scale from the sampled fluid section."} Paths follow in-plane velocity; colours use full |U|.</p>
		<label className="contour-row">Streamline colour map<Select aria-label="Streamline colour map" value={scale.colormap} onValueChange={value=>onChange({...scale,colormap:value as ColormapId})}>{Object.entries(COLORMAPS).map(([id,map])=><SelectOption key={id} value={id}>{map.label}</SelectOption>)}</Select></label>
		<label className="contour-row">Colour bands<Select aria-label="Speed bands" value={scale.bands} onValueChange={value=>onChange({...scale,bands:Number(value)})}><SelectOption value="0">Continuous</SelectOption>{[4,8,12,16,24,32].map(n=><SelectOption key={n} value={n}>{n} bands</SelectOption>)}</Select></label>
		<label className="toggle"><input type="checkbox" checked={scale.reverse} onChange={e=>onChange({...scale,reverse:e.target.checked})} />Reverse speed colours</label>
	</>;
}
