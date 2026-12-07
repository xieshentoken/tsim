import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor.js";
import vtkCellArray from "@kitware/vtk.js/Common/Core/CellArray.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import vtkPlane from "@kitware/vtk.js/Common/DataModel/Plane.js";
import type vtkGenericRenderWindow from "@kitware/vtk.js/Rendering/Misc/GenericRenderWindow.js";
import { useEffect, useRef, type RefObject } from "react";
import type { HistoricalMeshPatch, HistoricalMeshRegion, HistoricalMeshSelection, ViewBounds } from "../../shared/model-window.ts";
import type { MeshPointMm, SectionAxis } from "../../shared/historical-section.ts";
import { restoreDefaultCamera } from "./contourCamera.ts";
import { historicalMeshColors } from "./historicalMeshColors.ts";
import { historicalPatchGeometry, showHistoricalPatch } from "./historicalMeshGeometry.ts";
import { focusCameraBounds, lineActor } from "./modelWindowActors.ts";
import type { Background } from "./useScene.ts";
import { axisIndex } from "./useHistoricalSection.ts";

type Window = ReturnType<typeof vtkGenericRenderWindow.newInstance>;
type Actor = ReturnType<typeof vtkActor.newInstance>;
type VtkObject = { delete(): void };
type Own = <T extends VtkObject>(object: T) => T;
export type HistoricalMeshSceneOptions = {
	requestId?: number;
	topology?: HistoricalMeshRegion[];
	hidden: ReadonlySet<string>;
	selected?: HistoricalMeshSelection;
	isolated: boolean;
	showEdges?: boolean;
	section?: { axis: SectionAxis; coordinateMm: number; onlySection: boolean };
};
type Entry = { region: HistoricalMeshRegion; patch: HistoricalMeshPatch; actor?: Actor; edges?: Actor };

function surface(own: Own, region: HistoricalMeshRegion, patch: HistoricalMeshPatch) {
	const poly = own(vtkPolyData.newInstance());
	poly.getPoints().setData(region.positionsMm, 3);
	const cells = own(vtkCellArray.newInstance());
	const indices = new Uint32Array((patch.triangleEnd - patch.triangleStart) / 3 * 4);
	const triangles = region.triangles;
	for (let i = patch.triangleStart, write = 0; i < patch.triangleEnd; i += 3) {
		indices[write++] = 3;
		indices[write++] = triangles[i];
		indices[write++] = triangles[i + 1];
		indices[write++] = triangles[i + 2];
	}
	cells.setData(indices);
	poly.setPolys(cells);
	const mapper = own(vtkMapper.newInstance({ scalarVisibility: false }));
	mapper.setInputData(poly);
	const actor = own(vtkActor.newInstance());
	actor.setMapper(mapper);
	actor.setPickable(false);
	actor.getProperty().setAmbient(0.38);
	actor.getProperty().setDiffuse(0.62);
	actor.getProperty().setEdgeVisibility(false);
	return actor;
}

export function useHistoricalMeshScene(gw: RefObject<Window | undefined>, options: HistoricalMeshSceneOptions | undefined, background: Background, opacity = 1) {
	const { topology, hidden, selected, isolated, section, showEdges } = options ?? {};
	const { axis: sectionAxis, coordinateMm: sectionCoordinate, onlySection } = section ?? {};
	const opacityRef = useRef(opacity);
	const wire = useRef<{ actor: Actor; bounds: ViewBounds; outward: [number, number, number] }>(undefined);
	const cache = useRef<{ entries: Entry[]; own: Own; firstDraw: boolean; clip: ReturnType<typeof vtkPlane.newInstance> }>(undefined);
	const isolatedBounds = useRef<ViewBounds>(undefined);
	const priorLocated = useRef<HistoricalMeshSelection>(undefined);
	const locate = () => {
		const w = gw.current;
		if (!w || !wire.current) return;
		const renderer = w.getRenderer();
		const { bounds, outward } = wire.current;
		const camera = renderer.getActiveCamera();
		camera.setFocalPoint(0, 0, 0);
		camera.setPosition(...outward);
		camera.setViewUp(...(Math.abs(outward[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1]) as [number, number, number]);
		camera.setParallelProjection(true);
		// Fit the actual patch, then clip from the entire opaque context.
		renderer.resetCamera(focusCameraBounds(bounds, bounds));
		renderer.resetCameraClippingRange();
		w.getRenderWindow().render();
	};

	useEffect(() => {
		opacityRef.current = opacity;
		if (!cache.current) return;
		for (const { actor, edges } of cache.current.entries) {
			actor?.getProperty().setOpacity(sectionAxis ? 0.19 : opacity);
			edges?.getProperty().setOpacity(opacity);
		}
		gw.current?.getRenderWindow().render();
	}, [gw, opacity, sectionAxis]);

	useEffect(() => {
		const w = gw.current;
		if (!w || !topology) return;
		const renderer = w.getRenderer();
		const entries = topology.flatMap(region => region.patches.map(patch => ({ region, patch } as Entry)));
		const clip = vtkPlane.newInstance();
		const resources: VtkObject[] = [clip];
		cache.current = { entries, firstDraw: true, clip, own: object => { resources.push(object); return object; } };
		return () => {
			if (!renderer.isDeleted()) for (const { actor, edges } of entries) {
				if (actor) renderer.removeActor(actor);
				if (edges) renderer.removeActor(edges);
			}
			for (const resource of resources.reverse()) resource.delete();
			cache.current = undefined;
			priorLocated.current = undefined;
			isolatedBounds.current = undefined;
		};
	}, [gw, topology]);

	const selectedRegion = selected?.region;
	const selectedPatch = selected?.patch;
	const selectedVisible = selectedRegion !== undefined && !hidden?.has(selectedRegion);
	useEffect(() => {
		const w = gw.current;
		if (!w || !topology || !selectedVisible) return;
		const renderer = w.getRenderer();
		const region = topology.find(region => region.region === selectedRegion);
		const patch = region?.patches.find(patch => patch.name === selectedPatch);
		if (!region || !patch?.faces) return;
		const resources: VtkObject[] = [];
		const geometry = historicalPatchGeometry(region, patch);
		const actor = lineActor(object => { resources.push(object); return object; }, region.positionsMm, geometry.edges, [0, 0, 0], 1);
		actor.setUseBounds(false);
		wire.current = { actor, bounds: geometry.bounds, outward: geometry.outward };
		renderer.addActor(actor);
		return () => {
			if (!renderer.isDeleted()) renderer.removeActor(actor);
			for (const resource of resources.reverse()) resource.delete();
			wire.current = undefined;
		};
	}, [gw, topology, selectedRegion, selectedPatch, selectedVisible]);

	useEffect(() => {
		const w = gw.current;
		const saved = cache.current;
		if (!w || !saved || !topology || !hidden) return;
		const renderer = w.getRenderer();
		const selection = selectedRegion && selectedPatch ? { region: selectedRegion, patch: selectedPatch } : undefined;
		if (sectionAxis && sectionCoordinate !== undefined) {
			const index = axisIndex(sectionAxis);
			const origin: MeshPointMm = [0, 0, 0];
			const normal: MeshPointMm = [0, 0, 0];
			origin[index] = sectionCoordinate;
			// Retain the half behind the default face-on camera for each axis.
			normal[index] = sectionAxis === "y" ? 1 : -1;
			saved.clip.setNormal(...normal);
			saved.clip.setOrigin(...origin);
		}
		for (const entry of saved.entries) {
			const { region, patch } = entry;
			const visible = sectionAxis ? !onlySection && !hidden.has(region.region)
				: showHistoricalPatch(region.region, patch, hidden, selection, isolated);
			if (visible && !entry.actor) {
				entry.actor = surface(saved.own, region, patch);
				renderer.addActor(entry.actor);
			}
			if (visible && showEdges && !entry.edges) {
				entry.edges = lineActor(saved.own, region.positionsMm, historicalPatchGeometry(region, patch).edges, [0.25, 0.3, 0.38]);
				renderer.addActor(entry.edges);
			}
			if (entry.edges) {
				entry.edges.setVisibility(visible && !!showEdges);
				entry.edges.getProperty().setOpacity(opacityRef.current);
				entry.edges.getProperty().setColor(...(background === "dark" ? [0.67, 0.73, 0.81] : [0.25, 0.3, 0.38]) as [number, number, number]);
			}
			if (!entry.actor) continue;
			entry.actor.setVisibility(visible);
			const mapper = entry.actor.getMapper();
			if (sectionAxis && !mapper?.getNumberOfClippingPlanes()) mapper?.addClippingPlane(saved.clip);
			else if (!sectionAxis) mapper?.removeAllClippingPlanes();
			const property = entry.actor.getProperty();
			property.setColor(...historicalMeshColors[background][region.regionKind]);
			property.setOpacity(sectionAxis ? 0.19 : opacityRef.current);
		}
		wire.current?.actor.setVisibility(!sectionAxis);
		wire.current?.actor.getProperty().setColor(...(background === "dark" ? [0.08, 0.12, 0.17] : [0.96, 0.98, 1]) as [number, number, number]);
		if (sectionAxis) { w.getRenderWindow().render(); return; }
		isolatedBounds.current = isolated && wire.current ? focusCameraBounds(wire.current.bounds, wire.current.bounds) : undefined;
		const prior = priorLocated.current;
		const shouldLocate = wire.current && selection && (prior?.region !== selection.region || prior.patch !== selection.patch);
		if (shouldLocate) {
			priorLocated.current = selection;
			locate();
		} else {
			if (!selection) priorLocated.current = undefined;
			if (saved.firstDraw) restoreDefaultCamera(renderer, {});
			else renderer.resetCameraClippingRange(isolatedBounds.current);
			w.getRenderWindow().render();
		}
		saved.firstDraw = false;
	}, [gw, topology, hidden, selectedRegion, selectedPatch, isolated, background, sectionAxis, sectionCoordinate, onlySection, showEdges]);

	return { locate, bounds: () => isolatedBounds.current };
}
