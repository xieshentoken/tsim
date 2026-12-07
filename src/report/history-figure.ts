/**
 * The temperature history of a transient run as a figure: each solid part's hottest temperature
 * over time (from the min/max monitors), drawn with Skia like the other report figures. Loaded
 * lazily (collect.ts), so modules that only build data do not pull in the canvas.
 */
import { createCanvas } from "@napi-rs/canvas";

export interface HistoryCurve {
	label: string;
	points: Array<[number, number]>;
}

const COLORS = ["#d1495b", "#2e86ab", "#edae49", "#3b8b5a", "#7d5ba6", "#8c564b"];

/** Rounded tick spacing for a span. */
function step(span: number, ticks = 5): number {
	const raw = span / ticks;
	const p = 10 ** Math.floor(Math.log10(raw));
	return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
}

export function renderHistory(curves: HistoryCurve[], title: string, xLabel: string, yLabel: string, width = 1200, height = 700): Buffer {
	const canvas = createCanvas(width, height);
	const g = canvas.getContext("2d");
	g.fillStyle = "#ffffff";
	g.fillRect(0, 0, width, height);
	const pts = curves.flatMap((c) => c.points);
	const [x0, x1] = [0, Math.max(...pts.map((p) => p[0]))];
	let [y0, y1] = [Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[1]))];
	if (y1 - y0 < 1e-9) (y0 -= 0.5), (y1 += 0.5);
	const pad = { l: 110, r: 230, t: 70, b: 80 };
	const X = (x: number) => pad.l + ((x - x0) / (x1 - x0 || 1)) * (width - pad.l - pad.r);
	const Y = (y: number) => height - pad.b - ((y - y0) / (y1 - y0)) * (height - pad.t - pad.b);
	g.fillStyle = "#1d2228";
	g.font = "bold 28px sans-serif";
	g.fillText(title, pad.l, 44);
	g.font = "20px sans-serif";
	g.strokeStyle = "#d6dbe2";
	g.lineWidth = 1;
	const sx = step(x1 - x0);
	for (let x = 0; x <= x1 + 1e-12; x += sx) {
		g.beginPath(); g.moveTo(X(x), Y(y0)); g.lineTo(X(x), Y(y1)); g.stroke();
		g.fillText(String(Number(x.toPrecision(6))), X(x) - 14, height - pad.b + 30);
	}
	const sy = step(y1 - y0);
	for (let y = Math.ceil(y0 / sy) * sy; y <= y1 + 1e-12; y += sy) {
		g.beginPath(); g.moveTo(X(x0), Y(y)); g.lineTo(X(x1), Y(y)); g.stroke();
		g.fillText(String(Number(y.toPrecision(6))), 20, Y(y) + 7);
	}
	g.fillText(xLabel, (pad.l + width - pad.r) / 2 - 40, height - 22);
	g.save(); g.translate(30, (pad.t + height - pad.b) / 2 + 60); g.rotate(-Math.PI / 2); g.fillText(yLabel, 0, 0); g.restore();
	curves.forEach((c, i) => {
		g.strokeStyle = COLORS[i % COLORS.length];
		g.lineWidth = 3;
		g.beginPath();
		c.points.forEach(([x, y], k) => (k ? g.lineTo(X(x), Y(y)) : g.moveTo(X(x), Y(y))));
		g.stroke();
		g.fillStyle = COLORS[i % COLORS.length];
		g.fillRect(width - pad.r + 24, pad.t + 20 + 34 * i, 26, 6);
		g.fillStyle = "#1d2228";
		g.fillText(c.label, width - pad.r + 60, pad.t + 28 + 34 * i);
	});
	return canvas.toBuffer("image/png");
}
