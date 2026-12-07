import vtkCellPicker from "@kitware/vtk.js/Rendering/Core/CellPicker.js";
import type vtkGenericRenderWindow from "@kitware/vtk.js/Rendering/Misc/GenericRenderWindow.js";
import type vtkOpenGLRenderWindow from "@kitware/vtk.js/Rendering/OpenGL/RenderWindow.js";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ContourCamera } from "../../shared/contours.ts";
import type { HistoricalSectionResponse, MeshPointMm, SectionAxis } from "../../shared/historical-section.ts";
import type { ViewBounds } from "../../shared/model-window.ts";
import { applyContourCamera, readContourCamera, standardContourCamera } from "./contourCamera.ts";
import { historicalMeshColors } from "./historicalMeshColors.ts";
import { movingPlaneActors, sectionInterfaceActors, sectionRegionActors, sliceBounds, type SectionActor } from "./historicalSectionActors.ts";
import { boundsActor, focusCameraBounds, lineActor } from "./modelWindowActors.ts";
import type { Background } from "./useScene.ts";
import { axisIndex, type SectionPick } from "./useHistoricalSection.ts";

type Window = ReturnType<typeof vtkGenericRenderWindow.newInstance>;
type Disposable = { delete(): void };
type Pixel = [number, number];
export type SectionSceneOptions = {
	axis: SectionAxis;
	coordinateMm: number;
	bounds: ViewBounds;
	section?: HistoricalSectionResponse;
	preview?: number;
	hidden: ReadonlySet<string>;
	pick?: SectionPick;
	fromMm?: MeshPointMm;
	toMm?: MeshPointMm;
	pointMm?: MeshPointMm;
	onPick(point: MeshPointMm): void;
};
type SectionOverlay = {
	scale?: { mm: number; pixels: number };
	from?: Pixel;
	to?: Pixel;
	point?: Pixel;
};

// Both render backends inherit these transforms from RenderWindowViewNode.
const projectionView = (w: Window) => w.getApiSpecificRenderWindow() as Pick<vtkOpenGLRenderWindow, "displayToWorld" | "worldToDisplay">;

function toDisplay(w: Window, element: HTMLDivElement, x: number, y: number): Pixel {
	const [width, height] = w.getApiSpecificRenderWindow().getSize();
	return [x * width / element.clientWidth, height - y * height / element.clientHeight];
}

function onPlane(w: Window, point: Pixel, axis: SectionAxis, coordinate: number): MeshPointMm | undefined {
	const renderer = w.getRenderer();
	const window = projectionView(w);
	const start = window.displayToWorld(...point, 0, renderer);
	const end = window.displayToWorld(...point, 1, renderer);
	const i = axisIndex(axis);
	const span = end[i] - start[i];
	if (Math.abs(span) < Math.hypot(...end.map((value, j) => value - start[j])) * 1e-5) return;
	const t = (coordinate - start[i]) / span;
	if (t < 0 || t > 1 || !Number.isFinite(t)) return;
	// vtk.js may return typed arrays. The form contract requires a plain point tuple.
	const at = (dim: number) => start[dim] + (end[dim] - start[dim]) * t;
	const result: MeshPointMm = [at(0), at(1), at(2)];
	result[i] = coordinate;
	return result;
}

function scaleAtCenter(w: Window, element: HTMLDivElement, axis: SectionAxis, coordinate: number) {
	const width = element.clientWidth;
	const height = element.clientHeight;
	if (width < 40 || height < 30) return;
	const sample = Math.min(90, width / 5);
	const start = onPlane(w, toDisplay(w, element, width / 2 - sample / 2, height / 2), axis, coordinate);
	const end = onPlane(w, toDisplay(w, element, width / 2 + sample / 2, height / 2), axis, coordinate);
	if (!start || !end) return;
	const full = Math.hypot(...end.map((value, i) => value - start[i]));
	if (!Number.isFinite(full) || full <= 0) return;
	const step = 10 ** Math.floor(Math.log10(full));
	const mm = (full >= 5 * step ? 5 : full >= 2 * step ? 2 : 1) * step;
	return { mm, pixels: sample * mm / full };
}

function screenPoint(w: Window, element: HTMLDivElement, point?: MeshPointMm): Pixel | undefined {
	if (!point) return;
	const [width, height] = w.getApiSpecificRenderWindow().getSize();
	const [x, y, depth] = projectionView(w).worldToDisplay(...point, w.getRenderer());
	if (x < 0 || x > width || y < 0 || y > height || depth < 0 || depth > 1) return;
	return [x * element.clientWidth / width, (height - y) * element.clientHeight / height];
}

export function useHistoricalSectionScene(gw: RefObject<Window | undefined>, container: RefObject<HTMLDivElement | null>,
	options: SectionSceneOptions | undefined, background: Background, requestId?: number) {
	const { axis, coordinateMm, bounds, section, hidden, preview, fromMm, toMm, pointMm } = options ?? {};
	const drawing = preview === undefined && !!section;
	const [overlay, setOverlay] = useState<SectionOverlay>();
	const previousCamera = useRef<{ requestId: number | undefined; view: ContourCamera }>(undefined);
	const optionsRef = useRef(options);
	optionsRef.current = options;
	const sectionActors = useRef<{
		regions: ReturnType<typeof sectionRegionActors>[];
		interfaces: ReturnType<typeof sectionInterfaceActors>;
	}>(undefined);
	const currentBounds = () => bounds && axis && coordinateMm !== undefined
		? focusCameraBounds(sliceBounds(bounds, axis, preview ?? coordinateMm), bounds) : undefined;
	const faceOn = (w: Window, axis: SectionAxis, b: ViewBounds) => {
		const renderer = w.getRenderer();
		standardContourCamera(renderer, axis, b);
		const size = container.current?.getBoundingClientRect();
		const horizontal = axis === "x" ? b[3] - b[2] : b[1] - b[0];
		const vertical = axis === "z" ? b[3] - b[2] : b[5] - b[4];
		if (size?.width && size.height) renderer.getActiveCamera().setParallelScale(Math.max(vertical, horizontal * size.height / size.width) / 2);
	};
	const fit = () => {
		const w = gw.current;
		const b = currentBounds();
		if (!w || !axis || !b) return;
		faceOn(w, axis, b);
		w.getRenderWindow().render();
	};
	const locate = () => {
		const w = gw.current;
		if (!w || !fromMm || !toMm || !axis) return;
		const b: ViewBounds = [0, 0, 0, 0, 0, 0];
		const length = Math.hypot(...toMm.map((value, i) => value - fromMm[i]));
		// Show both endpoints and the surrounding cells, even for a very short segment.
		const pad = Math.max(length * 0.7, 0.05);
		for (let i = 0; i < 3; i++) {
			b[2 * i] = Math.min(fromMm[i], toMm[i]) - pad;
			b[2 * i + 1] = Math.max(fromMm[i], toMm[i]) + pad;
		}
		faceOn(w, axis, b);
		w.getRenderer().resetCameraClippingRange();
		w.getRenderWindow().render();
	};

	const active = axis !== undefined;
	useEffect(() => {
		const w = gw.current;
		if (!w) return;
		const renderer = w.getRenderer();
		if (active) previousCamera.current = { requestId, view: readContourCamera(renderer.getActiveCamera()) };
		else if (previousCamera.current) {
			if (previousCamera.current.requestId === requestId) {
				applyContourCamera(renderer, previousCamera.current.view);
				w.getRenderWindow().render();
			}
			previousCamera.current = undefined;
		}
	}, [gw, active, requestId]);

	// A new axis starts face-on. Moving the plane keeps zoom and pan.
	useEffect(() => { if (axis) fit(); }, [gw, axis]);

	useEffect(() => {
		const w = gw.current;
		const regions = section?.regions;
		if (!w || !regions) return;
		const renderer = w.getRenderer();
		const owned: Disposable[] = [];
		const own = <T extends Disposable>(object: T): T => { owned.push(object); return object; };
		const entries = regions.filter(region => region.triangles.length).map(region => sectionRegionActors(own, region));
		const interfaces = sectionInterfaceActors(own, regions);
		const actors = [...entries.flatMap(entry => [entry.fill, entry.wire]), ...interfaces.map(entry => entry.actor)];
		actors.forEach(actor => renderer.addActor(actor));
		sectionActors.current = { regions: entries, interfaces };
		return () => {
			actors.forEach(actor => { if (!renderer.isDeleted()) renderer.removeActor(actor); });
			for (const object of owned.reverse()) object.delete();
			sectionActors.current = undefined;
		};
	}, [gw, section]);

	useEffect(() => {
		const w = gw.current;
		const entries = sectionActors.current;
		if (!w || !entries) return;
		for (const { region, fill, wire } of entries.regions) {
			const visible = drawing && !hidden?.has(region.region);
			fill.setVisibility(visible);
			wire.setVisibility(visible);
			fill.getProperty().setColor(...historicalMeshColors[background][region.kind]);
			wire.getProperty().setColor(...(background === "dark" ? [0.03, 0.11, 0.17] : [0.85, 0.91, 0.96]) as [number, number, number]);
			wire.getProperty().setOpacity(0.62);
		}
		for (const { actor, regions } of entries.interfaces) {
			actor.setVisibility(drawing && regions.every(region => !hidden?.has(region)));
			actor.getProperty().setColor(...(background === "dark" ? [0.98, 0.99, 1] : [0.09, 0.12, 0.17]) as [number, number, number]);
		}
		w.getRenderWindow().render();
	}, [gw, section, hidden, drawing, background]);

	useEffect(() => {
		const w = gw.current;
		if (!w || !bounds || !axis || coordinateMm === undefined) return;
		const renderer = w.getRenderer();
		const resources: Disposable[] = [];
		const own = <T extends Disposable>(object: T): T => { resources.push(object); return object; };
		const actors: SectionActor[] = [];
		if (!drawing) {
			const frame = boundsActor(own, bounds);
			frame.getProperty().setColor(0.49, 0.56, 0.63);
			frame.getProperty().setOpacity(0.28);
			frame.getProperty().setLineWidth(1);
			actors.push(frame, ...movingPlaneActors(own, bounds, axis, preview ?? coordinateMm));
		}
		if (drawing && fromMm && toMm) {
			const line = lineActor(own, new Float32Array([...fromMm, ...toMm]), new Uint32Array([2, 0, 1]), [0.13, 0.7, 0.24], 3);
			line.setUseBounds(false);
			line.getMapper()?.setRelativeCoincidentTopologyLineOffsetParameters(-3, -7);
			actors.push(line);
		}
		actors.forEach(actor => renderer.addActor(actor));
		renderer.resetCameraClippingRange(drawing ? currentBounds() : focusCameraBounds(bounds, bounds));
		w.getRenderWindow().render();
		return () => {
			actors.forEach(actor => { if (!renderer.isDeleted()) renderer.removeActor(actor); });
			for (const object of resources.reverse()) object.delete();
		};
	}, [gw, axis, coordinateMm, bounds, preview, drawing, fromMm, toMm]);

	useEffect(() => {
		const w = gw.current;
		const element = container.current;
		if (!w || !element || !axis || coordinateMm === undefined || !drawing) { setOverlay(undefined); return; }
		let frame = 0;
		const update = () => {
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				setOverlay({ scale: scaleAtCenter(w, element, axis, coordinateMm), from: screenPoint(w, element, fromMm),
					to: screenPoint(w, element, toMm), point: screenPoint(w, element, pointMm) });
			});
		};
		const camera = w.getRenderer().getActiveCamera().onModified(update);
		const resize = new ResizeObserver(update);
		resize.observe(element);
		update();
		return () => { cancelAnimationFrame(frame); resize.disconnect(); camera.unsubscribe(); };
	}, [gw, container, axis, coordinateMm, drawing, fromMm, toMm, pointMm]);

	useEffect(() => {
		const element = container.current;
		const w = gw.current;
		if (!element || !w) return;
		let down: { id: number; position: Pixel } | undefined;
		const onDown = (event: PointerEvent) => {
			if (event.isPrimary && event.button === 0 && optionsRef.current?.pick)
				down = { id: event.pointerId, position: [event.clientX, event.clientY] };
		};
		const onUp = (event: PointerEvent) => {
			const start = down;
			down = undefined;
			const options = optionsRef.current;
			if (!options?.pick || !options.section || options.preview !== undefined || start?.id !== event.pointerId ||
				Math.hypot(event.clientX - start.position[0], event.clientY - start.position[1]) > 4) return;
			const rect = element.getBoundingClientRect();
			const display = toDisplay(w, element, event.clientX - rect.left, event.clientY - rect.top);
			const point = onPlane(w, display, options.axis, options.coordinateMm);
			if (!point || !point.every((value, i) => value >= options.bounds[2 * i] - 1e-5 && value <= options.bounds[2 * i + 1] + 1e-5)) return;
			if (options.pick === "point") {
				const picker = vtkCellPicker.newInstance();
				picker.setTolerance(0);
				picker.setPickFromList(true);
				for (const entry of sectionActors.current?.regions ?? []) if (!options.hidden.has(entry.region.region)) picker.addPickList(entry.fill);
				picker.pick([...display, 0], w.getRenderer());
				const hit = picker.getCellId() >= 0;
				picker.delete();
				if (!hit) return;
			}
			options.onPick(point);
		};
		const cancel = () => { down = undefined; };
		element.addEventListener("pointerdown", onDown);
		element.addEventListener("pointerup", onUp);
		element.addEventListener("pointercancel", cancel);
		return () => {
			element.removeEventListener("pointerdown", onDown);
			element.removeEventListener("pointerup", onUp);
			element.removeEventListener("pointercancel", cancel);
		};
	}, [gw, container]);

	return { overlay: drawing ? overlay : undefined, fit, locate, bounds: currentBounds };
}
