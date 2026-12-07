import { useRef, useState } from "react";
import type { HistoricalSectionMeasurement, SectionInterval, SectionMeasure } from "../../shared/historical-section.ts";
import {
	axisIndex, displayMm, parseMm, previewMm, sectionAxes, sectionEndpoint, type HistoricalSectionView,
	type PointFields, type SectionPick,
} from "./useHistoricalSection.ts";

type ActiveView = HistoricalSectionView & { plane: NonNullable<HistoricalSectionView["plane"]>; bounds: NonNullable<HistoricalSectionView["bounds"]> };

export function HistoricalSectionPosition({ view }: { view: ActiveView }) {
	const { plane, bounds } = view;
	const index = axisIndex(plane.axis) * 2;
	const [lower, upper] = [bounds[index], bounds[index + 1]];
	const [field, setField] = useState<{ plane: typeof plane; value: string; error?: string }>();
	const editing = field?.plane === plane ? field : undefined;
	const draft = editing?.value ?? displayMm(plane.coordinateMm);
	const pointer = useRef<{ id: number; value: number }>(undefined);
	const coordinate = view.preview ?? plane.coordinateMm;
	const commit = (value: number) => {
		const position = previewMm(value, lower, upper);
		setField(undefined);
		view.setCoordinate(position);
	};
	return <div className="historical-section-position">
		<div className="historical-mesh-actions" role="group" aria-label="Section axis">
			{sectionAxes.map(axis => <button type="button" key={axis} aria-pressed={axis === plane.axis}
				onClick={() => view.setAxis(axis)}>{axis.toUpperCase()}</button>)}
		</div>
		<form className="historical-section-coordinate" onSubmit={event => {
			event.preventDefault();
			const value = parseMm(draft);
			if (value === undefined || value < lower - 0.500001e-6 || value > upper + 0.500001e-6) {
				setField({ plane, value: draft, error: `Enter ${displayMm(lower)} to ${displayMm(upper)} mm.` });
				return;
			}
			commit(value);
		}}>
			<label htmlFor="historical-section-coordinate">Section coordinate (mm)</label>
			<div className="historical-mesh-actions">
				<input id="historical-section-coordinate" type="text" inputMode="decimal" value={view.preview === undefined ? draft : displayMm(coordinate)}
					onChange={event => setField({ plane, value: event.currentTarget.value })} />
				<button type="submit">Compute section</button>
			</div>
		</form>
		<input className="historical-section-slider" type="range" aria-label="Move section plane" min={lower} max={upper} step="any" value={coordinate}
			aria-valuetext={`${displayMm(coordinate)} mm`} disabled={lower === upper}
			onPointerDown={event => {
				if (!event.isPrimary || event.button !== 0) return;
				event.currentTarget.setPointerCapture(event.pointerId);
				pointer.current = { id: event.pointerId, value: coordinate };
			}}
			onChange={event => {
				const value = event.currentTarget.valueAsNumber;
				if (pointer.current) {
					pointer.current.value = value;
					view.setPreview(previewMm(value, lower, upper));
				} else commit(value);
			}}
			onPointerUp={event => {
				if (pointer.current?.id !== event.pointerId) return;
				const { value } = pointer.current;
				pointer.current = undefined;
				commit(value);
			}}
			onLostPointerCapture={event => {
				if (pointer.current?.id !== event.pointerId) return;
				pointer.current = undefined;
				view.setPreview(undefined);
			}} />
		{editing?.error && <p role="alert">{editing.error}</p>}
		{view.preview !== undefined ? <p role="status">Previewing the section plane. Release to compute the section.</p>
			: view.cutError ? <p role="alert">{view.cutError}</p>
				: <p role="status">{view.cutPending ? "Computing native mesh section…"
					: `Section computed · ${plane.axis.toUpperCase()} = ${displayMm(plane.coordinateMm)} mm`}</p>}
	</div>;
}

function PointInputs({ name, fields, onChange }: { name: string; fields: PointFields; onChange(value: PointFields): void }) {
	return <div className="historical-section-fields">{sectionAxes.map((axis, i) => <label key={axis}>
		<span>{axis.toUpperCase()}</span>
		<input type="text" inputMode="decimal" aria-label={`${name} ${axis.toUpperCase()}(mm)`} value={fields[i]}
			onChange={event => {
				const next: PointFields = [...fields];
				next[i] = event.currentTarget.value;
				onChange(next);
			}} />
	</label>)}</div>;
}

export function HistoricalSectionTools({ view, onLocate }: { view: ActiveView; onLocate(): void }) {
	const { axis, coordinateMm } = view.plane;
	const [pointError, setPointError] = useState<string>();
	const [measureError, setMeasureError] = useState<string>();
	const canPick = !!view.section && view.preview === undefined;
	const changePick = (pick: SectionPick) => view.setPick(view.pick === pick ? undefined : pick);
	const pointCoordinate = parseMm(view.point[axisIndex(axis)]);
	const line = sectionMeasure(view);
	return <div className="historical-section-tools">
		<details>
			<summary>Locate by point</summary>
			<form onSubmit={event => {
				event.preventDefault();
				const i = axisIndex(axis) * 2;
				const [lower, upper] = [view.bounds[i], view.bounds[i + 1]];
				if (pointCoordinate === undefined || pointCoordinate < lower - 0.500001e-6 || pointCoordinate > upper + 0.500001e-6) {
					setPointError(`Enter the ${axis.toUpperCase()} coordinate within the mesh bounds, or pick a point on the model.`);
					return;
				}
				setPointError(undefined);
				view.setCoordinate(previewMm(pointCoordinate, lower, upper));
			}}>
				<p>Pick a point or enter coordinates. The section plane uses the coordinate along the selected axis.</p>
				<PointInputs name="Section point" fields={view.point} onChange={fields => { view.setPoint(fields); setPointError(undefined); }} />
				<div className="historical-mesh-actions">
				<button type="button" aria-pressed={view.pick === "point"} disabled={!canPick} onClick={() => changePick("point")}>Pick section point</button>
					<button type="submit">Section through point</button>
				</div>
				{pointError && <p role="alert">{pointError}</p>}
			</form>
		</details>
		<details>
			<summary>Point-to-point measurement</summary>
			<form onSubmit={event => {
				event.preventDefault();
				if (!line) {
					setMeasureError(`Pick or enter two endpoints. The ${axis.toUpperCase()} coordinate of both endpoints must be ${displayMm(coordinateMm)} mm.`);
					return;
				}
				if (Math.hypot(...line.toMm.map((value, i) => value - line.fromMm[i])) <= 1e-7) {
					setMeasureError("Choose two distinct line endpoints.");
					return;
				}
				setMeasureError(undefined);
				view.measureLine(line);
			}}>
				{(["fromMm", "toMm"] as const).map((key, i) => {
					const name = `Endpoint ${i === 0 ? "A" : "B"}`;
					return <fieldset key={key}><legend>{name}(mm)</legend>
						<PointInputs name={name} fields={view.endpoints[key]} onChange={fields => { view.setEndpoint(key, fields); setMeasureError(undefined); }} />
						<button type="button" aria-pressed={view.pick === key} disabled={!canPick} onClick={() => changePick(key)}>Pick {name}</button>
					</fieldset>;
				})}
				<div className="historical-mesh-actions">
					<button type="submit" disabled={!canPick || view.measurePending}>Measure between points</button>
					<button type="button" disabled={!canPick || !line} onClick={onLocate}>Locate measurement line</button>
				</div>
			</form>
			{view.preview === undefined && <>
				{(measureError || view.measureError) && <p role="alert">{measureError || view.measureError}</p>}
				{view.measurePending && <p role="status">Counting native cells crossed by the measurement line…</p>}
				{view.measurement && <Measurement result={view.measurement} />}
			</>}
		</details>
	</div>;
}

export function sectionMeasure(view: HistoricalSectionView): SectionMeasure | undefined {
	const plane = view.plane;
	if (!plane) return;
	const fromMm = sectionEndpoint(view.endpoints.fromMm, plane.axis, plane.coordinateMm);
	const toMm = sectionEndpoint(view.endpoints.toMm, plane.axis, plane.coordinateMm);
	if (fromMm && toMm) return { fromMm, toMm };
}

function Measurement({ result }: { result: HistoricalSectionMeasurement }) {
	const distances = (items: SectionInterval[]) => items.map(({ from, to, lengthMm }) =>
		`${displayMm(result.lengthMm * from)}–${displayMm(result.lengthMm * to)} mm (length ${displayMm(lengthMm)} mm)`).join(", ");
	const count = (value: number) => value.toLocaleString("en");
	return <div className="historical-section-measurement" role="status">
		<p>Line length {displayMm(result.lengthMm)} mm</p>
		<ul>{result.regions.map(region => <li key={region.region}><code>{region.region}</code> · {count(region.cellIds.length)} unique native cells</li>)}</ul>
		<p>Outside intervals · {result.outside.length ? distances(result.outside) : "None"}</p>
		<p>Ambiguous face ownership · {result.ambiguous.length ? distances(result.ambiguous) : "None"}</p>
		<p>Point-only contacts · {count(result.pointOnlyContacts)}{result.startOnBoundary && " · Endpoint A lies on a cell boundary"}{result.endOnBoundary && " · Endpoint B lies on a cell boundary"}</p>
		{(result.outside.length > 0 || result.ambiguous.length > 0) && <small>Interval positions are measured from endpoint A at 0 mm. Ambiguous face ownership and point-only contacts are excluded from cell counts.</small>}
	</div>;
}
