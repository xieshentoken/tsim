import "@kitware/vtk.js/Rendering/Profiles/Geometry.js";
import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray.js";
import vtkCellArray from "@kitware/vtk.js/Common/Core/CellArray.js";
import vtkPlane from "@kitware/vtk.js/Common/DataModel/Plane.js";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import vtkSphereSource from "@kitware/vtk.js/Filters/Sources/SphereSource.js";
import vtkGenericRenderWindow from "@kitware/vtk.js/Rendering/Misc/GenericRenderWindow.js";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor.js";
import vtkColorTransferFunction from "@kitware/vtk.js/Rendering/Core/ColorTransferFunction.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import vtkCellPicker from "@kitware/vtk.js/Rendering/Core/CellPicker.js";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { SurfacePatch } from "../../../engine/surfaces.ts";
import type { ViewPayload } from "../../shared/api.ts";
import { COLORMAPS, type ColormapId } from "../../shared/colormap.ts";
import type { ContourSettings, ContourCamera } from "../../shared/contours.ts";
import type { FlowSliceResult } from "../../shared/flow-slices.ts";
import { DEFAULT_FLOW_SCALE, type FlowContourScale } from "../../shared/contours.ts";
import { contourLegend, drawFlow, flowRange, includeFlowBounds } from "./flowScene.ts";
import { applyContourCamera, readContourCamera, restoreDefaultCamera, standardContourCamera } from "./contourCamera.ts";
import { bindPanNavigation, setCameraProjection, zoomCamera } from "./cameraNavigation.ts";
import type { SceneFocus } from "./modelWindowFocus.ts";
import { boundsActor, focusCameraBounds, focusColor, lineActor, normalActor } from "./modelWindowActors.ts";
import { useHistoricalMeshScene, type HistoricalMeshSceneOptions } from "./useHistoricalMeshScene.ts";
import { useHistoricalSectionScene, type SectionSceneOptions } from "./useHistoricalSectionScene.ts";
import { checkpointSampleActor } from "./checkpointSampleActors.ts";
import { bindSurfaceScalars, thermalSurfaceScalars } from "./thermalSurfaceScalars.ts";
type Gw = ReturnType<typeof vtkGenericRenderWindow.newInstance>;
type Actor = ReturnType<typeof vtkActor.newInstance>;
export type Background = "light" | "dark";
export const BACKGROUNDS: Record<Background, { rgb: [number, number, number]; text: string }> = {
	light: { rgb: [0.957, 0.969, 0.984], text: "#1d2228" },
	dark: { rgb: [0.082, 0.09, 0.102], text: "#f2f4f7" },
};


export function useScene(container: RefObject<HTMLDivElement | null>, payload: ViewPayload | undefined, options: {
	patches: SurfacePatch[]; context: SurfacePatch[]; background: Background; colormap: ColormapId; field: string; deformed: boolean;
	meshTemperatures?: boolean;
	checkpointSamples?: boolean;
	flow?:{results:FlowSliceResult[];axis:"x"|"y"|"z";scale?:FlowContourScale;lineWidth:number};
	previewClip?: { origin: [number, number, number]; normal: [number, number, number] };
	previewOpacity?: number;
	modelOpacity?: number;
	/** Draw a comparison layer as transparent mesh edges, leaving the source skin visible. */
	previewWireframePrefix?:string;
	/** One native comparison keeps its camera while display surfaces change. */
	previewCameraKey?: string;
	solidOpacity: number; fluidVisible: boolean; lockedRange?: [number,number];
	selectedGeometry?: SurfacePatch;
	focus?: SceneFocus;
	/** Faces picked for a face group, drawn over the model in the highlight colour. */
	pickedFaces?: SurfacePatch;
	/** When set, a click (not a drag) on the model reports the merged-surface triangle under it. */
	onPickSurface?: (patch: SurfacePatch) => void;
	onPickTriangle?: (triangle: number) => void;
	contours?: Pick<ContourSettings,"reverse"|"bands"|"legend"|"hotspot"|"edges">;
	historicalMesh?: HistoricalMeshSceneOptions;
	historicalSection?: SectionSceneOptions;
}) {
	const {flow,patches,context,background,colormap,field,deformed,solidOpacity,previewOpacity,previewWireframePrefix,previewCameraKey,previewClip,fluidVisible,lockedRange,selectedGeometry,pickedFaces,onPickTriangle,onPickSurface,contours,focus,historicalMesh,historicalSection,meshTemperatures,checkpointSamples}=options;
	const { modelOpacity = 1 } = options;
	const historical = historicalMesh !== undefined;
	const gw=useRef<Gw>(undefined);
	const opacityRef = useRef(modelOpacity);
	const previewMaterials = useRef<Array<{ property: ReturnType<Actor["getProperty"]>; base: number }>>([]);
	const actorPatches=useRef(new Map<unknown,SurfacePatch>());
	const pickRef=useRef(onPickTriangle);
	pickRef.current=onPickTriangle;
	const pickSurfaceRef = useRef(onPickSurface);
	pickSurfaceRef.current = onPickSurface;
	const drawnPayload=useRef<ViewPayload>(undefined);
	const drawnPatches=useRef<SurfacePatch[]>(undefined);
	const drawnFlow=useRef<FlowSliceResult[]>(undefined);
	const drawnFocus=useRef<SceneFocus>(undefined);
	const drawnPreviewCameraKey=useRef<string>(undefined);
	const flowPlane = useRef<string>(undefined);
	const fitBounds = useRef<[number,number,number,number,number,number]>(undefined);
	const flowCameraPayload = useRef<ViewPayload>(undefined);
	const [speedRange,setSpeedRange] = useState<[number,number]>([0,1]);
	const [scale,setScale]=useState(0);
	const [range,setRange]=useState<[number,number]>([0,1]);
	const [hasData,setHasData]=useState(false);
	const [checkpointSampleCount,setCheckpointSampleCount]=useState(0);
	const [parallel,setParallel]=useState(false);
	const [pan,setPanState]=useState(false);
	const panRef=useRef(false);
	const setPan=(value:boolean)=>{panRef.current=value;setPanState(value);};
	useEffect(()=>{ if (!previewCameraKey || drawnPreviewCameraKey.current !== previewCameraKey) setPan(false); },[payload,previewCameraKey]);

	useEffect(() => {
		if (!container.current) return;
		const w = vtkGenericRenderWindow.newInstance({ background: BACKGROUNDS.light.rgb });
		w.setContainer(container.current);
		w.resize();
		gw.current = w;
		const unbindPan = bindPanNavigation(w.getInteractor(),()=>panRef.current);
		const camera = w.getRenderer().getActiveCamera();
		const subscription = camera.onModified(()=>setParallel(camera.getParallelProjection()));
		const observer = new ResizeObserver(() => w.resize());
		observer.observe(container.current);
		// Face picking stays a click; a drag rotates or pans only the camera.
		const element = container.current;
		let down: [number, number] | undefined;
		const onDown = (e: PointerEvent) => { down = [e.clientX, e.clientY]; };
		const onUp = (e: PointerEvent) => {
			const start = down;
			down = undefined;
			if ((!pickRef.current && !pickSurfaceRef.current) || !start || Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 4) return;
			const rect = element.getBoundingClientRect();
			const [vw, vh] = w.getApiSpecificRenderWindow().getSize();
			const picker = vtkCellPicker.newInstance();
			picker.setTolerance(0);
			picker.pick([((e.clientX - rect.left) / rect.width) * vw, vh - ((e.clientY - rect.top) / rect.height) * vh, 0], w.getRenderer());
			const actor = picker.getActors()[0];
			const cell = picker.getCellId();
			const patch = actor ? actorPatches.current.get(actor) : undefined;
			picker.delete();
			if (!patch || cell < 0) return;
			pickSurfaceRef.current?.(patch);
			pickRef.current?.(patch.triangleIds ? patch.triangleIds[cell] : cell);
		};
		element.addEventListener("pointerdown", onDown);
		element.addEventListener("pointerup", onUp);
		return () => {
			element.removeEventListener("pointerdown", onDown);
			element.removeEventListener("pointerup", onUp);
			subscription.unsubscribe();
			observer.disconnect();
			unbindPan();
			w.delete();
			gw.current = undefined;
		};
	}, []);

	useEffect(() => {
		opacityRef.current = modelOpacity;
		if (!previewMaterials.current.length) return;
		for (const { property, base } of previewMaterials.current) property.setOpacity(base * modelOpacity);
		gw.current?.getRenderWindow().render();
	}, [modelOpacity]);

	useEffect(() => {
		const w = gw.current;
		if (!w) return;
		const renderer = w.getRenderer();
		setCheckpointSampleCount(0);
		renderer.setBackground(...BACKGROUNDS[background].rgb);
		if (historical) {
			drawnPayload.current = undefined;
			drawnFocus.current = undefined;
			fitBounds.current = undefined;
			actorPatches.current.clear();
			setHasData(false);
			setScale(0);
			setRange([0, 1]);
			drawnPatches.current = undefined; drawnFlow.current = undefined;
			w.getRenderWindow().render();
			return;
		}
		if (!payload) {
			renderer.removeAllActors();
			drawnPayload.current = undefined;
			drawnPatches.current = undefined; drawnFlow.current = undefined;
			drawnFocus.current = undefined;
			drawnPreviewCameraKey.current = undefined;
			w.getRenderWindow().render();
			return;
		}
		renderer.removeAllActors();
		const resources: Array<{delete():void;isDeleted?():boolean}> = [];
		const own = <T extends {delete():void}>(object:T):T => { resources.push(object); return object; };
		const cleanup = () => {
			previewMaterials.current = [];
			if (!renderer.isDeleted()) renderer.removeAllActors();
			for (const resource of resources.reverse()) if (!resource.isDeleted?.()) resource.delete();
		};
		const { bundle } = payload;
		const preview = bundle.preview !== undefined;
		if (drawnPayload.current !== payload) flowPlane.current = undefined;
		const clipPlane = preview && previewClip ? own(vtkPlane.newInstance({ origin: previewClip.origin, normal: previewClip.normal })) : undefined;
		const shown = patches;
		const info = bundle.fields?.find((f) => f.id === field);
		const scalarsOf = (p: (typeof shown)[number]) => field === "T" ? thermalSurfaceScalars(p, !!meshTemperatures)
			: { association: "point" as const, values: p.fields?.[field] ?? new Float32Array(0) };
		// Colour range from what is visible: hidden 25 °C air would otherwise wash out a 54–56 °C heat sink.
		let lo = Infinity;
		let hi = -Infinity;
		for (const p of shown) {
			const { values, association } = scalarsOf(p);
			const indices = association === "cell" ? values.keys() : p.triangles;
			for (const i of indices) if (Number.isFinite(values[i])) { lo = Math.min(lo,values[i]); hi = Math.max(hi,values[i]); }
		}
		const validData = Number.isFinite(lo) && Number.isFinite(hi);
		setHasData(validData || !!flow?.results.some(r=>r.streamlines.speedMps.length > 0));
		if (!validData) [lo,hi] = [0,1];
		if (lockedRange) [lo,hi] = lockedRange;
		if (hi === lo) { const pad = Math.max(Math.abs(lo)*1e-6,1e-6); lo -= pad; hi += pad; }
		setRange([lo,hi]);
		// Exaggerate displacements so the largest is ~5 % of the model: real warpage is microns on millimetres.
		let scale = 0;
		if (deformed && shown.some((p) => p.displacementMm)) {
			let maxD = 0;
			const box = [Infinity, -Infinity];
			for (const p of shown) {
				for (let i = 0; i < p.positionsMm.length; i++) (box[0] = Math.min(box[0], p.positionsMm[i])), (box[1] = Math.max(box[1], p.positionsMm[i]));
				const d = p.displacementMm;
				if (d) for (let i = 0; i < d.length; i += 3) maxD = Math.max(maxD, Math.hypot(d[i], d[i + 1], d[i + 2]));
			}
			if (maxD > 0) scale = (0.05 * (box[1] - box[0])) / maxD;
		}
		setScale(scale);

		const lut = own(vtkColorTransferFunction.newInstance());
		lut.set({discretize: !!contours?.bands, numberOfValues:contours?.bands || 256});
		for (const [t, [r, g, b]] of COLORMAPS[colormap].stops) lut.addRGBPoint(lo + (contours?.reverse ? 1-t : t) * (hi - lo), r, g, b);

		let hottest = { T: -Infinity, at: [0, 0, 0] as [number, number, number] };
		actorPatches.current.clear();
		let sampledPoints = 0;
		const applyModelOpacity = (layer: Actor) => {
			const property = layer.getProperty();
			const base = property.getOpacity();
			previewMaterials.current.push({ property, base });
			property.setOpacity(base * opacityRef.current);
		};
		for (const p of [...shown,...context,...(selectedGeometry ? [selectedGeometry] : []),...(pickedFaces ? [pickedFaces] : []),...(focus?.surface ? [focus.surface] : [])]) {
			const isContext = context.includes(p);
			const poly = own(vtkPolyData.newInstance());
			let positions = p.positionsMm;
			if (scale > 0 && p.displacementMm) {
				positions = new Float32Array(p.positionsMm.length);
				for (let i = 0; i < positions.length; i++) positions[i] = p.positionsMm[i] + scale * p.displacementMm[i];
			}
			poly.getPoints().setData(positions, 3);
			const cells = new Uint32Array((p.triangles.length / 3) * 4);
			for (let k = 0, c = 0; k < p.triangles.length; k += 3) {
				cells[c++] = 3;
				cells[c++] = p.triangles[k];
				cells[c++] = p.triangles[k + 1];
				cells[c++] = p.triangles[k + 2];
			}
			const polys = own(vtkCellArray.newInstance());
			polys.setData(cells);
			poly.setPolys(polys);
			const mapper = own(vtkMapper.newInstance({ interpolateScalarsBeforeMapping: true }));
			mapper.setInputData(poly);
			const actor = own(vtkActor.newInstance());
			if (clipPlane) mapper.addClippingPlane(clipPlane);
			actor.setMapper(mapper);
			if (preview || isContext) {
				const componentColors = bundle.preview === "geometry" && p.previewColors?.length === positions.length ? p.previewColors : undefined;
				if (componentColors) {
					poly.getPointData().setScalars(own(vtkDataArray.newInstance({ name: "Component RGB", values: componentColors, numberOfComponents: 3 })));
					mapper.setScalarModeToUsePointData();
					mapper.setColorModeToDirectScalars();
					mapper.setInterpolateScalarsBeforeMapping(false);
					mapper.setScalarVisibility(true);
					actor.getProperty().setAmbient(p === selectedGeometry ? 0.5 : 0.3);
					actor.getProperty().setDiffuse(p === selectedGeometry ? 0.5 : 0.7);
					actor.getProperty().setSpecular(0.08);
					actor.getProperty().setSpecularPower(20);
				} else {
					// Mesh density and neutral context keep their established rendering.
					mapper.setScalarVisibility(false);
					actor.getProperty().setColor(0.72, 0.75, 0.8);
				}
				if (bundle.preview === "geometry" && p === selectedGeometry) {
					// Keep the part's identification colour while marking its selection.
					actor.getProperty().setEdgeVisibility(true);
					actor.getProperty().setEdgeColor(...(background === "dark" ? [0.95, 0.97, 1] : [0.08, 0.13, 0.2]) as [number, number, number]);
					actor.getProperty().setLineWidth(1.5);
				}
				if (bundle.preview === "mesh" && !p.faceEdges) {
					actor.getProperty().setEdgeVisibility(true);
					actor.getProperty().setEdgeColor(0.35, 0.38, 0.44);
				}
				if (p === pickedFaces || p === focus?.surface) {
					// Picked faces: one strong colour, slightly in front so they win the depth test.
					mapper.setScalarVisibility(false);
					mapper.setResolveCoincidentTopologyToPolygonOffset();
					mapper.setRelativeCoincidentTopologyPolygonOffsetParameters(-2, -2);
					actor.getProperty().setColor(...focusColor);
					if (p === focus?.surface) actor.setPickable(false);
					actor.getProperty().setAmbient(0.6);
					actor.getProperty().setDiffuse(0.4);
				}
			} else {
				const { values, association } = scalarsOf(p);
				bindSurfaceScalars(poly, mapper, own, field, { values, association });
				if (association === "cell") {
					for (let cell = 0; cell < values.length; cell++) if (values[cell] > hottest.T) {
						const at: [number, number, number] = [0, 0, 0];
						for (let vertex = 0; vertex < 3; vertex++) for (let axis = 0; axis < 3; axis++) at[axis] += positions[3 * p.triangles[cell * 3 + vertex] + axis] / 3;
						hottest = { T: values[cell], at };
					}
				} else {
					for (const i of p.triangles) if (values[i] > hottest.T) hottest = { T: values[i], at: [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]] };
				}
				mapper.setLookupTable(lut);
				mapper.setScalarRange(lo, hi);
				actor.getProperty().setAmbient(1); actor.getProperty().setDiffuse(0); actor.getProperty().setSpecular(0);
				actor.getProperty().setEdgeVisibility(meshTemperatures && !p.faceEdges?.length || (contours?.edges ?? false));
				actor.getProperty().setEdgeColor(...(background === "dark" ? [.75,.78,.85] : [.15,.2,.27]) as [number,number,number]);
			}
			if (isContext) {
				actor.getProperty().setOpacity(solidOpacity);
			} else if (!preview && fluidVisible && p.regionKind === "solid" && p.role !== "section") actor.getProperty().setOpacity(solidOpacity);
			if (preview && previewOpacity !== undefined && p !== focus?.surface) actor.getProperty().setOpacity(previewOpacity);
			if (focus && p !== focus.surface) actor.getProperty().setOpacity(0.23);
			if (preview && previewWireframePrefix && p.region.startsWith(previewWireframePrefix)) {
				actor.getProperty().setRepresentationToWireframe();
				actor.getProperty().setOpacity(0.45);
				actor.getProperty().setAmbient(1); actor.getProperty().setDiffuse(0); actor.getProperty().setSpecular(0);
				actor.getProperty().setLineWidth(1);
			}
			const fadeModel = preview && p !== pickedFaces && p !== focus?.surface;
			if (fadeModel) applyModelOpacity(actor);
			renderer.addActor(actor);
			if (checkpointSamples && payload.reviewGridCheckpoint && !preview && !isContext && shown.includes(p)) {
				const pixelRatio = w.getApiSpecificRenderWindow().getSize()[0] / Math.max(container.current?.clientWidth ?? 1, 1);
				const samples = checkpointSampleActor(own, p, lut, [lo, hi], pixelRatio, actor.getProperty().getOpacity());
				if (samples) { renderer.addActor(samples.actor); sampledPoints += samples.count; }
			}
			if (p.faceEdges?.length && (preview || field !== "T" || bundle.fields?.length || meshTemperatures)) {
				const wire = lineActor(own, positions, p.faceEdges,
					p === focus?.surface ? focusColor : background === "dark" ? [0.68, 0.73, 0.82] : [0.25, 0.30, 0.39],
					p === focus?.surface ? 2 : 1);
			if (focus && p !== focus.surface) wire.getProperty().setOpacity(0.13);
				if (fadeModel) applyModelOpacity(wire);
				renderer.addActor(wire);
			}
			actorPatches.current.set(actor, p);
		}
		setCheckpointSampleCount(sampledPoints);

		if (!preview && (contours?.hotspot ?? payload.request.markHotspot !== false) && Number.isFinite(hottest.T)) {
			const bounds = renderer.computeVisiblePropBounds();
			const size = Math.max(bounds[1] - bounds[0], bounds[3] - bounds[2], bounds[5] - bounds[4]);
			const sphere = own(vtkSphereSource.newInstance({ center: hottest.at, radius: size * 0.012, thetaResolution: 24, phiResolution: 24 }));
			const mapper = own(vtkMapper.newInstance({ scalarVisibility: false }));
			mapper.setInputConnection(sphere.getOutputPort());
			const marker = own(vtkActor.newInstance());
			marker.setMapper(mapper);
			marker.getProperty().setColor(0.1, 0.75, 1.0);
			renderer.addActor(marker);
		}

		if (preview) {
			fitBounds.current = undefined;
			const camera = renderer.getActiveCamera();
			const sharedCamera = !!previewCameraKey && drawnPreviewCameraKey.current === previewCameraKey;
			if (!sharedCamera && (drawnPayload.current !== payload || drawnFocus.current && !focus)) {
				camera.setPosition(1, -1.4, 0.9);
				camera.setFocalPoint(0, 0, 0);
				camera.setViewUp(0, 0, 1);
				renderer.resetCamera();
			}
			if (focus) {
				const visible = renderer.computeVisiblePropBounds();
				let bounds = focusCameraBounds(focus.bounds, visible);
				if (focus.pointMm) {
					// Camera context is visual only; the evidence bounds remain the exact measured point.
					const span = Math.max(visible[1]-visible[0], visible[3]-visible[2], visible[5]-visible[4], 0.1) * 0.3;
					bounds = focus.pointMm.flatMap(value => [value-span/2, value+span/2]) as typeof bounds;
					const sphere = own(vtkSphereSource.newInstance({ center: focus.pointMm, radius: span * 0.012, thetaResolution: 16, phiResolution: 16 }));
					const mapper = own(vtkMapper.newInstance({ scalarVisibility: false })); mapper.setInputConnection(sphere.getOutputPort());
					const marker = own(vtkActor.newInstance()); marker.setMapper(mapper); marker.getProperty().setColor(...focusColor); renderer.addActor(marker);
				}
				if (focus.normal) renderer.addActor(normalActor(own, focus.normal.originMm, focus.normal.direction, focus.normal.lengthMm));
				if (focus.marker) {
					const marker: typeof bounds = [...focus.bounds];
					for (let axis = 0; axis < 6; axis += 2) if (marker[axis] === marker[axis + 1]) {
						marker[axis] = bounds[axis];
						marker[axis + 1] = bounds[axis + 1];
					}
					renderer.addActor(boundsActor(own, marker));
				}
				if (drawnFocus.current?.request !== focus.request || drawnFocus.current?.id !== focus.id || !sharedCamera && drawnPayload.current !== payload) {
					renderer.resetCamera(bounds);
					renderer.resetCameraClippingRange();
				}
			}
			drawnPreviewCameraKey.current = previewCameraKey;
			drawnFocus.current = focus;
			drawnPayload.current = payload;
			w.getRenderWindow().render();
			drawnPatches.current = patches; drawnFlow.current = flow?.results;
			return cleanup;
		}

		// Snapshot physical geometry before adding camera-dependent screen-width ribbons.
		fitBounds.current = flow ? includeFlowBounds(flow.results,renderer.computeVisiblePropBounds()) : undefined;
		const text = BACKGROUNDS[background].text;
		const cssWidth = () => container.current?.clientWidth ?? 1;
		const bar = contourLegend(own,lut,info ? `${info.label} (${info.unit})` : flow ? "Solid temperature (°C)" : "Temperature (°C)",text,cssWidth,flow ? "left" : undefined);
		if (contours?.legend !== false && validData) renderer.addActor(bar);
		if (flow) {
			const speedStyle = flow.scale ?? DEFAULT_FLOW_SCALE;
			const speedLimits = flowRange(flow.results,speedStyle.range);setSpeedRange(speedLimits);
			const speedLut = drawFlow(renderer,own,flow.results,speedStyle,speedLimits,flow.lineWidth,container.current!);
			if (contours?.legend !== false && flow.results.some(r=>r.streamlines.speedMps.length > 0)) renderer.addActor(contourLegend(own,speedLut,"Speed |U| (m/s)",text,cssWidth,"right"));
		}

		const camera = renderer.getActiveCamera();
		if (drawnPayload.current !== payload && bundle.twoD) {
			// 2D cases are drawn face-on: looking along +y at the x–z plane.
			camera.setPosition(0, -1, 0);
			camera.setFocalPoint(0, 0, 0);
			camera.setViewUp(0, 0, 1);
		} else if (drawnPayload.current !== payload) {
			camera.setPosition(1, -1.4, 0.9);
			camera.setFocalPoint(0, 0, 0);
			camera.setViewUp(0, 0, 1);
		}
		if (drawnPayload.current !== payload) renderer.resetCamera();
		if (drawnPayload.current !== payload && payload.contour?.settings?.camera) applyContourCamera(renderer,payload.contour.settings.camera);
		if (flow && flow.results.length && flowPlane.current !== `${payload.request.runId}:${flow.axis}`) {
			if (flowCameraPayload.current !== payload && payload.request.display === "surface" && payload.contour?.settings?.display === "flow" && payload.contour.settings.camera) applyContourCamera(renderer,payload.contour.settings.camera);
			else standardContourCamera(renderer,flow.axis,fitBounds.current);
			flowCameraPayload.current = payload;
			flowPlane.current = `${payload.request.runId}:${flow.axis}`;
		} else if (!flow) flowPlane.current = undefined;
		drawnPreviewCameraKey.current = undefined;
		drawnPayload.current = payload;
		w.getRenderWindow().render();
		drawnPatches.current = patches; drawnFlow.current = flow?.results;
		return cleanup;
	}, [payload, flow?.results, flow?.axis, flow?.scale, flow?.lineWidth, patches, context, background, colormap, field, deformed, solidOpacity, previewOpacity, previewWireframePrefix, previewCameraKey, previewClip, fluidVisible, lockedRange, selectedGeometry, pickedFaces, focus, historical, meshTemperatures, checkpointSamples, contours?.reverse, contours?.bands, contours?.legend, contours?.hotspot, contours?.edges]);

	const historyScene = useHistoricalMeshScene(gw, historicalMesh, background, modelOpacity);
	const sectionScene = useHistoricalSectionScene(gw, container, historicalSection, background, historicalMesh?.requestId);
	const viewBounds = () => historicalSection ? sectionScene.bounds() : historical ? historyScene.bounds() : fitBounds.current;
	return {scale,range,speedRange,hasData,checkpointSampleCount,ready:drawnPayload.current===payload && drawnPatches.current===patches && drawnFlow.current===flow?.results,parallel,pan,setPan, locateHistoricalPatch: historyScene.locate,
		sectionOverlay: sectionScene.overlay, locateSectionMeasure: sectionScene.locate,
		zoom:(factor:number)=>{if(gw.current){const r=gw.current.getRenderer();zoomCamera(r.getActiveCamera(),factor);r.resetCameraClippingRange(viewBounds());gw.current.getRenderWindow().render();}},
		projection:(value:boolean)=>{if(gw.current){const r=gw.current.getRenderer();setCameraProjection(r.getActiveCamera(),value);r.resetCameraClippingRange(viewBounds());gw.current.getRenderWindow().render();}},
		fit:()=>{if (historicalSection) { sectionScene.fit(); return; } gw.current?.getRenderer().resetCamera(viewBounds());gw.current?.getRenderWindow().render();},
		restoreView:()=>{if (historicalSection) { setPan(false); sectionScene.fit(); return; } if(gw.current && payload){const renderer=gw.current.getRenderer();setPan(false);restoreDefaultCamera(renderer,{twoD:payload.bundle.twoD,flowAxis:flow?.axis,bounds:viewBounds()});gw.current.getRenderWindow().render();}},
		camera:()=>gw.current ? readContourCamera(gw.current.getRenderer().getActiveCamera()) : undefined,
		restoreCamera:(value?:ContourCamera)=>{if(gw.current){applyContourCamera(gw.current.getRenderer(),value);gw.current.getRenderWindow().render();}},
		direction:(value:"iso"|"x"|"y"|"z")=>{if(gw.current){standardContourCamera(gw.current.getRenderer(),value,viewBounds());gw.current.getRenderWindow().render();}},
		capture:async()=>{ const w = gw.current; if(!w) throw new Error("The contour view is not ready.");
			const canvas = container.current?.querySelector("canvas");
			const factor = Math.min(2,4096/Math.max(canvas?.width??1,canvas?.height??1,1));
			const images = w.getRenderWindow().captureImages("image/png",{scale:factor}); w.getRenderWindow().render();
			if(!images.length) throw new Error("Could not capture the contour view.");
			let timer:ReturnType<typeof setTimeout> | undefined;
			try { return await Promise.race([images[0],new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Contour capture timed out. Keep the view visible and try again.")),10000);})]); }
			finally { clearTimeout(timer); } }};
}
