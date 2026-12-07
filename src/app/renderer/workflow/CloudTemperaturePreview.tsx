import { useEffect, useMemo, useRef, useState } from "react";
import type { CloudJobView } from "../../shared/cloud-job.ts";
import { COLORMAPS, thermalColor } from "../../shared/colormap.ts";

type Preview = NonNullable<CloudJobView["resultPreview"]>;
const planes = { XY: ["x", "y"], XZ: ["x", "z"], YZ: ["y", "z"] } as const;
type Plane = keyof typeof planes;
const axes = ["x", "y", "z"] as const;
const isPlane = (value: string): value is keyof typeof planes => Object.hasOwn(planes, value);
const stops = COLORMAPS.coolwarm.stops;
const WIDTH = 480;
const HEIGHT = 240;
const PADDING = 12;
const degrees = (kelvin: number) => `${(kelvin - 273.15).toLocaleString(undefined, { maximumFractionDigits: 2 })} °C`;
const color = (channels: [number, number, number]) => `rgb(${channels.map(channel => Math.round(255 * channel)).join(",")})`;
const gradient = `linear-gradient(90deg, ${stops.map(([position, rgb]) => `${color(rgb)} ${position * 100}%`).join(", ")})`;

function initialProjection(preview: Preview): Plane {
	const { min, max } = preview.temperatureK;
	const coldThreshold = min + (max - min) / 4;
	const hotThreshold = max - (max - min) / 4;
	const dimensions = axes.map(axis => {
		let low = Infinity;
		let high = -Infinity;
		let coldSum = 0;
		let hotSum = 0;
		let coldCount = 0;
		let hotCount = 0;
		for (const sample of preview.samples) {
			const coordinate = sample[axis];
			low = Math.min(low, coordinate);
			high = Math.max(high, coordinate);
			if (sample.temperatureK <= coldThreshold) { coldSum += coordinate; coldCount++; }
			if (sample.temperatureK >= hotThreshold) { hotSum += coordinate; hotCount++; }
		}
		const separation = min < max && coldCount > 0 && hotCount > 0 ? Math.abs(hotSum / hotCount - coldSum / coldCount) : 0;
		return { axis, extent: high - low, separation };
	});
	dimensions.sort((a, b) => b.separation - a.separation || b.extent - a.extent);
	const [primary, ...remaining] = dimensions;
	const secondary = remaining.reduce((a, b) => a.extent >= b.extent ? a : b);
	return (primary.axis + secondary.axis).toUpperCase().split("").sort().join("") as Plane;
}

export function CloudTemperaturePreview({ preview }: { preview: Preview }) {
	const [plane, setPlane] = useState<Plane>(() => initialProjection(preview));
	const canvas = useRef<HTMLCanvasElement>(null);
	const { samples, temperatureK, cells, finalTime } = preview;
	const [horizontal, vertical] = planes[plane];
	const bounds = useMemo(() => {
		let left = Infinity;
		let right = -Infinity;
		let bottom = Infinity;
		let top = -Infinity;
		for (const point of samples) {
			left = Math.min(left, point[horizontal]);
			right = Math.max(right, point[horizontal]);
			bottom = Math.min(bottom, point[vertical]);
			top = Math.max(top, point[vertical]);
		}
		return { left, right, bottom, top };
	}, [samples, horizontal, vertical]);
	useEffect(() => {
		const context = canvas.current?.getContext("2d");
		if (!context || samples.length === 0) return;
		const { left, right, bottom, top } = bounds;
		const spanX = right - left;
		const spanY = top - bottom;
		const fittingScale = spanX === 0 && spanY === 0 ? 0 : Math.min(
			spanX > 0 ? (WIDTH - 2 * PADDING) / spanX : Infinity,
			spanY > 0 ? (HEIGHT - 2 * PADDING) / spanY : Infinity,
		);
		context.clearRect(0, 0, WIDTH, HEIGHT);
		for (const point of samples) {
			const x = WIDTH / 2 + ((point[horizontal] - left) - spanX / 2) * fittingScale;
			const y = HEIGHT / 2 - ((point[vertical] - bottom) - spanY / 2) * fittingScale;
			context.fillStyle = color(thermalColor(point.temperatureK, temperatureK.min, temperatureK.max, stops));
			context.fillRect(x - 2, y - 2, 4, 4);
		}
	}, [samples, horizontal, vertical, bounds, temperatureK.min, temperatureK.max]);
	return <section className="cloud-temperature-preview" aria-label="Cloud temperature preview">
		<h4>Cloud temperature preview</h4>
		<p>{samples.length.toLocaleString()} sampled cell centres · {cells.toLocaleString()} mesh cells · Saved field step {finalTime}</p>
		<p>Temperatures across all internal cells</p>
		<dl>
			<div><dt>Minimum</dt><dd>{degrees(temperatureK.min)}</dd></div>
			<div><dt>Mean</dt><dd>{degrees(temperatureK.mean)}</dd></div>
			<div><dt>Maximum</dt><dd>{degrees(temperatureK.max)}</dd></div>
		</dl>
		<label>Projection <select aria-label="Projection" value={plane} onChange={event => { const value = event.currentTarget.value; if (isPlane(value)) setPlane(value); }}>
			{Object.keys(planes).map(value => <option key={value}>{value}</option>)}
		</select></label>
		<canvas ref={canvas} width={WIDTH} height={HEIGHT} role="img" aria-label={`${plane} projection of the sampled cell temperatures`} />
		<div className="cloud-temperature-scale" aria-hidden="true">
			<span>{degrees(temperatureK.min)}</span>
			<span className="cloud-temperature-gradient" style={{ background: gradient }} />
			<span>{degrees(temperatureK.max)}</span>
		</div>
	</section>;
}
