/**
 * Sensor tools. read_sensors samples a finished run at sensor points (a table the user sent or
 * pasted, or points the agent lists) without solving again, compares them with the measured values
 * and keeps them with the run, so the checks, metrics and report include them. The setup does not
 * change: positions where temperatures are read are not physics.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Probe } from "../spec/schema.ts";
import type { ProbeReading } from "../engine/probes.ts";
import { sensorCheck } from "../engine/probes.ts";
import type { SimulationEngine } from "../engine/types.ts";
import { parseSensorTable, SensorTableError, type LengthUnit, type TemperatureUnit } from "../spec/sensors.ts";
import type { ProjectState } from "./project-state.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";

/** Reads the text of a file the user sent in this task (attachment store). */
export type SentText = (attachmentId: string, path?: string) => Promise<{ name: string; text?: string }>;

const f = (x: number) => x.toFixed(2);

/** One line per sensor: simulated, measured, difference, and whether it is within the stated uncertainty. */
export function sensorRows(readings: ProbeReading[]): string {
	const head = "| Sensor | Point (mm) | Region | Simulated °C | Measured °C | Difference K | Within ± |\n|---|---|---|---|---|---|---|";
	const rows = readings.map((r) => {
		const d = r.valueC !== undefined && r.measuredC !== undefined ? r.valueC - r.measuredC : undefined;
		const within = d === undefined || r.uncertaintyK === undefined ? "—" : Math.abs(d) <= r.uncertaintyK ? `yes (±${r.uncertaintyK})` : `no (±${r.uncertaintyK})`;
		return `| ${r.name} | ${r.pointMm.join(", ")} | ${r.region ?? "outside the model"} | ${r.valueC !== undefined ? f(r.valueC) : "—"} | ${r.measuredC !== undefined ? f(r.measuredC) : "—"} | ${d !== undefined ? `${d >= 0 ? "+" : ""}${f(d)}` : "—"} | ${within} |`;
	});
	return [head, ...rows].join("\n");
}

export function sensorTools(deps: { engine: SimulationEngine; state: ProjectState; workflow?: TaskWorkflowLink; sentText?: SentText }) {
	const { engine, state, workflow, sentText } = deps;
	const runOf = (runId?: string) => {
		const id = runId ?? state.lastRun?.runId;
		if (!id) throw new Error("No run in this task yet; give the runId of a finished run (the project panel lists them).");
		return id;
	};
	return [
		defineTool({
			name: "read_sensors",
			label: "Read sensors",
			description: [
				"Temperatures of a finished run at sensor points, compared with measured values; nothing is solved again and the setup does not change.",
				"Give the points one of three ways: attachmentId (a CSV/TSV/XLSX table the user sent in this task), table (CSV/TSV text the user pasted), or sensors (points you list).",
				"Tables need a header row: name, x, y, z, and optionally measured, uncertainty, note. Units come from the headers ('x [mm]', 'T [°C]'); when the headers do not state them, ask the user and pass lengthUnit / temperatureUnit, never guess.",
				"Coordinates are in the model's CAD frame. Readings are kept with the run (same name replaces): its Sensors check, the probeTemperature metric and its report include them from then on.",
			].join(" "),
			parameters: Type.Object({
				runId: Type.Optional(Type.String({ description: "Default: the latest run of this task" })),
				attachmentId: Type.Optional(Type.String({ description: "A sensor table the user sent in this task (list_attachments)" })),
				path: Type.Optional(Type.String({ description: "The table's path inside a sent package" })),
				table: Type.Optional(Type.String({ maxLength: 200_000, description: "CSV or TSV text with a header row" })),
				sensors: Type.Optional(
					Type.Array(
						Type.Object({
							name: Type.String({ minLength: 1, maxLength: 64 }),
							xMm: Type.Number(),
							yMm: Type.Number(),
							zMm: Type.Number(),
							measuredC: Type.Optional(Type.Number({ minimum: -273.15 })),
							uncertaintyK: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
							note: Type.Optional(Type.String({ maxLength: 400 })),
						}),
						{ minItems: 1, maxItems: 200 },
					),
				),
				lengthUnit: Type.Optional(Type.Enum(["mm", "m", "cm", "in"], { description: "Coordinates' unit when the table's headers do not say (confirmed by the user)" })),
				temperatureUnit: Type.Optional(Type.Enum(["C", "K", "F"], { description: "Measured values' unit when the headers do not say (confirmed by the user)" })),
				uncertaintyK: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Measurement uncertainty for rows without their own, K (the user's thermocouple class or calibration)" })),
			}),
			async execute(_id, input) {
				if (!engine.readSensors) throw new Error("This engine cannot read sensor points.");
				const given = [input.attachmentId, input.table, input.sensors].filter((x) => x !== undefined).length;
				if (given !== 1) throw new Error("Give exactly one of attachmentId, table or sensors.");
				const runId = runOf(input.runId);
				let probes: Probe[];
				let columns: string[] = [];
				let warnings: string[] = [];
				let source: string;
				if (input.sensors) {
					probes = input.sensors.map((s) => ({
						name: s.name,
						pointMm: [s.xMm, s.yMm, s.zMm],
						...(s.measuredC !== undefined ? { measuredC: s.measuredC } : {}),
						...(s.uncertaintyK !== undefined ? { uncertaintyK: s.uncertaintyK } : input.uncertaintyK !== undefined && s.measuredC !== undefined ? { uncertaintyK: input.uncertaintyK } : {}),
						...(s.note ? { note: s.note } : {}),
					}));
					source = `${probes.length} sensor point(s) listed by the agent`;
				} else {
					let text = input.table;
					source = "a table pasted in the chat";
					if (input.attachmentId !== undefined) {
						if (!sentText) throw new Error("Attachments are not available in this session; ask the user to paste the table.");
						const doc = await sentText(input.attachmentId, input.path);
						if (doc.text === undefined) throw new Error(`${doc.name} has no readable text.`);
						text = doc.text;
						source = `the attachment ${doc.name}`;
					}
					try {
						({ probes, columns, warnings } = parseSensorTable(text!, { lengthUnit: input.lengthUnit as LengthUnit | undefined, temperatureUnit: input.temperatureUnit as TemperatureUnit | undefined, uncertaintyK: input.uncertaintyK }));
					} catch (e) {
						if (e instanceof SensorTableError) throw new Error(`The sensor table could not be read: ${e.message}`);
						throw e;
					}
				}
				const readings = await engine.readSensors(runId, probes);
				const all = engine.sensors ? await engine.sensors(runId) : readings;
				const check = sensorCheck(all);
				workflow?.decisions.note({
					stage: "verify",
					kind: "finding",
					by: "agent",
					summary: `Read ${readings.length} sensor(s) on run ${runId} from ${source}${check ? `: ${check.status === "pass" ? "all within the stated uncertainty" : "see the Sensors check"}` : ""}.`,
					evidence: [runId, ...(input.attachmentId ? [input.attachmentId] : [])],
				});
				const text = [
					`Sensors of run ${runId}, read from ${source}${columns.length ? ` (${columns.join("; ")})` : ""}:`,
					"",
					sensorRows(readings),
					...(warnings.length ? ["", `Warnings: ${warnings.join(" ")}`] : []),
					...(check ? ["", `Sensors check (${check.status}, all ${all.length} sensor(s) of the run): ${check.detail}`] : []),
					"",
					"Show the user the table and how the columns were read. The values are kept with the run; a new report of this run includes the measured-vs-simulated table.",
				].join("\n");
				return { content: [{ type: "text" as const, text }], details: { runId, readings, check } };
			},
		}),
	];
}
