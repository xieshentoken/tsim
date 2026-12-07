import { useEffect, useState } from "react";
import type {
	HistoricalSectionMeasurement, HistoricalSectionResponse, MeshPointMm, SectionAxis, SectionMeasure,
} from "../../shared/historical-section.ts";
import type { HistoricalMeshWindow, ViewBounds } from "../../shared/model-window.ts";

export const sectionAxes = ["x", "y", "z"] as const;
export const axisIndex = (axis: SectionAxis) => sectionAxes.indexOf(axis);
export const displayMm = (value: number) => value.toFixed(6);
export type PointFields = [string, string, string];
export type SectionPick = "point" | "fromMm" | "toMm";
type Plane = { axis: SectionAxis; coordinateMm: number };

export function parseMm(text: string) {
	return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text.trim()) && Number.isFinite(Number(text)) ? Number(text) : undefined;
}

export function sectionEndpoint(fields: PointFields, axis: SectionAxis, coordinateMm: number): MeshPointMm | undefined {
	const values = fields.map(parseMm);
	if (!values.every(value => value !== undefined)) return;
	const i = axisIndex(axis);
	if (Math.abs(values[i] - coordinateMm) > 0.500001e-6) return;
	values[i] = coordinateMm;
	return values as MeshPointMm;
}

export function previewMm(value: number, lower: number, upper: number) {
	return Math.max(lower, Math.min(upper, Number(displayMm(value))));
}

function centeredPlane(bounds: ViewBounds, axis: SectionAxis): Plane {
	const i = axisIndex(axis) * 2;
	return { axis, coordinateMm: previewMm((bounds[i] + bounds[i + 1]) / 2, bounds[i], bounds[i + 1]) };
}

function message(error: unknown) {
	return (error instanceof Error ? error.message : String(error))
		.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:readHistoricalWorkflowSection['"]?:\s*(?:Error:\s*)?/, "");
}

type Outcome<T> = { value: T; error?: never } | { value?: never; error: string };

interface Selection {
	source: HistoricalMeshWindow;
	plane: Plane;
}

export function useHistoricalSection(source?: HistoricalMeshWindow) {
	const bounds = source?.mesh.bounds;
	const [selection, setSelection] = useState<Selection>();
	const active = selection?.source === source ? selection : undefined;
	const plane = active?.plane;
	const [preview, setPreview] = useState<number>();
	const [onlySection, setOnlySection] = useState(false);
	const [pick, setPick] = useState<SectionPick>();
	const [point, setPoint] = useState<PointFields>(["", "", ""]);
	const [endpoints, setEndpoints] = useState<Record<keyof SectionMeasure, PointFields>>({ fromMm: ["", "", ""], toMm: ["", "", ""] });
	const [cut, setCut] = useState<{ selection: Selection; outcome: Outcome<HistoricalSectionResponse> }>();
	const currentCut = active && cut?.selection === active ? cut.outcome : undefined;
	const [measure, setMeasure] = useState<{ selection: Selection; endpoints: SectionMeasure }>();
	const currentMeasure = active && measure?.selection === active ? measure : undefined;
	const [measured, setMeasured] = useState<{ request: NonNullable<typeof measure>; outcome: Outcome<HistoricalSectionMeasurement> }>();
	const currentMeasurement = currentMeasure && measured?.request === currentMeasure ? measured.outcome : undefined;
	useEffect(() => {
		if (!selection || active) return;
		setSelection(undefined);
		setPreview(undefined);
		setPick(undefined);
		setCut(undefined);
		setMeasure(undefined);
		setMeasured(undefined);
	}, [selection, active]);

	useEffect(() => {
		if (!active) return;
		const { source, plane } = active;
		let current = true;
		readSection(source, plane).then(result => {
			if (!current) return;
			if (!result.regions) throw new Error("No native mesh section was returned.");
			setCut({ selection: active, outcome: { value: result } });
		}).catch(error => {
			if (current) setCut({ selection: active, outcome: { error: message(error) } });
		});
		return () => { current = false; };
	}, [active]);

	useEffect(() => {
		if (!currentMeasure) return;
		const { source, plane } = currentMeasure.selection;
		const { endpoints } = currentMeasure;
		let current = true;
		readSection(source, plane, endpoints).then(result => {
			if (!current) return;
			const measurement = result.measurement;
			if (!measurement || !(Object.keys(endpoints) as (keyof SectionMeasure)[]).every(key =>
				endpoints[key].every((value, i) => Math.abs(value - measurement[key][i]) < 1e-9)))
				throw new Error("The returned line endpoints do not match this measurement.");
			setMeasured({ request: currentMeasure, outcome: { value: measurement } });
		}).catch(error => {
			if (current) setMeasured({ request: currentMeasure, outcome: { error: message(error) } });
		});
		return () => { current = false; };
	}, [currentMeasure]);

	const resetMeasurement = (next: Plane) => {
		const fields: PointFields = ["", "", ""];
		fields[axisIndex(next.axis)] = displayMm(next.coordinateMm);
		setEndpoints({ fromMm: [...fields], toMm: [...fields] });
		setMeasure(undefined);
		setMeasured(undefined);
	};
	const slice = (next: Plane) => {
		if (!source || !bounds) return;
		setPreview(undefined);
		if (plane?.axis === next.axis && plane.coordinateMm === next.coordinateMm && !currentCut?.error) return;
		setPick(undefined);
		resetMeasurement(next);
		setCut(undefined);
		setSelection({ source, plane: next });
	};
	const close = () => {
		setSelection(undefined);
		setPreview(undefined);
		setCut(undefined);
		setMeasure(undefined);
		setMeasured(undefined);
		setPick(undefined);
	};
	const setAxis = (axis: SectionAxis) => { if (bounds && plane?.axis !== axis) slice(centeredPlane(bounds, axis)); };
	const setCoordinate = (coordinateMm: number) => { if (plane) slice({ axis: plane.axis, coordinateMm }); };
	const setEndpoint = (key: keyof SectionMeasure, fields: PointFields) => {
		setEndpoints(previous => ({ ...previous, [key]: fields }));
		setMeasure(undefined);
		setMeasured(undefined);
	};
	const pickPoint = (position: MeshPointMm) => {
		if (!currentCut?.value || preview !== undefined || !pick) return;
		const fields: PointFields = [displayMm(position[0]), displayMm(position[1]), displayMm(position[2])];
		if (pick === "point") setPoint(fields);
		else setEndpoint(pick, fields);
		setPick(undefined);
	};
	return { bounds, plane, setAxis, setCoordinate, close, point, setPoint, endpoints, setEndpoint, pick: active ? pick : undefined, setPick, pickPoint,
		onlySection, setOnlySection,
		available: !!bounds, open: () => { if (bounds) { setOnlySection(false); setPoint(["", "", ""]); slice(centeredPlane(bounds, "z")); } },
		preview: active ? preview : undefined, setPreview,
		section: currentCut?.value, cutError: currentCut?.error, cutPending: !!active && !currentCut,
		measurement: currentMeasurement?.value, measureError: currentMeasurement?.error, measurePending: !!currentMeasure && !currentMeasurement,
		measureLine: (endpoints: SectionMeasure) => {
			if (!active || !currentCut?.value || preview !== undefined) return;
			setPick(undefined);
			setMeasured(undefined);
			setMeasure({ selection: active, endpoints });
		},
	};
}

async function readSection(source: HistoricalMeshWindow, plane: Plane, measure?: SectionMeasure) {
	const result = await window.thermal.readHistoricalWorkflowSection(source.scope, source.runId, {
		identity: source.mesh.identity, ...plane, ...(measure ? { measure } : {}),
	});
	if (result.identity !== source.mesh.identity || result.runId !== source.runId || result.scope.project !== source.scope.project ||
		result.scope.taskId !== source.scope.taskId || result.axis !== plane.axis || result.coordinateMm !== plane.coordinateMm)
		throw new Error("The returned data does not match the selected project, task, run, or section plane.");
	return result;
}

export type HistoricalSectionView = ReturnType<typeof useHistoricalSection>;
