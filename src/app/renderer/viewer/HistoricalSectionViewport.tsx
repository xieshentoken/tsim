import { useRef } from "react";
import type { HistoricalSectionView } from "./useHistoricalSection.ts";
import { axisIndex, displayMm, previewMm } from "./useHistoricalSection.ts";
import type { useHistoricalSectionScene } from "./useHistoricalSectionScene.ts";

export function HistoricalSectionViewport({ view, overlay }: {
	view: HistoricalSectionView;
	overlay: ReturnType<typeof useHistoricalSectionScene>["overlay"];
}) {
	const pointer = useRef<{ id: number; startY: number; start: number; value: number; height: number }>(undefined);
	const { plane, bounds } = view;
	if (!plane || !bounds) return null;
	const i = axisIndex(plane.axis) * 2;
	const [lower, upper] = [bounds[i], bounds[i + 1]];
	const coord = view.preview ?? plane.coordinateMm;
	const pickText = view.pick === "point" ? "Click the section mesh to pick a section point." : `Click the section to pick endpoint ${view.pick === "fromMm" ? "A" : "B"}.`;
	return <div className="historical-section-viewport">
		<button className="historical-section-handle" type="button" role="slider" aria-label="Drag section plane" aria-orientation="vertical"
			aria-valuemin={lower} aria-valuemax={upper} aria-valuenow={coord} aria-valuetext={`${displayMm(coord)} mm`}
			disabled={lower === upper}
			onPointerDown={event => {
				if (!event.isPrimary || event.button !== 0) return;
				const height = Math.max(120, event.currentTarget.parentElement?.clientHeight ?? 0);
				event.currentTarget.setPointerCapture(event.pointerId);
				pointer.current = { id: event.pointerId, startY: event.clientY, start: coord, value: coord, height };
			}}
			onPointerMove={event => {
				const state = pointer.current;
				if (state?.id !== event.pointerId || state.startY === event.clientY && state.value === state.start) return;
				state.value = previewMm(state.start + (state.startY - event.clientY) / state.height * (upper - lower), lower, upper);
				view.setPreview(state.value);
			}}
			onPointerUp={event => {
				if (pointer.current?.id !== event.pointerId) return;
				const { value } = pointer.current;
				pointer.current = undefined;
				view.setCoordinate(value);
			}}
			onLostPointerCapture={event => {
				if (pointer.current?.id !== event.pointerId) return;
				pointer.current = undefined;
				view.setPreview(undefined);
			}}
			onKeyDown={event => {
				const step = (upper - lower) / (event.shiftKey ? 20 : 200);
				if (event.key === "Escape" && pointer.current) {
					event.currentTarget.releasePointerCapture(pointer.current.id);
					pointer.current = undefined;
					view.setPreview(undefined);
				} else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
					view.setCoordinate(previewMm(coord + (event.key === "ArrowUp" ? step : -step), lower, upper));
				} else if (event.key === "Home" || event.key === "End") {
					view.setCoordinate(event.key === "Home" ? lower : upper);
				} else return;
				event.preventDefault();
				event.stopPropagation();
			}}><span aria-hidden="true">↕</span> {plane.axis.toUpperCase()} {displayMm(coord)} mm</button>
		{view.preview !== undefined && <span className="historical-section-hint" role="status">Plane preview · Release to compute</span>}
		{view.pick && view.preview === undefined && <span className="historical-section-hint" role="status">{pickText}</span>}
		{overlay?.scale && <div className="historical-section-scale" title="Scale is based on the section at the viewport center">
			<span>{Number(overlay.scale.mm.toPrecision(8))} mm</span><i style={{ width: overlay.scale.pixels }} />
		</div>}
		{([ ["A", overlay?.from], ["B", overlay?.to], ["Section point", overlay?.point] ] as const).map(([label, pixel]) => pixel &&
			<span key={label} className="historical-section-marker" aria-hidden="true" style={{ left: pixel[0], top: pixel[1] }}><span>{label}</span></span>)}
	</div>;
}
