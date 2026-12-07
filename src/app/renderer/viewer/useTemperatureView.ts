import { useEffect, useMemo, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { SliceAxis } from "../../shared/slices.ts";
import { defaultVisible, visibleSurface } from "../../shared/visibility.ts";
import { useFlowSlices } from "./useFlowSlices.ts";
import { useTemperatureSlices } from "./useTemperatureSlices.ts";
import type { ContourSettings } from "../../shared/contours.ts";
import type { SurfaceBundle } from "../../../engine/surfaces.ts";

export function useTemperatureView(payload?: ViewPayload, displayedBundle?: SurfaceBundle) {
	const bundle = displayedBundle ?? payload?.bundle;
	const surfaceOnly = !!payload?.reviewGridCheckpoint;
	const regions = useMemo(() => payload?.nativeWorkflowMesh?.map(region => region.region) ??
		[...new Set(bundle?.patches.map(p => p.region) ?? [])], [payload, bundle]);
	const fluids = useMemo(() => regions.filter(r => payload?.regionKinds[r] === "fluid"), [regions, payload]);
	const solids = useMemo(() => regions.filter(r => payload?.regionKinds[r] === "solid"), [regions, payload]);
	const flowAvailable = !surfaceOnly && !payload?.bundle.preview && !payload?.bundle.twoD && !payload?.bundle.fields?.length && solids.length > 0 && (payload?.flowRegions ?? fluids).length > 0;
	const [hidden, setHidden] = useState<Set<string>>(new Set());
	const [storedMode, setMode] = useState<"surface" | "slice" | "flow">("surface");
	const mode = surfaceOnly ? "surface" : storedMode;
	const [axis, setAxis] = useState<SliceAxis>("z");
	const [fraction, setFraction] = useState(50);
	const [absolutePosition, setAbsolutePosition] = useState<number>();
	const [opacity, setOpacity] = useState(.15);
	const [flowSpacingMm, setFlowSpacingMm] = useState<number>();
	const [flowContinuity, setFlowContinuity] = useState<"standard" | "long">("standard");
	const [lockedRange, setLockedRange] = useState<[number, number]>();
	const initializedPlane = useRef(false);
	useEffect(() => {
		setHidden(new Set(regions.filter(r => payload?.regionKinds[r] === "fluid" && !payload?.bundle.twoD && !payload?.bundle.preview)));
		setFlowSpacingMm(undefined); setFlowContinuity("standard");
		setMode("surface"); setAxis("z"); setAbsolutePosition(undefined); setFraction(50); setLockedRange(undefined);
		initializedPlane.current = false;
		// A continuous/mesh surface swap keeps visibility, plane and scale settings for this result.
	}, [payload]);
	// The whole-model bounds keep the same physical plane when Solid/Coolant/Both changes.
	const bounds = useMemo(() => {
		const b = [Infinity, -Infinity]; const a = {x:0, y:1, z:2}[axis];
		for (const patch of bundle?.patches ?? []) for (let i = a; i < patch.positionsMm.length; i += 3) {
			b[0] = Math.min(b[0], patch.positionsMm[i]); b[1] = Math.max(b[1], patch.positionsMm[i]);
		}
		return b;
	}, [bundle, axis]);
	const positionMm = absolutePosition ?? bounds[0] + (bounds[1] - bounds[0]) * fraction / 100;
	const selection = useMemo(() => regions.filter(r => !hidden.has(r)), [regions, hidden]);
	const selectMode = (value: "surface" | "slice" | "flow") => {
		if (surfaceOnly && value !== "surface") return;
		if (value !== "surface" && !initializedPlane.current && selection.length && bounds[1] > bounds[0]) {
			const a = {x:0, y:1, z:2}[axis];
			const extents = (value === "flow" ? regions : selection).map(region => {
				const extent = [Infinity, -Infinity];
				for (const patch of payload?.bundle.patches ?? []) if (patch.region === region) for (let i=a; i<patch.positionsMm.length; i+=3) { extent[0]=Math.min(extent[0],patch.positionsMm[i]); extent[1]=Math.max(extent[1],patch.positionsMm[i]); }
				return extent;
			});
			const lo = Math.max(...extents.map(b => b[0])), hi = Math.min(...extents.map(b => b[1]));
			const center = hi > lo ? (lo + hi) / 2 : (Math.min(...extents.map(b => b[0])) + Math.max(...extents.map(b => b[1]))) / 2;
			setFraction(Math.max(1,Math.min(99,Math.round((center-bounds[0])/(bounds[1]-bounds[0])*100))));
			initializedPlane.current = true;
		}
		if (value === "flow") {setHidden(new Set());setOpacity(0);}
		setMode(value);
	};
	const sampledRegions = useMemo(() => mode === "flow" ? selection.filter(r => payload?.regionKinds[r] === "solid") : selection, [mode,selection,payload]);
	const flowRegions = useMemo(() => mode === "flow" ? selection.filter(r => payload?.regionKinds[r] === "fluid" && (!payload?.flowRegions || payload.flowRegions.includes(r))) : [], [mode,selection,payload]);
	const slices = useTemperatureSlices(payload, mode !== "surface", sampledRegions, axis, positionMm);
	const flow = useFlowSlices(payload, mode === "flow", flowRegions, axis, positionMm, flowSpacingMm, flowContinuity);
	const preset = (value: "solid" | "coolant" | "both") => {
		setHidden(new Set(regions.filter(r => value === "solid" ? payload?.regionKinds[r] !== "solid" : value === "coolant" ? payload?.regionKinds[r] !== "fluid" : false)));
	};
	const shown = useMemo(() => !payload || !bundle ? [] : mode !== "surface" ? slices.patches : bundle.patches.filter(p => bundle.preview === "mesh" && p.faceEdges
			? !hidden.has(p.region) && (!p.neighbour || hidden.has(p.neighbour) || p.region.localeCompare(p.neighbour) < 0)
			: visibleSurface(p, payload.regionKinds, hidden)), [payload, bundle, mode, slices.patches, hidden]);
	const fluidVisible = shown.some(p => p.regionKind === "fluid");
	const contextAvailable = !payload?.bundle.preview && solids.length > 0 && (mode !== "surface" || fluidVisible);
	const context = useMemo(() => !payload || !bundle || !contextAvailable || opacity === 0 ? [] : bundle.patches.filter(p => p.regionKind === "solid" && p.role !== "section" && (mode !== "surface" || hidden.has(p.region)) && defaultVisible(p, r => payload.regionKinds[r])), [payload, bundle, contextAvailable, opacity, mode, hidden]);
	const presetValue = selection.length === regions.length && solids.length && fluids.length ? "both" : selection.length && selection.every(r => payload?.regionKinds[r] === "solid") ? "solid" : selection.length && selection.every(r => payload?.regionKinds[r] === "fluid") ? "coolant" : "custom";
	const sliceLabel = presetValue === "both" ? "solid + coolant" : presetValue === "custom" ? `${selection.length} regions` : presetValue;
	const restore = (settings: ContourSettings) => {
		setHidden(new Set(settings.hiddenRegions)); setMode(surfaceOnly ? "surface" : settings.display); setAxis(settings.axis); setFraction(settings.fraction);
		setAbsolutePosition(settings.positionMm); setFlowSpacingMm(settings.flowSpacingMm); setFlowContinuity(settings.flowContinuity ?? "standard");
		setOpacity(settings.opacity); setLockedRange(settings.range ?? undefined); initializedPlane.current = settings.display !== "surface";
	};
	return { surfaceOnly, flowSpacingMm, setFlowSpacingMm, flowContinuity, setFlowContinuity, regions, fluids, solids, flowAvailable, hidden, setHidden, mode, selectMode, axis, setAxis:(value:SliceAxis)=>{setAxis(value);setAbsolutePosition(undefined);}, fraction, setFraction:(value:number)=>{setFraction(value);setAbsolutePosition(undefined);}, positionMm, absolutePosition, setPositionMm:(value:number)=>{setAbsolutePosition(value);if(bounds[1]>bounds[0])setFraction(Math.max(1,Math.min(99,(value-bounds[0])/(bounds[1]-bounds[0])*100)));}, bounds, opacity, setOpacity, sampling:slices.sampling || flow.sampling, error:[slices.error,flow.error].filter(Boolean).join("\n"), notice:[slices.notice,flow.notice].filter(Boolean).join(" "), flow, shown, context, contextAvailable, fluidVisible, preset, presetValue, lockedRange, setLockedRange, selection, sliceLabel, restore };
}
