/**
 * The report's data: everything a report shows, gathered from stored results only (case files,
 * the engine's checks and metrics, the spec, the decision log). The HTML is rendered from this
 * structure alone, and the agent's narrative may cite only its values, so every number in a
 * report traces to one place. Pure types and formatting, shared with the renderer.
 */
import type { Goals } from "../spec/schema.ts";
import type { GoalEvaluation } from "../engine/goals.ts";
import type { DecisionEntry } from "../workflow/decisions.ts";

export type ReportLanguage = "en" | "zh";

/** A number the report shows and the narrative may cite, by key ({{key}}) or as a correctly rounded literal. */
export interface ReportValue {
	key: string;
	label: string;
	value: number;
	unit: string;
	/** Where it was measured or what it refers to. */
	where?: string;
	group: "result" | "goal" | "input" | "mesh" | "solution" | "study" | "measured" | "uncertainty" | "acceptance";
}

/** One sensor in the measured-vs-simulated table; values by their keys in ReportData.values. */
export interface ReportSensor {
	name: string;
	pointMm: [number, number, number];
	/** The region it lies in; undefined: outside the model. */
	region?: string;
	simulatedKey?: string;
	measuredKey?: string;
	differenceKey?: string;
	uncertaintyK?: number;
	/** |simulated − measured| ≤ uncertainty; undefined when either is missing. */
	within?: boolean;
	method?: string;
	source: "run" | "after";
	note?: string;
}

export interface ReportCheck {
	name: string;
	status: "pass" | "warning" | "fail" | "notApplicable";
	detail: string;
}

export interface ReportFigure {
	id: string;
	title: string;
	caption: string;
	/** PNG relative to the report folder. */
	file: string;
	/** Data URI, filled when the HTML is written (self-contained file). */
	dataUri?: string;
}

export interface ReportRow {
	label: string;
	cells: string[];
}

export interface NarrativeSection {
	id: "summary" | "discussion" | "recommendations" | "limitations";
	/** With {{key}} placeholders already replaced by their formatted values. */
	text: string;
}

export interface WorkflowReportSource {
	analysisId: string;
	attemptId: string;
	runId: string;
	savedRunSha256: string;
	specSha256: string;
}

export interface SimulationSection {
	id: string;
	title: string;
	columns: string[];
	rows: ReportRow[];
}

export interface ReportData {
	simulation?: {
		version: 1;
		conditions: Pick<import("../spec/schema.ts").SimulationSpec, "physics" | "materials" | "heatSources" | "boundaries" | "mechanics" | "mesh">;
		temperatureHistory?: { region: string; points: Array<[number,number]>; timeUnit: "s"; temperatureUnit: "°C" }[];
		solver: "openfoam" | "calculix" | "coupled";
		evidence: { file: string; sha256: string }[];
		sections: SimulationSection[];
	};
	schemaVersion: 1;
	id: string;
	createdAt: string;
	language: ReportLanguage;
	title: string;
	scope: { kind: "run"; runId: string } | { kind: "study"; studyId: string };
	/** verified: every check passed (notes allowed); notes: passed with warnings; for studies, per row. */
	status: "verified" | "notes";
	provenance: {
		app: string;
		solver: string;
		runtimes: string[];
		specHash?: string;
		caseFolder?: string;
		runId?: string;
		savedRunSha256?: string;
		cad?: { file: string; sha256?: string };
		machine?: string;
		workflow?: WorkflowReportSource;
	};
	goals?: { goals: Goals; text: string; evaluation?: GoalEvaluation };
	setup: {
		geometry: string[];
		materials: ReportRow[];
		loads: ReportRow[];
		boundaries: ReportRow[];
		interfaces: ReportRow[];
		physics: ReportRow[];
		assumptions: ReportRow[];
	};
	mesh?: { cells: number; regions: ReportRow[]; checkMeshPassed: boolean; problems: string[]; settings: string };
	solution?: { state: string; iterations: number; cores?: number; minutes?: number; notes: string[] };
	results: ReportValue[];
	/** Headline numbers for the summary table (keys into results). */
	headline: string[];
	checks: ReportCheck[];
	figures: ReportFigure[];
	/** The mesh error of each target quantity, from a finished mesh-independence study of this setup. */
	meshStudy?: {
		studyId: string;
		ratio: number;
		/** Cells of the three meshes, finest first. */
		cells: number[];
		/** Which of them this run used. */
		level: number;
		rows: Array<{ label: string; valueKeys: string[]; order?: number; extrapolatedKey?: string; errorKey: string; errorPercentKey: string; convergence: string; note: string }>;
	};
	/** The run judged against the project's analysis plan (src/workflow/analysis-plan.ts). */
	acceptance?: {
		planVersion: number;
		question: string;
		decision?: string;
		overall: "accepted" | "fails" | "inconclusive" | "incomplete" | "rejected";
		reasons: string[];
		rows: Array<{ label: string; requirement: string; valueKey?: string; bandKey?: string; marginKey?: string; limit: string; accuracy: string; text: string }>;
	};
	/** Uncertainty ranges from a finished uncertainty study of this setup: value ± U per quantity, with each input's part. */
	uncertainty?: {
		studyId: string;
		inputs: Array<{ label: string; low: number; high: number; reason: string }>;
		rows: Array<{ label: string; valueKey: string; combinedKey: string; parts: Array<{ input: string; key: string; asymmetric: boolean }>; meshKey?: string }>;
	};
	/** Sensors of the run: measured against simulated (run reports only). */
	sensors?: { rows: ReportSensor[]; rmsKey?: string };
	decisions: DecisionEntry[];
	study?: {
		title: string;
		columns: string[];
		rows: ReportRow[];
		/** The objective against the first limit: the app's goal chart, rendered to static HTML/SVG. */
		chartHtml?: string;
		lines: string[];
	};
	narrative: NarrativeSection[];
	/** Every citable value: results, goals, inputs, mesh and solution numbers, study cells. */
	values: ReportValue[];
}

/** Five significant digits, trailing zeros trimmed: what the report prints for a value. */
export function formatNumber(value: number): string {
	if (!Number.isFinite(value)) return String(value);
	if (value !== 0 && (Math.abs(value) >= 1e6 || Math.abs(value) < 1e-3)) return value.toExponential(3).replace(/\.?0+e/, "e");
	const s = String(Number(value.toPrecision(5)));
	return Math.abs(value) >= 1e4 ? Number(s).toLocaleString("en").replace(/,/g, " ") : s;
}

export const formatValue = (v: Pick<ReportValue, "value" | "unit">) => `${formatNumber(v.value)}${v.unit ? (v.unit === "%" ? " %" : ` ${v.unit}`) : ""}`;

/**
 * A stable key from a metric name and where it applies: maxTemperature when the metric appears
 * once, heatedSurfaceTemperature.maximum / .average when it appears several times.
 */
/** A sensor's key part: its name in lower case, other characters as '-', unique within `taken`. */
export function sensorSlug(name: string, index: number, taken: Set<string>): string {
	const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `s${index + 1}`;
	let key = base;
	for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
	taken.add(key);
	return key;
}

export function valueKey(metric: string, where: string | undefined, repeated: boolean, taken: Set<string>): string {
	const first = where?.split(/[\s(,':]/).find((w) => /^[A-Za-z][A-Za-z0-9-]*$/.test(w))?.toLowerCase();
	let key = repeated && first ? `${metric}.${first}` : metric;
	for (let n = 2; taken.has(key); n++) key = `${repeated && first ? `${metric}.${first}` : metric}${n}`;
	taken.add(key);
	return key;
}
