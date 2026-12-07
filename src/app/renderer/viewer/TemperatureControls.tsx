import { useEffect, useState } from "react";
import { Select, SelectOption } from "../ui/Select.tsx";
import type { useTemperatureView } from "./useTemperatureView.ts";
import type { SliceAxis } from "../../shared/slices.ts";

export function TemperatureControls({view, range, busy,onPositionPending}: {onPositionPending?:(value:boolean)=>void;view: ReturnType<typeof useTemperatureView>; range: [number, number]; busy?: boolean}) {
	const [coordinate,setCoordinate] = useState(String(view.positionMm));
	const [positionError,setPositionError] = useState("");
	useEffect(()=>{setCoordinate(String(Number(view.positionMm.toPrecision(10))));setPositionError("");},[view.positionMm,view.axis]);
	const pending = view.mode !== "surface" && (!coordinate.trim() || Number(coordinate) !== Number(view.positionMm.toPrecision(10)));
	useEffect(()=>{onPositionPending?.(pending);return ()=>onPositionPending?.(false);},[pending,onPositionPending]);
	const hasFluid = view.fluids.length > 0, hasSolid = view.solids.length > 0;
	return <div className="coolant-controls" inert={busy}>
		<div className="segmented" role="group" aria-label="Visible regions">{(["solid", "coolant", "both"] as const).map(value => <button key={value} className={view.presetValue === value ? "on" : ""} aria-pressed={view.presetValue === value}
			disabled={value === "solid" ? !hasSolid : value === "coolant" ? !hasFluid : !hasSolid || !hasFluid} onClick={() => view.preset(value)}>{value === "solid" ? "Solid" : value === "coolant" ? "Coolant" : "Both"}</button>)}</div>
		<Select aria-label="Temperature display" value={view.mode} onValueChange={value => view.selectMode(value as "surface" | "slice" | "flow")}><SelectOption value="surface">Surface</SelectOption><SelectOption value="slice" disabled={view.surfaceOnly}>Slice</SelectOption>{view.flowAvailable && <SelectOption value="flow">Flow + solid section</SelectOption>}</Select>
		{view.surfaceOnly && <span className="muted">Checkpoint surface fields only · Volume slices and flow require a full result.</span>}
		{view.mode !== "surface" && <>
			<Select aria-label="Slice plane" value={view.axis} onValueChange={value => view.setAxis(value as SliceAxis)}><SelectOption value="z">XY</SelectOption><SelectOption value="y">XZ</SelectOption><SelectOption value="x">YZ</SelectOption></Select>
			<label className="slice-position">Position<input aria-label="Slice position" type="range" min="1" max="99" step="1" value={view.fraction} onChange={e => view.setFraction(Number(e.target.value))} /><output>{Number(view.positionMm.toPrecision(8))} mm</output></label>
			<form className="slice-coordinate" onSubmit={e=>{e.preventDefault();const n=Number(coordinate);if(!coordinate.trim() || !Number.isFinite(n) || n < view.bounds[0] || n > view.bounds[1]){setPositionError(`Enter a coordinate from ${Number(view.bounds[0].toPrecision(8))} to ${Number(view.bounds[1].toPrecision(8))} mm.`);return;}setPositionError("");view.setPositionMm(n);}}><label>{view.axis.toUpperCase()}<input aria-label="Slice coordinate (mm)" type="number" step="any" value={coordinate} onChange={e=>setCoordinate(e.target.value)} /> mm</label><button type="submit">Apply position</button>{positionError && <span role="alert">{positionError}</span>}</form>
		</>}
		{view.contextAvailable && <label className="solid-context">Solid context<input aria-label="Solid opacity" type="range" min="0" max=".6" step=".05" value={view.opacity} onChange={e => view.setOpacity(Number(e.target.value))} /><output>{Math.round(view.opacity * 100)}%</output></label>}
		{!hasFluid && <span className="muted">No fluid region</span>}
		<label className="toggle"><input type="checkbox" checked={!!view.lockedRange} onChange={e => view.setLockedRange(e.target.checked ? [...range] : undefined)} />Lock scale</label>
	</div>;
}
