/**
 * Renders a SurfaceBundle to a PNG without a GPU or browser: flat-shaded
 * triangles in depth order with the viewer's colour map and a °C legend. Used
 * for report figures and to check results where no screen is available.
 */
import { createCanvas } from "@napi-rs/canvas";
import { COLORMAPS, DEFAULT_COLORMAP, niceTicks, thermalColor, type ColormapId } from "../app/shared/colormap.ts";
import type { SurfaceBundle, SurfacePatch } from "./surfaces.ts";

export interface SnapshotOptions {
	width?: number;
	height?: number;
	title?: string;
	/** Degrees. Ignored for 2D cases, which are drawn face-on. */
	azimuth?: number;
	elevation?: number;
	visible?: (p: SurfacePatch) => boolean;
	colormap?: ColormapId;
	/** Colour by one of the bundle's extra fields instead of temperature. */
	field?: string;
	/** Exaggerate displacements by this factor ("auto": largest = 5 % of the model). */
	deform?: number | "auto";
	background?: "light" | "dark";
}

type V3 = [number, number, number];

export function renderSnapshot(bundle: SurfaceBundle, opts: SnapshotOptions = {}): Buffer {
	const W = opts.width ?? 1200;
	const H = opts.height ?? 800;
	const patches = bundle.patches.filter(opts.visible ?? (() => true));
	const canvas = createCanvas(W, H);
	const ctx = canvas.getContext("2d");
	const stops = COLORMAPS[opts.colormap ?? DEFAULT_COLORMAP].stops;
	const dark = opts.background === "dark";
	const ink = dark ? "#f2f4f7" : "#222";
	ctx.fillStyle = dark ? "#15171a" : "#ffffff";
	ctx.fillRect(0, 0, W, H);

	// Camera: z up. 2D cases look straight at their section plane (y is the depth axis).
	const az = ((bundle.twoD ? 0 : (opts.azimuth ?? -50)) * Math.PI) / 180;
	const el = ((bundle.twoD ? 0 : (opts.elevation ?? 28)) * Math.PI) / 180;
	const right: V3 = [Math.cos(az), Math.sin(az), 0];
	const toViewer: V3 = [Math.sin(az) * Math.cos(el), -Math.cos(az) * Math.cos(el), Math.sin(el)];
	const up: V3 = cross(toViewer, right);
	const project = (p: V3): V3 => [dot(p, right), dot(p, up), dot(p, toViewer)];

	let lo = Infinity;
	let hi = -Infinity;
	const tris: Array<{ pts: V3[]; depth: number; T: number; shade: number }> = [];
	const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
	const info = bundle.fields?.find((f) => f.id === opts.field);
	const valuesOf = (p: SurfacePatch) => (info && p.fields?.[info.id]) || p.temperatureC;
	let deformScale = typeof opts.deform === "number" ? opts.deform : 0;
	if (opts.deform === "auto") {
		let maxD = 0;
		let size = 0;
		for (const p of patches) {
			const d = p.displacementMm;
			if (d) for (let i = 0; i < d.length; i += 3) maxD = Math.max(maxD, Math.hypot(d[i], d[i + 1], d[i + 2]));
			for (const v of p.positionsMm) size = Math.max(size, Math.abs(v));
		}
		deformScale = maxD > 0 ? (0.05 * 2 * size) / maxD : 0;
	}
	for (const p of patches) {
		const values = valuesOf(p);
		for (const t of values) (lo = Math.min(lo, t)), (hi = Math.max(hi, t));
		const at = (i: number, c: number) => p.positionsMm[3 * i + c] + (deformScale && p.displacementMm ? deformScale * p.displacementMm[3 * i + c] : 0);
		for (let k = 0; k < p.triangles.length; k += 3) {
			const idx = [p.triangles[k], p.triangles[k + 1], p.triangles[k + 2]];
			const world = idx.map((i) => [at(i, 0), at(i, 1), at(i, 2)] as V3);
			const pts = world.map(project);
			for (const q of pts) {
				box.x0 = Math.min(box.x0, q[0]);
				box.x1 = Math.max(box.x1, q[0]);
				box.y0 = Math.min(box.y0, q[1]);
				box.y1 = Math.max(box.y1, q[1]);
			}
			const n = normalize(cross(sub(world[1], world[0]), sub(world[2], world[0])));
			const light = Math.abs(dot(n, normalize([0.3, -0.6, 0.75])));
			tris.push({ pts, depth: (pts[0][2] + pts[1][2] + pts[2][2]) / 3, T: idx.reduce((s, i) => s + values[i], 0) / 3, shade: bundle.twoD ? 1 : 0.6 + 0.4 * light });
		}
	}
	if (tris.length === 0) throw new Error("Nothing to draw.");

	// Fit the drawing into the area left of the legend.
	const plot = { x: 40, y: opts.title ? 70 : 30, w: W - 240, h: H - (opts.title ? 110 : 70) };
	const scale = Math.min(plot.w / (box.x1 - box.x0 || 1), plot.h / (box.y1 - box.y0 || 1));
	const ox = plot.x + (plot.w - scale * (box.x1 - box.x0)) / 2;
	const oy = plot.y + (plot.h + scale * (box.y1 - box.y0)) / 2;
	const screen = (q: V3) => [ox + (q[0] - box.x0) * scale, oy - (q[1] - box.y0) * scale];

	tris.sort((a, b) => a.depth - b.depth);
	for (const t of tris) {
		const [r, g, b] = thermalColor(t.T, lo, hi, stops).map((c) => Math.round(255 * c * t.shade));
		ctx.fillStyle = `rgb(${r},${g},${b})`;
		ctx.strokeStyle = ctx.fillStyle;
		ctx.lineWidth = 0.6;
		ctx.beginPath();
		t.pts.forEach((q, i) => (i === 0 ? ctx.moveTo(...(screen(q) as [number, number])) : ctx.lineTo(...(screen(q) as [number, number]))));
		ctx.closePath();
		ctx.fill();
		ctx.stroke();
	}

	// Legend.
	const lx = W - 150;
	const ly = plot.y + 20;
	const lh = plot.h - 40;
	for (let i = 0; i < lh; i++) {
		const [r, g, b] = thermalColor(hi - ((hi - lo) * i) / lh, lo, hi, stops).map((c) => Math.round(255 * c));
		ctx.fillStyle = `rgb(${r},${g},${b})`;
		ctx.fillRect(lx, ly + i, 28, 1);
	}
	ctx.strokeStyle = ink;
	ctx.lineWidth = 1;
	ctx.strokeRect(lx, ly, 28, lh);
	ctx.fillStyle = ink;
	ctx.font = "16px sans-serif";
	for (const v of niceTicks(lo, hi)) {
		const y = ly + ((hi - v) / (hi - lo || 1)) * lh;
		ctx.fillRect(lx + 28, y, 6, 1);
		ctx.fillText(`${v}`, lx + 40, y + 5);
	}
	ctx.fillText(info ? info.unit : "°C", lx, ly - 10);
	if (opts.title) {
		ctx.font = "bold 22px sans-serif";
		ctx.fillText(opts.title, 40, 40);
	}
	ctx.font = "14px sans-serif";
	ctx.fillStyle = dark ? "#aab1ba" : "#555";
	const unit = info ? info.unit : "°C";
	ctx.fillText(`${info ? `${info.label}: ` : ""}min ${lo.toPrecision(4)} ${unit}   max ${hi.toPrecision(4)} ${unit}${deformScale ? `   deformation ×${Math.round(deformScale)}` : ""}`, 40, H - 20);
	return canvas.toBuffer("image/png");
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a: V3): V3 => {
	const l = Math.hypot(...a) || 1;
	return [a[0] / l, a[1] / l, a[2] / l];
};
