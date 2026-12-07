import { COLORMAPS, DEFAULT_COLORMAP, type ColormapId } from "./colormap.ts";
import { DEFAULT_FLOW_LINE_WIDTH, validFlowLineWidth } from "./flow-style.ts";
import type { SurfaceBundle } from "../../engine/surfaces.ts";

export interface ContourCamera {
	position: [number, number, number]; focalPoint: [number, number, number]; viewUp: [number, number, number];
	parallelProjection: boolean; parallelScale: number; viewAngle: number;
}

/** Display settings only. Values in a result bundle are never edited. */
export interface FlowContourScale { colormap: ColormapId; reverse: boolean; bands: number; range: [number, number] | null }
export const DEFAULT_FLOW_SCALE: FlowContourScale = {colormap:"viridis", reverse:false, bands:0, range:null};

export interface ContourSettings {
	version: 1;
	field: string; colormap: ColormapId; background: "light" | "dark";
	reverse: boolean; bands: number; range: [number, number] | null;
	legend: boolean; hotspot: boolean; edges: boolean; deformed: boolean;
	display: "surface" | "slice" | "flow"; axis: "x" | "y" | "z"; fraction: number; opacity: number;
	hiddenRegions: string[]; camera?: ContourCamera;
	/** Absolute millimetre coordinate; old views retain their percentage position. */
	positionMm?: number; flowScale?: FlowContourScale;
	/** Omitted spacing uses the sampled plane automatic spacing. Line width is in CSS pixels. */
	flowSpacingMm?: number; flowContinuity?: "standard" | "long"; flowLineWidth?: number;
}
export interface ContourView { key: string; settings?: ContourSettings; warning?: string }
export interface ContourSave { key: string; settings: ContourSettings }
export interface ContourImage { key: string; dataUrl: string }

export function defaultContours(bundle: SurfaceBundle, field = "T"): ContourSettings {
	return { version: 1, field, colormap: DEFAULT_COLORMAP, background: "light", reverse: false, bands: 0, range: null,
		legend: true, hotspot: true, edges: false, deformed: true, display: "surface", axis: "z", fraction: 50, opacity: .15,
		flowLineWidth: DEFAULT_FLOW_LINE_WIDTH, hiddenRegions: [...new Set(bundle.patches.filter(p => p.regionKind === "fluid" && !bundle.twoD).map(p => p.region))] };
}

export function validContourRange(value: unknown): value is [number, number] {
	return Array.isArray(value) && value.length === 2 && value.every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e15)
		&& value[1] > value[0] && Number.isFinite(value[1] - value[0]);
}

/** Shared validation at the IPC/file boundary; returns a fresh, bounded object. */
export function parseContours(input: unknown, fields: string[], regions: string[], slices: boolean, flow = false): ContourSettings {
	const fail = (): never => { throw new Error("Invalid contour settings. Check the field, scale and visible objects."); };
	if (!input || typeof input !== "object") return fail();
	const s = input as ContourSettings;
	if (s.version !== 1 || !fields.includes(s.field) || !Object.hasOwn(COLORMAPS, s.colormap) || !["light", "dark"].includes(s.background)) return fail();
	if (![s.reverse, s.legend, s.hotspot, s.edges, s.deformed].every(v => typeof v === "boolean")) return fail();
	if (!Number.isInteger(s.bands) || (s.bands !== 0 && (s.bands < 2 || s.bands > 32)) || (s.range !== null && !validContourRange(s.range))) return fail();
	if (!["surface", "slice", "flow"].includes(s.display) || (s.display !== "surface" && !slices) || (s.display === "flow" && !flow) || !["x", "y", "z"].includes(s.axis)) return fail();
	if (!Number.isFinite(s.fraction) || s.fraction < 1 || s.fraction > 99 || !Number.isFinite(s.opacity) || s.opacity < 0 || s.opacity > .6) return fail();
	if (!Array.isArray(s.hiddenRegions) || s.hiddenRegions.length > regions.length || new Set(s.hiddenRegions).size !== s.hiddenRegions.length || s.hiddenRegions.some(r => !regions.includes(r))) return fail();
	if (s.positionMm !== undefined && (typeof s.positionMm !== "number" || !Number.isFinite(s.positionMm) || Math.abs(s.positionMm) > 1e9)) return fail();
	if (s.flowSpacingMm !== undefined && (typeof s.flowSpacingMm !== "number" || !Number.isFinite(s.flowSpacingMm) || s.flowSpacingMm <= 0 || s.flowSpacingMm > 1e9)) return fail();
	if (s.flowContinuity !== undefined && !["standard", "long"].includes(s.flowContinuity)) return fail();
	if (s.flowLineWidth !== undefined && !validFlowLineWidth(s.flowLineWidth)) return fail();
	let flowScale: FlowContourScale | undefined;
	if (s.flowScale !== undefined) {
		const f = s.flowScale;
		if (!f || !Object.hasOwn(COLORMAPS, f.colormap) || typeof f.reverse !== "boolean" || !Number.isInteger(f.bands) || (f.bands !== 0 && (f.bands < 2 || f.bands > 32)) || (f.range !== null && (!validContourRange(f.range) || f.range[0] < 0))) return fail();
		flowScale = {colormap:f.colormap, reverse:f.reverse, bands:f.bands, range:f.range ? [...f.range] : null};
	}
	let camera: ContourCamera | undefined;
	if (s.camera !== undefined) {
		const c = s.camera;
		const vector = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e15);
		if (!c || !vector(c.position) || !vector(c.focalPoint) || !vector(c.viewUp) || Math.hypot(...c.viewUp) < 1e-9 || typeof c.parallelProjection !== "boolean"
			|| !Number.isFinite(c.parallelScale) || c.parallelScale <= 0 || c.parallelScale > 1e15 || !Number.isFinite(c.viewAngle) || c.viewAngle <= 0 || c.viewAngle >= 180) return fail();
		const d = c.position.map((v, i) => v - c.focalPoint[i]);
		const cross = [d[1]*c.viewUp[2]-d[2]*c.viewUp[1], d[2]*c.viewUp[0]-d[0]*c.viewUp[2], d[0]*c.viewUp[1]-d[1]*c.viewUp[0]];
		if (Math.hypot(...d) < 1e-9 || Math.hypot(...cross) / Math.hypot(...d) / Math.hypot(...c.viewUp) < 1e-9) return fail();
		camera = { position: [...c.position], focalPoint: [...c.focalPoint], viewUp: [...c.viewUp], parallelProjection: c.parallelProjection, parallelScale: c.parallelScale, viewAngle: c.viewAngle };
	}
	return { version: 1, field: s.field, colormap: s.colormap, background: s.background, reverse: s.reverse, bands: s.bands, range: s.range ? [...s.range] : null,
		legend: s.legend, hotspot: s.hotspot, edges: s.edges, deformed: s.deformed, display: s.display, axis: s.axis, fraction: s.fraction, opacity: s.opacity,
		hiddenRegions: [...s.hiddenRegions], ...(camera ? { camera } : {}), ...(s.positionMm !== undefined ? {positionMm:s.positionMm} : {}), ...(flowScale ? {flowScale} : {}),
		...(s.flowSpacingMm !== undefined ? {flowSpacingMm:s.flowSpacingMm} : {}), ...(s.flowContinuity !== undefined ? {flowContinuity:s.flowContinuity} : {}), ...(s.flowLineWidth !== undefined ? {flowLineWidth:s.flowLineWidth} : {}) };
}
