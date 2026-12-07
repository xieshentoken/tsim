/**
 * Offline checks for sensors (phase 2): the sensor-table parser (units from headers or the caller,
 * refusal when neither says, spreadsheet text), the probes output reader, the Sensors check, the
 * solver's probe function objects, CalculiX nearest-node readings, the read_sensors tool and the
 * report's measured-vs-simulated table. No solver: probe output files and engines are faked.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sensorTools } from "../../src/agent/sensor-tools.ts";
import { ccxProbeReadings, type CcxRun } from "../../src/engine/calculix/analysis.ts";
import { parseProbeFile, probeMetrics, readProbeOutput, readSavedSensors, runSensors, saveSensors, sensorCheck, type ProbeReading } from "../../src/engine/probes.ts";
import { buildCase } from "../../src/engine/templates/case.ts";
import { resultValues, sensorSection } from "../../src/report/collect.ts";
import { renderReportHtml } from "../../src/report/render.ts";
import type { ReportData } from "../../src/report/model.ts";
import { parseSensorTable, SensorTableError } from "../../src/spec/sensors.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";
import { validateSpec } from "../../src/spec/validate.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

/** A probes output file as ESI v2512 writes it: point 1 found, point 2 not (value -1e+300). */
const PROBE_FILE = `# Probe 0 (0.01 0.01 0.00025)
# Probe 1 (0.01 0.01 0.005) # Not Found
#       Probe             0             1
#        Time
           500   329.2           -1e+300
           658   329.266         -1e+300
`;

export function sensorChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("sensor table: units from the headers are converted (m → mm, K → °C), names, notes and uncertainty kept", () => {
		const t = parseSensorTable("# rig 3\nTC,x (m),y (m),z (m),T_meas (K),± (K),note\nTC1,0.010,0.010,0.00025,329.40,0.5,in a pocket\nTC2,0.0073,0.0111,0.00063,319.70,,\n");
		assert.equal(t.probes.length, 2);
		assert.deepEqual(t.probes[0], { name: "TC1", pointMm: [10, 10, 0.25], measuredC: 56.25, uncertaintyK: 0.5, note: "in a pocket" });
		assert.deepEqual(t.probes[1].pointMm, [7.3, 11.1, 0.63]);
		assert.equal(t.probes[1].uncertaintyK, undefined);
		assert.match(t.columns.join("; "), /in m \(converted to mm\).*K \(converted to °C\)/);
	});

	check("sensor table: a table without units is refused unless the caller states them; °F and conflicting units handled", () => {
		const bare = "name\tx\ty\tz\tT\nA\t1\t2\t3\t50\n";
		assert.throws(() => parseSensorTable(bare), (e: Error) => e instanceof SensorTableError && /unit of x, y and z/.test(e.message));
		assert.throws(() => parseSensorTable(bare, { lengthUnit: "mm" }), (e: Error) => e instanceof SensorTableError && /unit of 'T'/.test(e.message));
		const ok = parseSensorTable(bare, { lengthUnit: "mm", temperatureUnit: "C", uncertaintyK: 1 });
		assert.deepEqual(ok.probes[0], { name: "A", pointMm: [1, 2, 3], measuredC: 50, uncertaintyK: 1 });
		assert.match(ok.columns.join("; "), /unit given, not in the headers/);
		assert.equal(parseSensorTable("id;x_mm;y_mm;z_mm;T [°F]\nB;1;2;3;212\n").probes[0].measuredC, 100);
		assert.throws(() => parseSensorTable("x [mm],y [m],z [mm]\n1,2,3\n"), /different units/);
		assert.throws(() => parseSensorTable("x [mm],y [mm],z [mm]\n1,2,3\n", { lengthUnit: "m" }), /headers say mm/);
		// Without measured values: points only, named S1…; a bad row is skipped with a warning.
		const pts = parseSensorTable("x [mm],y [mm],z [mm]\n1,2,3\n4,five,6\n");
		assert.deepEqual(pts.probes, [{ name: "S1", pointMm: [1, 2, 3] }]);
		assert.match(pts.warnings[0], /Row 3 skipped/);
		assert.throws(() => parseSensorTable("a,b,c\n1,2,3\n"), /No header row/);
	});

	check("sensor table: the attachment reader's spreadsheet text (sheet with the header, duplicate names renamed)", () => {
		const text = [
			'[Sheet "Notes"; visibility: visible]',
			'Row 1: A1: {"value":"Test of 2026-11-20"}',
			'[Sheet "TC"; visibility: visible]',
			'Row 1: A1: {"value":"Sensor"} | B1: {"value":"x [mm]"} | C1: {"value":"y [mm]"} | D1: {"value":"z [mm]"} | E1: {"value":"Temperature (°C)"}',
			'Row 2: A2: {"value":"T1"} | B2: {"value":5} | C2: {"value":5} | D2: {"value":1} | E2: {"formula":"B2*10","cachedResult":50}',
			'Row 3: A3: {"value":"T1"} | B3: {"value":6} | C3: {"value":5} | D3: {"value":1} | E3: {"value":51.5}',
		].join("\n");
		const t = parseSensorTable(text);
		assert.deepEqual(t.probes.map((p) => [p.name, p.pointMm, p.measuredC]), [["T1", [5, 5, 1], 50], ["T1#3", [6, 5, 1], 51.5]]);
		assert.match(t.warnings.join(" "), /appears twice/);
	});

	check("probes output: found flags and the last row; readings take the solid's value, -1e+300 means outside", () => {
		const p = parseProbeFile(PROBE_FILE);
		assert.deepEqual(p.found, [true, false]);
		assert.deepEqual(p.values, [329.266, -1e300]);
		const dir = mkdtempSync(join(tmpdir(), "probes-"));
		try {
			for (const [region, file] of [["chip", PROBE_FILE], ["air", PROBE_FILE.replace("329.266", "330")]] as const) {
				mkdirSync(join(dir, "postProcessing", `probes_${region}`, region, "500"), { recursive: true });
				writeFileSync(join(dir, "postProcessing", `probes_${region}`, region, "500", "T"), file);
			}
			const probes = [{ name: "a", pointMm: [10, 10, 0.25] as [number, number, number], measuredC: 56, uncertaintyK: 0.5 }, { name: "b", pointMm: [10, 10, 5] as [number, number, number] }];
			const regions = [{ name: "air", kind: "fluid" as const }, { name: "chip", kind: "solid" as const }];
			const r = readProbeOutput(dir, probes, regions, "probes", "run");
			assert.equal(r[0].region, "chip");
			assert.ok(Math.abs(r[0].valueC! - 56.116) < 1e-9);
			assert.equal(r[1].valueC, undefined);
			// Post-run sensors replace a spec probe of the same name.
			saveSensors(dir, [{ name: "a", pointMm: [1, 1, 1], source: "after", valueC: 50, region: "chip" }]);
			saveSensors(dir, [{ name: "c", pointMm: [2, 2, 2], source: "after", valueC: 51, region: "chip" }]);
			assert.deepEqual(readSavedSensors(dir).map((x) => x.name), ["a", "c"]);
			const all = runSensors(dir, probes, regions);
			assert.deepEqual(all.map((x) => [x.name, x.source]), [["b", "run"], ["a", "after"], ["c", "after"]]);
			assert.deepEqual(probeMetrics(all).map((m) => m.where), ["a at (1, 1, 1) mm in chip", "c at (2, 2, 2) mm in chip"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("Sensors check: pass within the uncertainty, a note beyond it or outside the model, never a failure", () => {
		const reading = (name: string, valueC: number | undefined, measuredC?: number, uncertaintyK?: number): ProbeReading => ({ name, pointMm: [0, 0, 0], source: "run", ...(valueC !== undefined ? { valueC, region: "chip" } : {}), ...(measuredC !== undefined ? { measuredC } : {}), ...(uncertaintyK !== undefined ? { uncertaintyK } : {}) });
		assert.equal(sensorCheck([]), undefined);
		assert.equal(sensorCheck([reading("a", 50.2, 50, 0.5)])!.status, "pass");
		const beyond = sensorCheck([reading("a", 52, 50, 0.5), reading("b", 50, 50.1, 0.5)])!;
		assert.equal(beyond.status, "warning");
		assert.match(beyond.detail, /Beyond the stated uncertainty: a\./);
		assert.match(beyond.detail, /RMS difference 1\.42 K over 2/);
		assert.equal(sensorCheck([reading("a", undefined)])!.status, "warning");
		assert.equal(sensorCheck([reading("a", 50)])!.status, "pass");
	});

	check("probes in the spec: every region gets a probes function object with interpolation (fixedLocations true), points in metres", () => {
		const spec = tutorial("01-tim-stack");
		spec.outputs.probes = [{ name: "chipMid", pointMm: [10, 10, 0.25] }, { name: "top", pointMm: [10, 10, 2.6], measuredC: 40.06, uncertaintyK: 0.1 }];
		assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
		const control = buildCase(spec).files["system/controlDict"];
		for (const region of ["chip", "tim", "spreader"]) {
			const block = control.slice(control.indexOf(`probes_${region}`));
			assert.match(block.slice(0, 500), new RegExp(`region\\s+${region};[\\s\\S]*probeLocations\\s+\\(\\s*\\(0\\.01 0\\.01 0\\.00025\\)\\s*\\(0\\.01 0\\.01 0\\.0026\\)[\\s\\S]*fixedLocations\\s+true;[\\s\\S]*interpolationScheme\\s+cellPoint;`));
		}
		assert.doesNotMatch(buildCase(tutorial("01-tim-stack")).files["system/controlDict"], /probes_/);
	});

	check("CalculiX sensors: the nearest node with its distance; outside the mesh's box is outside the model", () => {
		// Two hexahedra' worth of nodes on a 1 mm grid, temperature = 20 + x.
		const nodes: number[] = [];
		for (let z = 0; z <= 1; z++) for (let y = 0; y <= 1; y++) for (let x = 0; x <= 2; x++) nodes.push(x, y, z);
		const n = nodes.length / 3;
		const index = new Map(Array.from({ length: n }, (_, i) => [i + 1, i] as [number, number]));
		const temperature = Array.from({ length: n }, (_, i) => 20 + nodes[3 * i]);
		const run = { mesh: { nodes }, frd: { index, temperature } } as unknown as CcxRun;
		const [inside, outside] = ccxProbeReadings(run, [{ name: "p", pointMm: [1.9, 0.1, 0.4], measuredC: 22 }, { name: "q", pointMm: [3, 0, 0] }], "after");
		assert.equal(inside.valueC, 22);
		assert.equal(inside.method, "nearest node, 0.424 mm away");
		assert.equal(inside.measuredC, 22);
		assert.equal(outside.valueC, undefined);
	});

	check("read_sensors: exactly one source, units refused before any solver call, readings and the check returned and logged", async () => {
		const calls: unknown[] = [];
		const engine = {
			readSensors: async (runId: string, probes: Array<{ name: string; pointMm: [number, number, number]; measuredC?: number; uncertaintyK?: number }>) => {
				calls.push([runId, probes]);
				return probes.map((p) => ({ ...p, source: "after" as const, region: "chip", valueC: 50.3, method: "cell-point interpolation" }));
			},
		};
		const logged: unknown[] = [];
		const [tool] = sensorTools({ engine: engine as never, state: { lastRun: { runId: "case@1" } } as never, workflow: { decisions: { note: (x: unknown) => logged.push(x) } } as never });
		const run = (input: object) => tool.execute("t", input as never, undefined as never, undefined as never, undefined as never);
		await assert.rejects(run({}), /exactly one/);
		await assert.rejects(run({ table: "a,b", sensors: [{ name: "a", xMm: 0, yMm: 0, zMm: 0 }] }), /exactly one/);
		await assert.rejects(run({ table: "name,x,y,z\nA,1,2,3\n" }), /unit of x, y and z/);
		await assert.rejects(run({ attachmentId: "x" }), /Attachments are not available/);
		assert.equal(calls.length, 0);
		const out = await run({ sensors: [{ name: "TC1", xMm: 1, yMm: 2, zMm: 3, measuredC: 50 }], uncertaintyK: 0.5 });
		assert.deepEqual(calls[0], ["case@1", [{ name: "TC1", pointMm: [1, 2, 3], measuredC: 50, uncertaintyK: 0.5 }]]);
		const text = (out.content[0] as { text: string }).text;
		assert.match(text, /\| TC1 \| 1, 2, 3 \| chip \| 50\.30 \| 50\.00 \| \+0\.30 \| yes \(±0\.5\) \|/);
		assert.match(text, /Sensors check \(pass/);
		assert.equal((logged[0] as { stage: string; evidence: string[] }).stage, "verify");
	});

	check("report: measured-vs-simulated rows share the results' keys; measured values, differences and RMS are citable; escaped", () => {
		const readings: ProbeReading[] = [
			{ name: "TC<1>", pointMm: [10, 10, 0.25], region: "chip", valueC: 56.1157, measuredC: 56.25, uncertaintyK: 0.5, source: "run", method: "cell-point interpolation" },
			{ name: "TC2", pointMm: [10, 10, 2.6], region: "spreader", valueC: 40.0644, measuredC: 41, uncertaintyK: 0.5, source: "after" },
			{ name: "TC3", pointMm: [10, 10, 9], measuredC: 30, source: "after" },
		];
		const results = resultValues(probeMetrics(readings), "en");
		const s = sensorSection(readings, results, "en");
		assert.deepEqual(s.rows.map((r) => [r.simulatedKey, r.measuredKey, r.differenceKey, r.within]), [
			["probeTemperature.tc-1", "sensor.tc-1.measured", "sensor.tc-1.difference", true],
			["probeTemperature.tc2", "sensor.tc2.measured", "sensor.tc2.difference", false],
			[undefined, "sensor.tc3.measured", undefined, undefined],
		]);
		const value = (k: string) => s.values.find((v) => v.key === k)!.value;
		assert.equal(value("sensor.tc-1.difference"), -0.134);
		assert.equal(value("sensor.tc2.difference"), -0.936);
		assert.equal(value("sensor.rms"), Number(Math.sqrt((0.134 ** 2 + 0.936 ** 2) / 2).toPrecision(5)));
		const data = { schemaVersion: 1, id: "r", createdAt: "2026-11-21T00:00:00Z", language: "en", title: "t", scope: { kind: "run", runId: "x@1" }, status: "notes", provenance: { app: "a", solver: "openfoam", runtimes: [] }, setup: { geometry: [], materials: [], loads: [], boundaries: [], interfaces: [], physics: [], assumptions: [] }, results, headline: [], checks: [], figures: [], sensors: { rows: s.rows, rmsKey: s.rmsKey }, decisions: [], narrative: [], values: [...results, ...s.values] } as unknown as ReportData;
		const html = renderReportHtml(data);
		assert.match(html, /<h2>Measured vs simulated<\/h2>/);
		assert.match(html, /TC&lt;1&gt;/);
		assert.match(html, /data-key="probeTemperature\.tc-1">56\.116 °C<\/td><td class="num" data-key="sensor\.tc-1\.measured">56\.25 °C/);
		assert.match(html, /outside the model/);
		// The sensor values are printed once, in the sensor table, not again among the results.
		assert.equal(html.split('data-key="probeTemperature.tc2"').length, 2);
	});
}
