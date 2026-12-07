import { sectionAxis } from "../../shared/result-view-plane.ts";
import { useEffect, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import { defaultContours, type ContourSettings, type ContourCamera } from "../../shared/contours.ts";
import type { ColormapId } from "../../shared/colormap.ts";
import type { useTemperatureView } from "./useTemperatureView.ts";

export function useContourView(payload: ViewPayload | undefined, temperature: ReturnType<typeof useTemperatureView>, preferences: {background: "light" | "dark"; colormap: ColormapId}) {
	const defaults = (): ContourSettings => {
		const requested = ({displacement:"displacementUm",vonMises:"vonMisesMPa"} as Record<string,string>)[payload?.request.field ?? ""];
		const field = payload?.bundle.fields?.some(f => f.id === requested) ? requested : "T";
		const request = payload?.request;
		const section = request?.display === "slice" || request?.display === "streamlines";
		const axis = request?.slice ? sectionAxis(request.slice.normal) : "z";
		const positionMm = request?.slice?.originMm[{x:0,y:1,z:2}[axis]];
		return { ...defaultContours(payload?.bundle ?? {time:"", twoD:false, patches:[], rangeC:[0,1]}, field), ...preferences, hotspot: payload?.request.markHotspot !== false, ...(section ? {display:request?.display === "streamlines" ? "flow" : "slice",axis,opacity:request?.display === "streamlines" ? 0 : .15,hiddenRegions:request?.region ? [...new Set(payload?.bundle.patches.filter(p=>request.display === "streamlines" ? p.regionKind === "fluid" && p.region !== request.region : p.region !== request.region).map(p=>p.region))] : [],...(positionMm !== undefined ? {positionMm} : {})} : {}) };
	};
	const [settings, setSettings] = useState<ContourSettings>(defaults);
	const [saved, setSaved] = useState<ContourSettings>();
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [revision, setRevision] = useState(0);
	const owner = useRef(payload); owner.current = payload;
	const operation = useRef(false);
	useEffect(() => {
		const initial = payload?.request.display !== "surface" ? defaults() : payload?.contour?.settings ?? defaults();
		setSettings(initial); setSaved(payload?.contour?.settings); temperature.restore(initial);
		setNotice(""); setError(payload?.contour?.warning ?? ""); setBusy(false); operation.current = false;
	}, [payload]);
	useEffect(()=>setNotice(""),[temperature.mode,temperature.axis,temperature.fraction,temperature.opacity,temperature.hidden,temperature.lockedRange,temperature.flowSpacingMm,temperature.flowContinuity]);
	const update = (patch: Partial<ContourSettings>) => { setSettings(s => ({...s,...patch})); setNotice(""); };
	const snapshot = (camera?: ContourCamera): ContourSettings => {
		const {positionMm:previousPosition,flowSpacingMm:previousSpacing,...base} = settings;
		return {...base, range:temperature.lockedRange ?? null, display:temperature.mode,
			axis:temperature.axis, fraction:temperature.fraction, opacity:temperature.opacity,
			...(temperature.flowSpacingMm !== undefined ? {flowSpacingMm:temperature.flowSpacingMm} : {}),
			...(temperature.mode === "flow" || settings.flowContinuity !== undefined ? {flowContinuity:temperature.flowContinuity} : {}),
			...(temperature.mode !== "surface" ? {positionMm:temperature.positionMm} : {}),
			hiddenRegions:[...temperature.hidden], ...(camera ? {camera} : {})};
	};
	const restore = (value: ContourSettings) => { setSettings(value); temperature.restore(value); setRevision(v=>v+1); setNotice(""); setError(""); return value.camera; };
	const perform = async (work: () => Promise<string>) => {
		if (operation.current) return;
		operation.current = true; const target = payload; setBusy(true); setError(""); setNotice("");
		try { const message = await work(); if (owner.current === target) setNotice(message); }
		catch (e) { if (owner.current === target) setError(e instanceof Error ? e.message : String(e)); }
		finally { if (owner.current === target) { setBusy(false); operation.current = false; } }
	};
	const save = (camera?: ContourCamera) => perform(async () => {
		if (!payload?.contour) throw new Error("Reopen this result to save its contour view.");
		const value = snapshot(camera);
		await window.thermal.saveContourView({key:payload.contour.key,settings:value});
		if (owner.current === payload) setSaved(value);
		return "View saved for this result.";
	});
	return {settings,update,snapshot,saved,busy,notice,error,save,perform,revision,
		reset: () => restore(defaults()), revert: () => restore(saved ?? defaults())};
}
