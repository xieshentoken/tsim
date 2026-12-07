/**
 * Temperatures at sensor points. Two sources, one result per run:
 *
 *   - the spec's probes, written by the solver at the end of the run (probes_<region> function
 *     objects in every region; a point outside a region reads "Not Found");
 *   - sensors added after the run (read_sensors), sampled from the finished case by postProcess
 *     without solving again, and kept with the run in .thermal/sensors.json.
 *
 * Sensor positions do not change the physics, so post-run sensors leave the setup and its gates
 * alone. A point on an interface is found in both regions; the solid's value is used (sensors sit in
 * parts).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Probe } from "../spec/schema.ts";
import type { MetricValue, VerificationCheck } from "./types.ts";

export interface ProbeReading {
	name: string;
	pointMm: [number, number, number];
	/** The region the point lies in; undefined when no region contains it. */
	region?: string;
	valueC?: number;
	measuredC?: number;
	uncertaintyK?: number;
	note?: string;
	/** "run" (written by the solver) or "after" (sampled after the run). */
	source: "run" | "after";
	/** How the value was taken: cell-point interpolation (OpenFOAM) or the nearest node (CalculiX, with its distance). */
	method?: string;
}

/** One probes output file: the points (with found flags) and the last row of values. */
export function parseProbeFile(text: string): { found: boolean[]; values: number[] } {
	const found: boolean[] = [];
	let last: number[] = [];
	for (const line of text.split("\n")) {
		const header = line.match(/^#\s*Probe\s+(\d+)\s*\(([^)]*)\)(.*)$/);
		if (header) {
			found[Number(header[1])] = !/Not Found/i.test(header[3]);
			continue;
		}
		if (!line.trim() || line.startsWith("#")) continue;
		const cols = line.trim().split(/\s+/).map(Number);
		if (cols.length > 1 && cols.every(Number.isFinite)) last = cols.slice(1);
	}
	return { found, values: last };
}

/** The latest time folder's T file of a probes function object, or undefined. */
function latestProbeFile(caseDir: string, functionName: string, region: string): string | undefined {
	const dir = join(caseDir, "postProcessing", functionName, region);
	if (!existsSync(dir)) return undefined;
	const times = readdirSync(dir).filter((t) => Number.isFinite(Number(t)) && existsSync(join(dir, t, "T"))).sort((a, b) => Number(a) - Number(b));
	return times.length ? join(dir, times.at(-1)!, "T") : undefined;
}

/** Readings for `probes` from probes_<region> (or another prefix) output, solid regions first. */
export function readProbeOutput(caseDir: string, probes: Probe[], regions: Array<{ name: string; kind: "solid" | "fluid" }>, prefix: string, source: ProbeReading["source"]): ProbeReading[] {
	const ordered = [...regions.filter((r) => r.kind === "solid"), ...regions.filter((r) => r.kind === "fluid")];
	const files = ordered.map((r) => ({ region: r.name, file: latestProbeFile(caseDir, `${prefix}_${r.name}`, r.name) })).filter((x): x is { region: string; file: string } => !!x.file);
	const parsed = files.map((f) => ({ region: f.region, ...parseProbeFile(readFileSync(f.file, "utf8")) }));
	return probes.map((p, i) => {
		const hit = parsed.find((x) => x.found[i] && Number.isFinite(x.values[i]) && x.values[i] > -1e299);
		return {
			name: p.name,
			pointMm: [p.pointMm[0], p.pointMm[1], p.pointMm[2]],
			...(p.measuredC !== undefined ? { measuredC: p.measuredC } : {}),
			...(p.uncertaintyK !== undefined ? { uncertaintyK: p.uncertaintyK } : {}),
			...(p.note ? { note: p.note } : {}),
			source,
			...(hit ? { region: hit.region, valueC: hit.values[i] - 273.15, method: "cell-point interpolation" } : {}),
		};
	});
}

const SENSORS = (caseDir: string) => join(caseDir, ".thermal", "sensors.json");

export function readSavedSensors(caseDir: string): ProbeReading[] {
	const file = SENSORS(caseDir);
	return existsSync(file) ? ((JSON.parse(readFileSync(file, "utf8")) as { readings: ProbeReading[] }).readings ?? []) : [];
}

/** Keeps post-run sensors with the run; a sensor with the same name replaces the earlier one. */
export function saveSensors(caseDir: string, readings: ProbeReading[]): ProbeReading[] {
	const byName = new Map(readSavedSensors(caseDir).map((r) => [r.name, r]));
	for (const r of readings) byName.set(r.name, r);
	const all = [...byName.values()];
	mkdirSync(dirname(SENSORS(caseDir)), { recursive: true });
	writeFileSync(SENSORS(caseDir), `${JSON.stringify({ schemaVersion: 1, readings: all }, null, 2)}\n`);
	return all;
}

/** Every sensor of a run: the spec's probes from the solver's output, then post-run sensors (same name: the later one). */
export function runSensors(caseDir: string, probes: Probe[], regions: Array<{ name: string; kind: "solid" | "fluid" }>): ProbeReading[] {
	const fromRun = probes.length ? readProbeOutput(caseDir, probes, regions, "probes", "run") : [];
	const after = readSavedSensors(caseDir);
	return [...fromRun.filter((r) => !after.some((a) => a.name === r.name)), ...after];
}

/** probeTemperature metrics: one per sensor that lies in the model. */
export function probeMetrics(readings: ProbeReading[]): MetricValue[] {
	return readings
		.filter((r) => r.valueC !== undefined)
		.map((r) => ({ metric: "probeTemperature", value: Number(r.valueC!.toPrecision(5)), unit: "°C", where: `${r.name} at (${r.pointMm.join(", ")}) mm in ${r.region}` }));
}

const f = (x: number, d = 2) => x.toFixed(d);

/**
 * Measured against simulated. PASS when every sensor lies in the model and every measured one with an
 * uncertainty agrees within it; a NOTE otherwise. Never a failure: a sensor can be misplaced, or the
 * model can miss physics; the difference is the finding.
 */
export function sensorCheck(readings: ProbeReading[]): VerificationCheck | undefined {
	if (!readings.length) return undefined;
	const name = "Sensors";
	const missing = readings.filter((r) => r.valueC === undefined);
	const measured = readings.filter((r) => r.valueC !== undefined && r.measuredC !== undefined);
	const outside = measured.filter((r) => r.uncertaintyK !== undefined && Math.abs(r.valueC! - r.measuredC!) > r.uncertaintyK);
	const rows = measured.map((r) => `${r.name} ${f(r.valueC!)} °C vs measured ${f(r.measuredC!)} °C (${r.valueC! - r.measuredC! >= 0 ? "+" : ""}${f(r.valueC! - r.measuredC!)} K${r.uncertaintyK !== undefined ? `, ±${r.uncertaintyK} K` : ", no uncertainty given"})`);
	const parts = [
		measured.length ? `Measured against simulated: ${rows.join("; ")}.` : `${readings.length - missing.length} sensor point(s) read; none has a measured value.`,
		...(missing.length ? [`Outside every region of the model: ${missing.map((r) => `${r.name} (${r.pointMm.join(", ")}) mm`).join(", ")}: check the coordinates and the CAD origin.`] : []),
		...(outside.length ? [`Beyond the stated uncertainty: ${outside.map((r) => r.name).join(", ")}. Either the setup misses something there (contact resistance, a heat path, the sensor's own placement) or the measurement differs from what the model represents; the difference itself is the result.`] : []),
	];
	const rms = measured.length ? Math.sqrt(measured.reduce((s, r) => s + (r.valueC! - r.measuredC!) ** 2, 0) / measured.length) : undefined;
	if (rms !== undefined) parts.push(`RMS difference ${f(rms)} K over ${measured.length} sensor(s).`);
	return { name, status: missing.length || outside.length ? "warning" : "pass", detail: parts.join(" ") };
}
