import { useEffect, useMemo, useRef, useState } from "react";
import type { SurfacePatch } from "../../../engine/surfaces.ts";
import type { DomainDiagnosticMode, ThermalDomainPreview } from "../../../engine/cad/thermal-domain-preview.ts";
import type { ViewPayload } from "../../shared/api.ts";
import type { WorkflowReviewController } from "../workflow/SimulationWorkflowCard.tsx";
import type { SceneFocus } from "./modelWindowFocus.ts";

const palette = [[78, 121, 167], [242, 142, 43], [89, 161, 79], [176, 122, 161], [118, 183, 178], [237, 201, 72]];
/** Merge only tessellated native faces; never synthesize issue markers from illustrative geometry. */
export function domainSurface(patches: SurfacePatch[]): SurfacePatch | undefined {
	if (!patches.length) return;
	const positionsMm = new Float32Array(patches.reduce((sum, p) => sum + p.positionsMm.length, 0));
	const triangles = new Uint32Array(patches.reduce((sum, p) => sum + p.triangles.length, 0));
	let point = 0, triangle = 0;
	for (const patch of patches) {
		positionsMm.set(patch.positionsMm, point * 3);
		for (const index of patch.triangles) triangles[triangle++] = index + point;
		point += patch.positionsMm.length / 3;
	}
	return { ...patches[0], positionsMm, triangles, temperatureC: new Float32Array(point), previewColors: undefined };
}
export function domainFocus(id: string, patches: SurfacePatch[], request: number): SceneFocus | undefined {
	const surface = domainSurface(patches);
	if (!surface) return;
	const bounds: SceneFocus["bounds"] = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
	for (const index of surface.triangles) for (let axis = 0; axis < 3; axis++) {
		const value = surface.positionsMm[index * 3 + axis];
		bounds[axis * 2] = Math.min(bounds[axis * 2], value);
		bounds[axis * 2 + 1] = Math.max(bounds[axis * 2 + 1], value);
	}
	return bounds.every(Number.isFinite) ? { id, surface, bounds, request } : undefined;
}
export function useDomainReview(controller: WorkflowReviewController | undefined, active: boolean) {
	const review = controller?.view.modelReview;
	const key = controller && review ? JSON.stringify([controller.project, controller.taskId, review.previewIdentity]) : undefined;
	const owner = useRef(key);
	const intent = useRef(0);
	const activeKey = active ? key : undefined;
	if (owner.current !== activeKey) {
		owner.current = activeKey;
		intent.current++;
	}
	const [state, setState] = useState<{ key: string; data?: ThermalDomainPreview; pending?: boolean; error?: string }>();
	const [selection, setSelection] = useState<{ key: string; id: string; patches: SurfacePatch[]; request: number }>();
	const [visible, setVisible] = useState<string>();
	const [clipAxis, setClipAxis] = useState<"none" | "x" | "y" | "z">("none");
	const [clipFraction, setClipFraction] = useState(50);
	const [opacity, setOpacity] = useState(0.72);
	const current = state?.key === key ? state : undefined;
	const data = current?.data;
	const shown = active && !!key && visible === key && !!data;
	const payload = useMemo<ViewPayload | undefined>(() => {
		if (!data || !controller) return;
		const patches = data.surfaces.patches.map(patch => {
			const region = Math.max(0, data.regions.findIndex(region => region.id === patch.region));
			const colors = new Uint8Array(patch.positionsMm.length);
			for (let i = 0; i < colors.length; i += 3) colors.set(palette[region % palette.length], i);
			return { ...patch, previewColors: colors };
		});
		return { request: { runId: data.identity.geometryFile, field: "T", display: "surface", markHotspot: false },
			bundle: { ...data.surfaces, patches, preview: "geometry" }, regionKinds: Object.fromEntries(data.regions.map(row => [row.id, row.kind])) };
	}, [data, controller?.project, controller?.taskId]);
	const clip = useMemo(() => {
		if (!shown || !data || clipAxis === "none") return;
		const axis = { x: 0, y: 1, z: 2 }[clipAxis];
		let min = Infinity, max = -Infinity;
		for (const patch of data.surfaces.patches) for (let i = axis; i < patch.positionsMm.length; i += 3) { min = Math.min(min, patch.positionsMm[i]); max = Math.max(max, patch.positionsMm[i]); }
		if (!Number.isFinite(min) || !Number.isFinite(max)) return;
		const origin: [number, number, number] = [0, 0, 0], normal: [number, number, number] = [0, 0, 0];
		origin[axis] = min + (max - min) * clipFraction / 100; normal[axis] = 1;
		return { origin, normal };
	}, [shown, data, clipAxis, clipFraction]);
	const focus = useMemo(() => {
		if (!shown || selection?.key !== key) return;
		const focused = domainFocus(selection.id, selection.patches, selection.request);
		const face = data?.faces.find(row => row.id === selection.id);
		if (focused && face && Math.hypot(...face.normal) > 0 && [...face.centerMm, ...face.normal, face.areaMm2].every(Number.isFinite))
			focused.normal = { originMm: face.normalOriginMm ?? face.centerMm, direction: face.normal, lengthMm: Math.max(Math.sqrt(face.areaMm2) * .6, .1) };
		return focused;
	}, [shown, selection, key, data]);
	const load = async (diagnostics?: DomainDiagnosticMode) => {
		if (!active || !key || !controller || !review?.previewAvailable) return;
		if (data) { setVisible(key); return; }
		const request = ++intent.current;
		setState({ key, pending: true });
		try {
			const next = await window.thermal.previewWorkflowDomains({ project: controller.project, taskId: controller.taskId }, review.previewIdentity, diagnostics);
			if (owner.current !== key || request !== intent.current) return;
			if (next.identity.geometryFile !== review.geometryFile || next.identity.geometrySha256 !== review.sourceSha256)
				throw new Error("Domain preview no longer matches the reviewed STEP. Refresh the current workflow.");
			setState({ key, data: next }); setVisible(key); setSelection(undefined);
			if (review.domainFailure) await controller.onRefresh?.();
		} catch (error) {
			if (owner.current === key && request === intent.current) {
				setState({ key, error: error instanceof Error ? error.message : String(error) });
				await controller.onRefresh?.();
			}
		}
	};
	const select = (id: string, patches: SurfacePatch[]) => {
		if (!key || !data) return;
		setVisible(key); setSelection({ key, id, patches, request: ++intent.current });
	};
	const selectRegion = (id: string) => select(id, data?.surfaces.patches.filter(patch => patch.region === id) ?? []);
	const selectFace = (id: string) => {
		const face = data?.faces.find(face => face.id === id || face.portId === id || face.patchId === id);
		if (face) select(face.id, data?.surfaces.patches.filter(patch => patch.region === face.regionId && patch.patch === face.patchId) ?? []);
	};
	const selectInterface = (id: string) => {
		const link = data?.interfaces.find(link => link.id === id || link.regions.join(":") === id || [...link.regions].reverse().join(":") === id);
		const faces = data?.faces.filter(face => link?.faceIds.includes(face.id)) ?? [];
		select(link?.id ?? id, data?.surfaces.patches.filter(patch => faces.some(face => face.regionId === patch.region && face.patchId === patch.patch)) ?? []);
	};
	const hide = () => {
		++intent.current;
		setState(previous => previous?.pending && previous.key === key ? undefined : previous);
		setVisible(undefined);
		setSelection(undefined);
	};
	useEffect(() => {
		if (!active && current?.pending) hide();
	}, [active, key, current?.pending]);
	useEffect(() => {
		setState(previous => previous?.pending && previous.key !== key ? undefined : previous);
	}, [key]);
	const cancel = async () => {
		if (!key || !controller || !current?.pending) return;
		hide();
		const request = intent.current;
		try {
			await window.thermal.cancelWorkflowDomainPreview({ project: controller.project, taskId: controller.taskId });
		} catch (error) {
			if (owner.current === key && intent.current === request) {
				setState({ key, error: error instanceof Error ? error.message : String(error) });
			}
		}
	};
	return { data, pending: current?.pending, error: current?.error, shown, payload: shown ? payload : undefined, focus, opacity, setOpacity, clip, clipAxis, setClipAxis, clipFraction, setClipFraction,
		load, hide, cancel, reset: () => setSelection(undefined),
		selectRegion, selectFace, selectInterface, selection: shown && selection?.key === key ? selection.id : undefined };
}
