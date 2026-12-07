import { cadBindingFocus } from "./viewer/cadPreprocessingDisplay.ts";
import type { CadPreprocessingBinding } from "../shared/cad-preprocessing.ts";
import { useCadPreprocessingView } from "./viewer/useCadPreprocessingView.ts";
import { useInterfaceSurface } from "./viewer/useInterfaceSurface.ts";
import { useCandidateMeshView } from "./viewer/useCandidateMeshView.ts";
import { flowLineWidth } from "../shared/flow-style.ts";
import { Select, SelectOption } from "./ui/Select.tsx";
/**
 * 3D results viewer (vtk.js, WebGL). Draws a SurfaceBundle with a choice of
 * colour maps, a °C legend, a hotspot marker and per-region toggles, on a light
 * or dark background (remembered between sessions).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { COLORMAPS, DEFAULT_COLORMAP, type ColormapId } from "../shared/colormap.ts";
import { useScene, type Background } from "./viewer/useScene.ts";
import { useTemperatureView } from "./viewer/useTemperatureView.ts";
import { TemperatureControls } from "./viewer/TemperatureControls.tsx";
import type { ViewPayload } from "../shared/api.ts";
import { Icon } from "./ui/Icon.tsx";
import { ObjectMenu } from "./ui/ObjectMenu.tsx";
import { ModelParts } from "./viewer/ModelParts.tsx";
import { useGeometryParts } from "./viewer/useGeometryParts.ts";
import { PreviewNotes } from "./viewer/PreviewNotes.tsx";
import { useContourView } from "./viewer/useContourView.ts";
import { ContourEditor } from "./viewer/ContourEditor.tsx";
import { contourFigure } from "./viewer/contourFigure.ts";
import { CameraControls } from "./viewer/CameraControls.tsx";
import { FacePicker, faceKey, type PickedFace } from "./viewer/FacePicker.tsx";
import { WorkflowMeshControls } from "./viewer/WorkflowMeshControls.tsx";
import type { HistoricalMeshPayload, HistoricalMeshSelection, ModelWindowSummary } from "../shared/model-window.ts";
import type { WorkflowPreviewModel } from "../shared/simulation-workflow.ts";
import { ModelWindowPanel } from "./viewer/ModelWindowPanel.tsx";
import { useModelWindow } from "./viewer/useModelWindow.ts";
import { faceOfTriangle, facesSurface } from "./viewer/geometryParts.ts";
import type { ContourCamera } from "../shared/contours.ts";
import type { HistoricalMeshPreview } from "./workspace/historicalMeshPreview.ts";
import { HistoricalMeshPanel } from "./viewer/HistoricalMeshPanel.tsx";
import { useHistoricalMeshView } from "./viewer/useHistoricalMeshView.ts";
import { HistoricalSectionViewport } from "./viewer/HistoricalSectionViewport.tsx";
import { sectionEndpoint, useHistoricalSection } from "./viewer/useHistoricalSection.ts";

import type { SceneFocus } from "./viewer/modelWindowFocus.ts";
import type { WorkflowReviewController } from "./workflow/SimulationWorkflowCard.tsx";
import { useViewportCamera } from "./viewer/useViewportCamera.ts";
import { useViewerPanelInset } from "./viewer/useViewerWindow.ts";
import { useDomainReview } from "./viewer/useDomainReview.ts";
import { ModelOperationReview, type ModelReviewNavigation } from "./viewer/ModelOperationReview.tsx";
import { CHECKPOINT_POINT_SIZE_CSS } from "./viewer/checkpointSampleActors.ts";
import { useThermalSurfaceDisplay } from "./viewer/useThermalSurfaceDisplay.ts";
import { ThermalSurfaceControls } from "./viewer/ThermalSurfaceControls.tsx";
import { thermalSurfaceScalars } from "./viewer/thermalSurfaceScalars.ts";

const noContext: ViewPayload["bundle"]["patches"] = [];

/** A viewer preference kept in localStorage; falls back to `fallback` if missing or invalid. */
function usePreference<T extends string>(key: string, allowed: readonly T[], fallback: T): [T, (v: T) => void] {
	const [value, setValue] = useState<T>(() => {
		try {
			const saved = localStorage.getItem(key) as T | null;
			return saved && allowed.includes(saved) ? saved : fallback;
		} catch {
			return fallback;
		}
	});
	const set = (v: T) => {
		setValue(v);
		try {
			localStorage.setItem(key, v);
		} catch {
			// Storage unavailable: the choice lasts for this session only.
		}
	};
	return [value, set];
}

export function Viewer({ following = true, canFollow, canSelect, onSelectView, onFollowStep, payload: basePayload, previewing, previewError, previewProgress, onCancelPreview, onRetryPreview, modelWindow, reviewController, reviewNavigation, modelNavigation = 0, onShowWorkflowModel, onMeshViewChange, onDomainViewChange, workflowMeshOptions, onSelectWorkflowMesh, historicalMesh, onCloseHistoricalMesh }: {
	payload?: ViewPayload; previewing?: string; previewError?: string; previewProgress?: string; onCancelPreview?: () => void; onRetryPreview?: () => void;
	following?: boolean; canFollow?: boolean; canSelect?: boolean; onSelectView?(): void; onFollowStep?(): void;
	reviewController?: WorkflowReviewController;
	reviewNavigation?: ModelReviewNavigation;
	onDomainViewChange?: (identity?: string) => void;
	modelWindow?: ModelWindowSummary; modelNavigation?: number; onMeshViewChange?: (identity?: string) => void; onShowWorkflowModel?: (model: WorkflowPreviewModel) => void;
	workflowMeshOptions?: Omit<HistoricalMeshPayload, "topology">; onSelectWorkflowMesh?(selection?: HistoricalMeshSelection): void;
	historicalMesh?: HistoricalMeshPreview; onCloseHistoricalMesh?: () => void;
}) {
	const review = reviewController?.view.modelReview;
	const stepVisible = !basePayload?.reviewGridCheckpoint && (!review || following);
	const model = useModelWindow(basePayload, modelWindow, review ? 0 : modelNavigation, onShowWorkflowModel);
	const domains = useDomainReview(reviewController, stepVisible);
	const candidate = useCandidateMeshView(reviewController);
	const interfaceSurface=useInterfaceSurface(reviewController);
	const cadComparison=useCadPreprocessingView(reviewController, stepVisible && !historicalMesh);
	const candidatePreview = stepVisible ? candidate : { ...candidate, payload: undefined, shown: false };
	const [reviewOpened, setReviewOpened] = useState(true);
	const [navigations, setNavigations] = useState<ModelReviewNavigation[]>([]);
	const nextNavigation = useRef(0);
	const followReview = useRef<()=>void>(()=>{});
	followReview.current=()=>{
		onFollowStep?.();
		const source=reviewController?.view.currentAnalysisModel??modelWindow?.preview;
		if(source)onShowWorkflowModel?.(source);
	};
	const project = reviewController?.project, taskId = reviewController?.taskId;
	useEffect(() => {
		const unsubscribe = window.thermal.onAgentEvent(event => {
			if (event.kind !== "openModelReview" || event.project !== project || event.taskId !== taskId) return;
			const target = { ...event, request: ++nextNavigation.current };
			if(event.targetId==="local-interface")followReview.current?.();
			setNavigations(previous => [target, ...previous.filter(item => item.identity !== target.identity)].slice(0, 2));
			setReviewOpened(true);
		});
		return () => unsubscribe();
	}, [project, taskId]);
	useEffect(() => {
		if (!reviewNavigation || reviewNavigation.identity !== review?.identity) return;
		const target = { ...reviewNavigation, request: ++nextNavigation.current };
		setNavigations(previous => [target, ...previous.filter(item => item.identity !== target.identity)].slice(0, 2));
		setReviewOpened(true);
	}, [reviewNavigation, review?.identity]);
	const currentReviewNavigation = stepVisible ? navigations.find(item => item.identity === review?.identity) : undefined;
	const history = useHistoricalMeshView(historicalMesh);
	const section = useHistoricalSection(history.data);
	const { plane, bounds, endpoints, point } = section;
	const fromMm = useMemo(() => plane && sectionEndpoint(endpoints.fromMm, plane.axis, plane.coordinateMm), [endpoints.fromMm, plane]);
	const toMm = useMemo(() => plane && sectionEndpoint(endpoints.toMm, plane.axis, plane.coordinateMm), [endpoints.toMm, plane]);
	const pointMm = useMemo(() => plane && sectionEndpoint(point, plane.axis, plane.coordinateMm), [point, plane]);
	const sectionState = plane && (section.preview !== undefined ? "preview" : section.cutPending ? "loading" : section.cutError ? "error" : "ready");
	const sectionRegions = sectionState === "ready" ? (section.section?.regions ?? []).filter(region => region.triangles.length && !history.hidden.has(region.region)).map(region => region.region) : [];
	const showingHistory = !!historicalMesh;
	const payload = showingHistory ? history.payload : stepVisible ? cadComparison.payload ?? interfaceSurface.payload ?? candidatePreview.payload ?? domains.payload ?? model.payload : basePayload;
	const [sourceBinding, setSourceBinding] = useState<{identity:string;binding:CadPreprocessingBinding;request:number}>();
	const sourceBindingFocus = useMemo(() => sourceBinding && sourceBinding.identity === review?.identity && model.matchingModel && !model.meshPayload && basePayload ? cadBindingFocus(basePayload, sourceBinding.binding, sourceBinding.request) : undefined, [sourceBinding, review?.identity, model.matchingModel, model.meshPayload, basePayload]);
	const [repairFocus, setRepairFocus] = useState<{ identity: string; navigation?: number; sourceSha256?:string; focus: SceneFocus }>();
	const currentRepairFocus = repairFocus?.identity === review?.identity && (repairFocus?.sourceSha256
		? repairFocus.sourceSha256 === review?.sourceSha256 && model.matchingModel && !model.meshPayload
		: repairFocus?.navigation === modelNavigation && (model.matchingModel || model.meshPayload)) ? repairFocus?.focus : undefined;
	const sceneFocus = !stepVisible || candidatePreview.shown || interfaceSurface.payload ? undefined : cadComparison.shown ? undefined : domains.shown ? domains.focus : sourceBindingFocus ?? currentRepairFocus ?? model.focus;
	const showingInterface = !!cadComparison.payload && payload === cadComparison.payload || !!interfaceSurface.payload && payload === interfaceSurface.payload;
	const workflowMesh = payload?.nativeWorkflowMesh;
	const shownDomainIdentity = !showingHistory && !showingInterface && !candidatePreview.shown && domains.shown ? reviewController?.view.modelReview?.identity : undefined;
	useEffect(() => { onDomainViewChange?.(shownDomainIdentity); }, [onDomainViewChange, shownDomainIdentity]);
	const shownMesh = stepVisible && !showingInterface && !candidatePreview.shown && model.meshPayload && !domains.shown ? modelWindow?.mesh.identity : undefined;
	useEffect(() => { onMeshViewChange?.(shownMesh); }, [onMeshViewChange, shownMesh]);
	const container = useRef<HTMLDivElement>(null);
	const stage = useRef<HTMLDivElement>(null);
	useViewerPanelInset(stage);
	const surfaceDisplay = useThermalSurfaceDisplay(payload);
	const temperature = useTemperatureView(payload, surfaceDisplay.bundle);
	const geometry = useGeometryParts(payload?.bundle, payload?.workflowModel?.focusBodyIndices);
	const hasParts = !showingHistory && !!geometry.parts?.length;
	const [modelOpacityPercent, setModelOpacityPercent] = useState(100);
	const showModelOpacity = !!payload?.bundle.preview && !shownDomainIdentity && !plane;
	const modelOpacity = showModelOpacity ? modelOpacityPercent / 100 : 1;
	const {regions,hidden,setHidden} = temperature;
	const [preferredBackground, setPreferredBackground] = usePreference<Background>("viewer.background", ["light", "dark"], "light");
	const [preferredColormap, setPreferredColormap] = usePreference<ColormapId>("viewer.colormap", Object.keys(COLORMAPS) as ColormapId[], DEFAULT_COLORMAP);
	const [checkpointColormap, setCheckpointColormap] = usePreference<ColormapId>("viewer.checkpoint-colormap", Object.keys(COLORMAPS) as ColormapId[], "viridis");
	const contour = useContourView(payload,temperature,{background:preferredBackground,colormap:payload?.reviewGridCheckpoint ? checkpointColormap : preferredColormap});
	const [positionPending,setPositionPending] = useState(false);
	const [editing,setEditing] = useState(false);
	const [picking,setPicking] = useState(false);
	const [picked,setPicked] = useState<PickedFace[]>([]);
	const pickable = payload?.bundle.preview === "geometry" && !!geometry.parts?.some((p) => p.faceRanges?.length);
	const pickedSurface = useMemo(() => pickable ? facesSurface(payload?.bundle, new Set(picked.map(faceKey))) : undefined, [pickable, payload, picked]);
	useEffect(() => { setPicked([]); setPicking(false); }, [payload?.bundle]);
	const togglePick = (triangle: number) => {
		const hit = faceOfTriangle(geometry.parts ?? [], triangle);
		if (!hit) return;
		const face = { bodyIndex: hit.part.bodyIndex, faceIndex: hit.faceIndex, part: hit.part.name };
		setPicked((current) => current.some((f) => faceKey(f) === faceKey(face)) ? current.filter((f) => faceKey(f) !== faceKey(face)) : [...current, face]);
	};
	const result = !!payload && !payload.bundle.preview;
	const editableResult = result && !payload?.reviewGridCheckpoint;
	const {field,deformed} = contour.settings;
	const surfaceStyleAvailable = result && field === "T" && !payload?.bundle.fields?.length && !showingHistory && temperature.mode === "surface";
	const meshTemperatures = surfaceStyleAvailable && surfaceDisplay.displayed === "mesh";
	const displayBundle = surfaceDisplay.bundle ?? payload?.bundle;
	const background = result ? contour.settings.background : preferredBackground;
	const colormap = result ? contour.settings.colormap : preferredColormap;
	const setField = (field:string) => { contour.update({field}); temperature.setLockedRange(undefined); };
	const setBackground = (background:Background) => { setPreferredBackground(background); if (!showingHistory) contour.update({background}); };
	const setColormap = (colormap:ColormapId) => { if (payload?.reviewGridCheckpoint) setCheckpointColormap(colormap); else setPreferredColormap(colormap); contour.update({colormap}); };
	const patches = showingHistory ? noContext : showingInterface && payload ? payload.bundle.patches : hasParts ? geometry.patches : temperature.shown;
	const scene=useScene(container,payload,{
		meshTemperatures, checkpointSamples: meshTemperatures && !!payload?.reviewGridCheckpoint,
		flow:!showingHistory && !showingInterface && temperature.mode === "flow" ? {results:temperature.flow.results,axis:temperature.axis,scale:contour.settings.flowScale,lineWidth:flowLineWidth(contour.settings.flowLineWidth)} : undefined,
		patches,context:showingHistory || showingInterface ? noContext : temperature.context,background,colormap,field,deformed,solidOpacity:temperature.opacity,modelOpacity,
		fluidVisible:temperature.fluidVisible,lockedRange:temperature.lockedRange,selectedGeometry:hasParts ? geometry.selectedPatch : undefined,
		pickedFaces:pickedSurface,focus:showingHistory ? undefined : sceneFocus,previewCameraKey:cadComparison.cameraKey,previewWireframePrefix:cadComparison.shown && cadComparison.mode === "overlay" ? "candidate:" : undefined,previewOpacity:!showingInterface && !candidatePreview.shown && domains.shown ? domains.opacity : undefined,previewClip:cadComparison.shown ? cadComparison.clip : interfaceSurface.payload || candidatePreview.shown ? undefined : domains.clip,onPickTriangle:pickable && picking ? togglePick : undefined,
		onPickSurface: !showingInterface && !candidatePreview.shown && domains.shown ? patch => { const face = domains.data?.faces.find(face => face.regionId === patch.region && face.patchId === patch.patch); if (face) domains.selectFace(face.id); } : undefined,
		contours:contour.settings,historicalMesh:showingHistory ? {
			requestId: historicalMesh?.requestId,
			topology: history.topology, hidden: history.hidden, selected: history.selected, isolated: history.isolated,
			section: plane ? { axis: plane.axis, coordinateMm: section.preview ?? plane.coordinateMm, onlySection: section.onlySection || history.patchOnly } : undefined,
		} : workflowMesh ? { topology: workflowMesh, hidden, isolated: false, showEdges: true } : undefined,
		historicalSection: plane && bounds ? { ...plane, bounds, section: section.section, preview: section.preview, hidden: history.hidden,
			pick: section.pick, fromMm, toMm, pointMm, onPick: section.pickPoint } : undefined,
	});
	const cameraIdentity = cadComparison.cameraKey ?? (payload && JSON.stringify([payload.request.runId, payload.workflowModel?.id, historicalMesh?.runId,
		payload.bundle.preview, shownDomainIdentity, shownMesh, sceneFocus?.id]));
	useViewportCamera(following ? "step" : "selected", cameraIdentity, scene);
	const priorView = useRef<{ payload?: ViewPayload; navigation: number; camera?: ContourCamera; pan: boolean }>(undefined);
	useLayoutEffect(() => {
		if (showingHistory && !priorView.current) priorView.current = { payload: model.payload, navigation: modelNavigation, camera: scene.camera(), pan: scene.pan };
	}, [showingHistory, model.payload, modelNavigation]);
	useEffect(() => {
		if (showingHistory || !priorView.current) return;
		const saved = priorView.current;
		priorView.current = undefined;
		if (saved.payload !== model.payload || saved.navigation !== modelNavigation) return;
		scene.restoreCamera(saved.camera);
		scene.setPan(saved.pan);
	}, [showingHistory, model.payload, modelNavigation]);
	const restoreModel = () => {
		cadComparison.hide();
		setSourceBinding(undefined);
		if (hasParts) geometry.reset();
		else setHidden(new Set());
		model.reset();
		domains.reset();
		setRepairFocus(undefined);
		scene.restoreView();
	};
	const showCadSource = () => { interfaceSurface.hide(); candidate.hide(); domains.hide(); model.showCad(); };
	const inspectCadBinding = (binding: CadPreprocessingBinding) => {
		if (!review) return;
		cadComparison.hide(); showCadSource(); setRepairFocus(undefined);
		setSourceBinding({ identity: review.identity, binding, request: Date.now() });
	};
	const locateCadIssue = (focus: SceneFocus) => {
		if (!review) return;
		setSourceBinding(undefined); cadComparison.hide();
		// Source-bound CAD evidence survives the original STEP's first asynchronous load.
		// Manual selected views are still protected by stepVisible and matchingModel.
		setRepairFocus({ identity: review.identity, sourceSha256: review.sourceSha256, focus });
	};
	const returnToSource = () => { setSourceBinding(undefined); cadComparison.hide(); showCadSource(); setRepairFocus(undefined); };

	const completeFlow = temperature.flow.lineCount > 0 && temperature.shown.some(p => p.regionKind === "solid" && p.triangles.some(i => Number.isFinite(p.temperatureC[i])));
	const unit = payload?.bundle.fields?.find(f=>f.id===field)?.unit ?? "°C";
	const exportImage = () => void contour.perform(async()=>{
		if(!payload?.contour) throw new Error("Reopen this result before exporting its contour view.");
		const settings = contour.snapshot(scene.camera());
		const dataUrl = await contourFigure(await scene.capture(),payload,settings,scene.range,scene.scale,temperature.mode === "flow" ? scene.speedRange : undefined);
		const path = await window.thermal.exportContourImage({key:payload.contour.key,dataUrl});
		return path ? `PNG exported: ${path.split(/[\\/]/).at(-1)}` : "Export cancelled.";
	});
	const nativeMesh = !showingHistory && (shownMesh || workflowMesh);
	const meshOptions = !showingHistory && (model.meshPayload && payload === model.meshPayload ? model.currentMesh?.data : following && onSelectWorkflowMesh ? workflowMeshOptions : payload?.workflowMeshPreview);
	const selectMesh = model.meshPayload && payload === model.meshPayload ? (selection?: HistoricalMeshSelection) => { void model.load(selection); } : onSelectWorkflowMesh;
	return (
		<div className={"viewer"+(editing&&editableResult?" contour-open":"")+(pickable&&picking?" picking-faces":"")+(plane&&section.pick?" picking-section":"")} data-temperature-style={surfaceStyleAvailable ? surfaceDisplay.displayed : undefined} data-continuous-surface-phase={payload?.reviewGridCheckpoint ? surfaceDisplay.phase : undefined} data-sampled-boundary-points={payload?.reviewGridCheckpoint ? scene.checkpointSampleCount : undefined} data-checkpoint-point-size={meshTemperatures && payload?.reviewGridCheckpoint ? CHECKPOINT_POINT_SIZE_CSS : undefined} data-review-grid-checkpoint={payload?.reviewGridCheckpoint?.id} data-view-source={following ? "step" : "selected"} data-review-identity={review?.identity} data-candidate-mesh-preview={candidatePreview.shown ? reviewController?.view.candidateMesh?.id : undefined} data-model-window-view={history.payload || sectionState === "ready" || nativeMesh ? "polyMesh" : undefined}
			data-cad-comparison={cadComparison.shown ? cadComparison.mode : undefined} data-cad-overlay-style={cadComparison.shown && cadComparison.mode === "overlay" ? "source-skin-candidate-wireframe" : undefined} data-cad-comparison-camera={cadComparison.cameraKey} data-cad-comparison-section={cadComparison.shown ? cadComparison.clipAxis : undefined}
			data-operation-review={review && reviewOpened && stepVisible && !showingHistory ? "open" : undefined}
			data-historical-mesh-run={historicalMesh?.runId} data-model-window-focus={showingHistory ? undefined : sceneFocus?.id} data-model-window-bounds={showingHistory ? undefined : sceneFocus?.bounds.join(",")} data-domain-clipping={!candidatePreview.shown && domains.shown ? domains.clipAxis : undefined} data-domain-preview={!candidatePreview.shown && domains.shown ? reviewController?.view.modelReview?.previewIdentity : undefined}
			data-historical-section={sectionState} data-historical-section-axis={plane?.axis} data-historical-section-coordinate={section.preview ?? plane?.coordinateMm}
			data-field={field} data-bands={contour.settings.bands} data-selected-part={geometry.selected ?? ""} data-visible-parts={hasParts ? geometry.visibleParts.map(p => p.id).join(",") : undefined} data-preview-render-actors={hasParts ? geometry.patches.length + (geometry.selectedPatch ? 1 : 0) : undefined}
			data-visible-regions={(plane ? sectionRegions : showingHistory ? history.visibleRegions : workflowMesh ? temperature.selection : [...new Set(temperature.shown.map(p => p.region))]).join(",")} data-temperature-range={scene.range.join(",")}
			data-speed-range={!showingHistory && temperature.mode === "flow" ? scene.speedRange.join(",") : undefined} data-streamline-count={!showingHistory && temperature.mode === "flow" ? temperature.flow.lineCount : undefined} data-flow-line-width={!showingHistory && temperature.mode === "flow" ? flowLineWidth(contour.settings.flowLineWidth) : undefined} data-flow-continuity={!showingHistory && temperature.mode === "flow" ? temperature.flowContinuity : undefined} data-flow-spacing={!showingHistory && temperature.mode === "flow" ? temperature.flow.results.map(r=>r.sampling?.spacingMm).filter(v=>v !== undefined).join(",") : undefined} data-flow-points={!showingHistory && temperature.mode === "flow" ? temperature.flow.pointCount : undefined} data-display={showingHistory ? "surface" : temperature.mode} data-selected-regions={showingHistory ? undefined : temperature.selection.join(",")} data-slice-position={!showingHistory && temperature.mode !== "surface" ? temperature.positionMm : undefined}>
			<div className="viewer-stage" ref={stage}><div className="viewer-canvas" ref={container} inert={contour.busy} />
				{plane && <HistoricalSectionViewport key={plane.axis} view={section} overlay={scene.sectionOverlay} />}
				{result && !scene.hasData && temperature.mode === "surface" && <div className="contour-empty" role="status">Select an object with result data to display its contours.</div>}
				{editableResult && editing && <ContourEditor samplingPending={temperature.sampling} flowStyle={temperature.mode === "flow" ? {spacingMm:temperature.flowSpacingMm,continuity:temperature.flowContinuity,lineWidth:flowLineWidth(contour.settings.flowLineWidth),samplingInfo:temperature.flow.samplingInfo,onSpacing:temperature.setFlowSpacingMm,onContinuity:temperature.setFlowContinuity,onLineWidth:flowLineWidth=>contour.update({flowLineWidth})} : undefined} positionPending={positionPending} view={contour} speedRange={temperature.mode === "flow" ? scene.speedRange : undefined} range={scene.range} unit={unit} fixed={!!temperature.lockedRange} onRange={temperature.setLockedRange} onCamera={scene.direction}
					onSave={()=>void contour.save(scene.camera())} onReset={()=>scene.restoreCamera(contour.reset())} onRevert={()=>scene.restoreCamera(contour.revert())} onExport={exportImage}
					canExport={scene.hasData&&!temperature.sampling&&!temperature.error&&(temperature.mode === "flow" ? completeFlow : !temperature.notice)} />}
			</div>
			{!payload && !showingHistory && <div className={"viewer-empty viewer-" + background}><Icon name="cube" size={42} /><h2>Your model, in focus</h2><p>Preview an imported STEP model, or open a saved run from Project &amp; results.</p></div>}
			<div className="viewer-display" role="group" aria-label="Viewer controls" inert={contour.busy}>
				{payload?.reviewGridCheckpoint && <span className="model-window-mode" role="status">{surfaceDisplay.displayed === "continuous" ? "Continuous boundary contours" : "Sampled boundary temperatures"}</span>}
				{(canFollow || review) && <div className="viewport-source" role="group" aria-label="Viewport source">
					<button type="button" className="icon-button" aria-label="Selected model" title="Selected model" aria-pressed={!following} disabled={!canSelect} onClick={onSelectView}><Icon name="cube" size={16} /></button>
					<button type="button" className="icon-button" aria-label="Current step" title="Current step" aria-pressed={following} onClick={() => {
						setReviewOpened(true);
						if (review && !cadComparison.mode && !navigations.some(item => item.identity === review.identity) && !following) {
							const next = review.steps.find(row => row.status !== "confirmed" && row.status !== "unavailable");
							const step = reviewController?.view.execution?.mesh ? "mesh" : next?.step;
							if (step && !reviewController?.view.execution?.run) {
								const target = { identity: review.identity, step, request: ++nextNavigation.current };
								setNavigations(previous => [target, ...previous].slice(0, 2));
							}
						}
						onFollowStep?.();
					}}><Icon name="workflow" size={16} /></button>
				</div>}
				{stepVisible && !showingHistory && reviewController?.view.modelReview && <button type="button" className="icon-button" aria-label="Model operation review" title="Model operation review" aria-expanded={reviewOpened} onClick={() => setReviewOpened(!reviewOpened)}><Icon name="panel" size={16} /></button>}
				{!showingHistory && modelWindow && !reviewController?.view.modelReview && <button type="button" className="icon-button" aria-label="Inspection &amp; mesh" title="Inspection &amp; mesh" aria-expanded={model.opened} aria-controls="model-window-evidence"
					onClick={() => model.setOpened(!model.opened)}><Icon name="search" size={16} /></button>}
				{nativeMesh && <span className="model-window-mode" role="status">Actual mesh</span>}
				{candidatePreview.shown && <span className="model-window-mode" role="status">Sampled candidate mesh</span>}
				{payload && !payload.bundle.preview && (
					<label>
						<span className="sr-only">Displayed field</span>
						<Select aria-label="Displayed field" value={field} onValueChange={value => setField(value)}>
							<SelectOption value="T">Temperature (°C)</SelectOption>
							{payload.bundle.fields?.map((f) => (
								<SelectOption key={f.id} value={f.id}>
									{f.label} ({f.unit})
								</SelectOption>
							))}
						</Select>
					</label>
				)}
				{payload?.bundle.patches.some((p) => p.displacementMm) && (
					<label title="Displacements are microns on millimetre parts; the shape is exaggerated so they can be seen">
						<input type="checkbox" checked={deformed} onChange={(e) => contour.update({deformed:e.target.checked})} /> Deformed shape{deformed && scene.scale > 0 ? ` (×${Math.round(scene.scale)})` : ""}
					</label>
				)}
				{!showingHistory && !payload?.bundle.preview && (
					<label>
						<span className="sr-only">Colour map</span>
						<Select aria-label="Colour map" value={colormap} title={COLORMAPS[colormap].note} onValueChange={value => setColormap(value as ColormapId)}>
						{(Object.keys(COLORMAPS) as ColormapId[]).map((id) => (
							<SelectOption key={id} value={id}>{COLORMAPS[id].label}</SelectOption>
						))}
					</Select>
				</label>
				)}
				{!showingHistory && payload && regions.length > 0 && !hasParts && <ObjectMenu regions={regions} hidden={hidden} kinds={payload.regionKinds} onToggle={(region) => setHidden((current) => {
					const next = new Set(current);
					if (next.has(region)) next.delete(region); else next.add(region);
					return next;
				})} />}
				<div className="viewer-control-group" role="group" aria-label="Background">
					{(["light", "dark"] as const).map((b) => (
						<button key={b} aria-label={b === "light" ? "Light viewport background" : "Dark viewport background"} title={b === "light" ? "Light background" : "Dark background"} aria-pressed={background === b} className={background === b ? "on" : ""} onClick={() => setBackground(b)}>
							<Icon name={b === "light" ? "sun" : "moon"} size={16} />
						</button>
					))}
				</div>
				<button className="icon-button" aria-label="Fit model to view" title="Fit model to view" disabled={!payload && !plane} onClick={scene.fit}><Icon name="fit" size={16} /></button>
				<CameraControls disabled={!payload && !plane} parallel={scene.parallel} pan={scene.pan} onZoom={scene.zoom} onProjection={scene.projection} onPan={scene.setPan} onRestore={scene.restoreView} />
				{editableResult && <button className="icon-button" aria-label="Edit contours" title="Edit contours" aria-pressed={editing} aria-expanded={editing} onClick={()=>setEditing(v=>!v)}>
					<Icon name="edit" size={16} />
				</button>}
				{pickable && <button className="icon-button" aria-label={picking ? "Done picking" : "Pick faces"} aria-pressed={picking} title={picking ? "Done picking" : "Pick faces for boundary conditions"} onClick={()=>setPicking(v=>!v)}><Icon name="crosshair" size={16} /></button>}
			</div>
			{meshOptions && selectMesh && <WorkflowMeshControls preview={meshOptions} pending={contour.busy || !!previewing || model.currentMesh?.pending} onSelect={selectMesh} />}
			{showModelOpacity && <label className="model-opacity-control" inert={contour.busy}>
				<span>Model opacity</span>
				<input aria-label="Model opacity" aria-valuetext={`${modelOpacityPercent}% opaque`} type="range" min="10" max="100" step="5"
					value={modelOpacityPercent} onChange={event => setModelOpacityPercent(event.currentTarget.valueAsNumber)} />
				<output>{modelOpacityPercent}%</output>
			</label>}
			{historicalMesh && onCloseHistoricalMesh ? <HistoricalMeshPanel key={historicalMesh.requestId} preview={historicalMesh} hidden={history.hidden}
				background={background} regionKinds={history.payload?.regionKinds} onToggle={history.toggle} onClose={onCloseHistoricalMesh}
				selected={history.selected} isolated={history.isolated} displayedPatchFaces={history.displayedPatchFaces}
				patchOnly={history.patchOnly} patchPending={history.patchPending} patchError={history.patchError} onSelect={history.select} onToggleIsolation={history.toggleIsolation}
				onLocatePatch={scene.locateHistoricalPatch} section={section} hasSectionContext={!!history.topology && !history.patchOnly}
				onLocateSectionMeasure={scene.locateSectionMeasure} />
				: reviewController?.view.modelReview && reviewOpened ? <div hidden={!stepVisible}><ModelOperationReview key={reviewController.view.modelReview.identity} controller={reviewController} domains={domains} cadComparison={cadComparison} onCadSource={showCadSource} onCadInspectBinding={inspectCadBinding} onCadLocate={locateCadIssue} onInterfaceSource={returnToSource} interfaceSurface={{...interfaceSurface,show:async run=>{cadComparison.hide();await interfaceSurface.show(run);}}} candidatePreview={candidatePreview} navigation={currentReviewNavigation}
				onLocateTarget={(step, id) => { setSourceBinding(undefined); setRepairFocus(undefined); if (step === "inspection") model.showCad(modelWindow?.cad.find(row => row.id === id)); else { const problem = model.meshProblems.find(row => row.id === id); if (problem) model.locateMesh(problem); else if (modelWindow?.mesh.status === "local") void model.load(); } }} onPreview={onShowWorkflowModel}
				onLocateMesh={(id, bounds) => { setSourceBinding(undefined); cadComparison.hide(); candidate.hide(); domains.hide(); setRepairFocus({ identity: reviewController.view.modelReview!.identity, navigation: modelNavigation, focus: { id, bounds, marker: true, request: Date.now() } }); }}
				onShowMesh={() => { setSourceBinding(undefined); cadComparison.hide(); setRepairFocus(undefined); void model.load(); }} inspection={modelWindow && <ModelWindowPanel embedded summary={modelWindow} view={model} onRestore={restoreModel} onNavigate={() => { setSourceBinding(undefined); cadComparison.hide(); domains.hide(); setRepairFocus(undefined); }} />} /></div>
				: modelWindow && model.opened && <ModelWindowPanel summary={modelWindow} view={model} onRestore={restoreModel} />}
			{hasParts && <div className="parts-window-area"><ModelParts key={`parts:${payload?.request.runId}`} parts={geometry.parts!} hidden={geometry.hidden} selected={geometry.selected} onSelect={geometry.select} onToggle={geometry.toggle} onShowAll={geometry.showAll} onHideAll={geometry.hideAll} onIsolate={geometry.isolate} /></div>}
			{pickable && (picking || picked.length > 0) && <FacePicker file={payload!.request.runId} picked={picked} parts={geometry.parts!} onClear={() => setPicked([])} onRemove={(f) => setPicked((c) => c.filter((x) => faceKey(x) !== faceKey(f)))} onSend={(text) => window.thermal.prompt(text)} />}
			{hasParts && !geometry.visibleParts.length && !previewing && !previewError && <div className="preview-empty-state" role="status">No visible parts. Use Show all in Parts to restore them.</div>}
			{!showingHistory && previewing && <div className="preview-status" role="status"><span>{previewProgress ?? "Preparing model preview"}: {previewing}…</span><button onClick={onCancelPreview}>Cancel preview</button></div>}
			{!showingHistory && previewError && <div className="preview-status msg-error" role="alert"><span>{previewError}</span><button onClick={onRetryPreview}>Retry preview</button></div>}
			{!!displayBundle?.previewWarnings?.length && payload && !previewing && !previewError && <PreviewNotes key={`notes:${payload.request.runId}:${surfaceDisplay.displayed}`} notes={displayBundle.previewWarnings} />}
			{surfaceStyleAvailable && <ThermalSurfaceControls desired={surfaceDisplay.desired} displayed={surfaceDisplay.displayed} checkpoint={!!payload?.reviewGridCheckpoint}
				phase={surfaceDisplay.phase} error={surfaceDisplay.error} onSelect={surfaceDisplay.select}
				nodalFallback={temperature.shown.some(patch => thermalSurfaceScalars(patch, true).association !== "cell")} />}
			{payload && !payload.bundle.preview && !payload.bundle.fields?.length && <TemperatureControls onPositionPending={setPositionPending} view={temperature} range={scene.range} busy={contour.busy} />}
			{!showingHistory && temperature.mode !== "surface" && (temperature.sampling || !scene.ready || temperature.error || temperature.notice) && <div className={"slice-status" + (temperature.error ? " msg-error" : "")} role={temperature.error ? "alert" : "status"}>
				{temperature.sampling || !scene.ready ? (temperature.mode === "flow" ? "Sampling velocity and solid temperature…" : "Sampling temperature…") : <>{temperature.error && <div>{temperature.error}</div>}{temperature.notice && <div>{temperature.notice}</div>}</>}
			</div>}
			{payload && !payload.bundle.preview && (
				<div className="viewer-toolbar">
					<span className="viewer-range">
						Results at iteration {payload.bundle.time}
						{temperature.mode!=="surface" && !temperature.sampling && !temperature.error && !temperature.notice ? ` · ${temperature.mode === "flow" ? "Flow + solid section" : `${temperature.sliceLabel} slice`} · ${temperature.axis.toUpperCase()} = ${Number(temperature.positionMm.toPrecision(8))} mm` : ""}
						{displayBundle?.previewNote ? ` · ${displayBundle.previewNote}` : ""}
					</span>
				</div>
			)}
		</div>
	);
}
