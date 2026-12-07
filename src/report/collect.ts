import { readRunPlan, type AnalysisPlan } from "../workflow/analysis-plan.ts";
/**
 * Gathers a report's data from stored results only: the case's metadata and mesh report, the
 * engine's own checks and metrics (recomputed from the case files), the run record, the spec, the
 * task's decision log, and figures rendered from the result surfaces. A run with a failed check
 * gets no report: its numbers are not results.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { evaluateGoals, goalsText, type GoalValues } from "../engine/goals.ts";
import { optimizationReport } from "../engine/optimize.ts";
import { studyColumns } from "../engine/study-columns.ts";
import { summarize, type Study } from "../engine/study.ts";
import type { SurfaceBundle, SurfacePatch } from "../engine/surfaces.ts";
import type { MeshReport, MetricValue, RunStatus, VerificationCheck } from "../engine/types.ts";
import type { SimulationSpec } from "../spec/schema.ts";
import type { DecisionEntry } from "../workflow/decisions.ts";
import { describeSetup, inputValues, unitOfField } from "./describe.ts";
import { formatNumber, sensorSlug, valueKey, type ReportData, type ReportLanguage, type ReportSensor, type ReportValue } from "./model.ts";
import type { ProbeReading } from "../engine/probes.ts";
import { meshStudyFor } from "../engine/mesh-study.ts";
import { bestCalibrationRun, calibrationText } from "../engine/calibrate.ts";
import { uncertaintyFor, uncertaintyText } from "../engine/uncertainty.ts";
import { acceptanceFor } from "../workflow/acceptance.ts";
import { maxTemperatureHistory } from "../engine/transient.ts";
import { rveText } from "../engine/rve.ts";
import { t } from "./i18n.ts";

/** What the collector reads; the engine part is satisfied by Engines. */
export interface ReportSources {
	engine: {
		caseDirOf(runId: string): string;
		verify(runId: string): Promise<VerificationCheck[]>;
		metrics(runId: string, wanted: string[]): Promise<MetricValue[]>;
		runStatus(runId: string): Promise<RunStatus>;
		/** The run's sensors (spec probes and those read after the run), for measured vs simulated. */
		sensors?(runId: string): Promise<ProbeReading[]>;
	};
	/** Result surfaces for figures; without it the report has none. */
	surfaces?: (runId: string) => Promise<SurfaceBundle | undefined>;
	projectDir: string;
	taskId?: string;
	decisions?: DecisionEntry[];
	app: string;
	runtimes: string[];
	machine?: string;
}

export class ReportBlocked extends Error {}

export interface RenderedFigure {
	id: string;
	title: string;
	caption: string;
	png: Buffer;
}

export const REPORT_METRICS = [
	"maxTemperature", "averageTemperature", "heatedSurfaceTemperature", "surfaceTemperatureSpread", "thermalResistance",
	"heatTransferCoefficient", "nusseltNumber", "pressureDrop", "coolantTemperatureRise", "outletTemperature",
	"junctionToCaseResistance", "timResistance", "bondLineThickness", "warpage", "vonMisesStress", "interfaceStress",
	"residualWarpage", "residualStress", "plasticStrain", "probeTemperature", "peakTemperature",
];

const METRIC_LABELS: Record<string, [en: string, zh: string]> = {
	maxTemperature: ["Hottest point", "最高温度"],
	averageTemperature: ["Average temperature", "平均温度"],
	heatedSurfaceTemperature: ["Heated surface", "受热面温度"],
	surfaceTemperatureSpread: ["Surface temperature spread", "受热面温差"],
	thermalResistance: ["Thermal resistance", "热阻"],
	heatTransferCoefficient: ["Heat transfer coefficient", "换热系数"],
	nusseltNumber: ["Nusselt number", "努塞尔数"],
	pressureDrop: ["Pressure drop", "压降"],
	coolantTemperatureRise: ["Coolant temperature rise", "冷却液温升"],
	outletTemperature: ["Outlet temperature", "出口温度"],
	junctionToCaseResistance: ["Junction-to-case resistance", "结-壳热阻"],
	timResistance: ["TIM resistance", "界面材料热阻"],
	bondLineThickness: ["Bond-line thickness", "粘接层厚度"],
	warpage: ["Warpage", "翘曲"],
	vonMisesStress: ["von Mises stress", "von Mises 应力"],
	interfaceStress: ["Interface stress", "界面应力"],
	residualWarpage: ["Residual warpage", "残余翘曲"],
	residualStress: ["Residual stress", "残余应力"],
	plasticStrain: ["Plastic strain", "塑性应变"],
	probeTemperature: ["Sensor (simulated)", "传感器（仿真）"],
	peakTemperature: ["Peak over the run", "运行期间最高温度"],
};

/** The headline order: what a reader looks for first. */
const HEADLINE = ["heatedSurfaceTemperature.maximum", "heatedSurfaceTemperature.average", "maxTemperature", "pressureDrop", "coolantTemperatureRise", "thermalResistance", "timResistance", "warpage", "vonMisesStress"];

const readJson = <T>(file: string): T | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined);
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export interface CompletedReportRun {
	runId: string;
	caseDir: string;
	runSha256: string;
	caseSha256: string;
	meshSha256: string;
	coupledSha256?: string;
}

type SavedSolverResult = { runId?: string; state?: string };

function savedReportFile<T>(file: string): { value: T; sha256: string } {
	if (realpathSync(file) !== file) throw new Error("The saved Case has a linked record.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const status = fstatSync(fd);
		if (!status.isFile() || status.nlink !== 1) throw new Error("The saved Case record is not a regular file.");
		const bytes = readFileSync(fd);
		return { value: JSON.parse(bytes.toString("utf8")) as T, sha256: sha256(bytes) };
	} finally { closeSync(fd); }
}

/** Identifies the saved solver result and Case metadata without starting a calculation. */
export function completedReportRun(runId: string, src: Pick<ReportSources, "projectDir" | "engine">): CompletedReportRun {
	const caseName = /^([A-Za-z0-9_-]{1,128})@[0-9]{1,16}$/.exec(runId)?.[1];
	if (!caseName) throw new ReportBlocked("Use the exact run ID of a completed Case.");
	try {
		const caseDir = join(realpathSync(src.projectDir), "cases", caseName);
		if (realpathSync(caseDir) !== caseDir) throw new Error("The Case is outside this project's saved cases.");
		const records = join(caseDir, ".thermal");
		const run = savedReportFile<SavedSolverResult>(join(records, "run.json"));
		if (run.value?.runId !== runId || run.value.state !== "converged") throw new Error("The saved run ID and converged solver state are required.");
		const meta = savedReportFile<{ coupled?: unknown }>(join(records, "case.json"));
		const mesh = savedReportFile<MeshReport>(join(records, "mesh.json"));
		if (mesh.value?.checkMeshPassed !== true || !Array.isArray(mesh.value.problems) || mesh.value.problems.length > 0) {
			throw new Error("The saved Case needs a passed mesh check.");
		}
		let coupledSha256: string | undefined;
		if (meta.value?.coupled) {
			const coupled = savedReportFile<SavedSolverResult & { stage?: string }>(join(records, "coupled-run.json"));
			if (coupled.value?.runId !== runId || coupled.value.state !== "converged" || coupled.value.stage !== "done") {
				throw new Error("The coupled solver steps must finish and converge.");
			}
			coupledSha256 = coupled.sha256;
		}
		if (realpathSync(src.engine.caseDirOf(runId)) !== caseDir) throw new Error("The solver run belongs to a different Case.");
		return { runId, caseDir, runSha256: run.sha256, caseSha256: meta.sha256, meshSha256: mesh.sha256, coupledSha256 };
	} catch (error) {
		throw new ReportBlocked(`Case ${runId} needs a saved converged and verified run. ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function resultValues(ms: MetricValue[], lang: ReportLanguage): ReportValue[] {
	const counts = new Map<string, number>();
	for (const m of ms) counts.set(m.metric, (counts.get(m.metric) ?? 0) + 1);
	const taken = new Set<string>();
	const sensorsTaken = new Set<string>();
	return ms.filter((m) => Number.isFinite(m.value)).map((m, i) => {
		const label = METRIC_LABELS[m.metric]?.[lang === "zh" ? 1 : 0] ?? m.metric;
		// Sensors are keyed by their own names (probeMetrics writes "<name> at (x, y, z) mm in <region>").
		const sensor = m.metric === "probeTemperature" ? m.where?.match(/^(.*) at \(/)?.[1] : undefined;
		const key = sensor !== undefined ? `probeTemperature.${sensorSlug(sensor, i, sensorsTaken)}` : valueKey(m.metric, m.where, (counts.get(m.metric) ?? 0) > 1, taken);
		return { key, label, value: m.value, unit: m.unit, ...(m.where ? { where: m.where } : {}), group: "result" as const };
	});
}

/**
 * Fixed views of the temperature on the solid surfaces, and for stress runs displacement and von
 * Mises, drawn with Skia (@napi-rs/canvas, a runtime dependency: the app bundle imports it at
 * start; unbundled scripts load it only here). A rendering failure leaves a report without
 * figures and a note, never no report.
 */
export async function renderFigures(bundle: SurfaceBundle, lang: ReportLanguage): Promise<RenderedFigure[]> {
	const { renderSnapshot } = await import("../engine/snapshot.ts");
	const solids = (p: SurfacePatch) => p.regionKind === "solid";
	// 3D: the solid surfaces (the fluid would hide them). 2D: the whole section, where the fluid's
	// thermal boundary layer is what the figure is for.
	const visible = bundle.twoD || !bundle.patches.some(solids) ? () => true : solids;
	const zh = lang === "zh";
	const figures: RenderedFigure[] = [];
	const views = bundle.twoD
		? [{ id: "section", name: zh ? "截面" : "section", azimuth: 0, elevation: 0 }]
		: [
				{ id: "iso", name: zh ? "等轴视图" : "isometric view", azimuth: -50, elevation: 28 },
				{ id: "below", name: zh ? "底面视图" : "view from below", azimuth: -50, elevation: -35 },
			];
	for (const v of views) {
		const title = `${zh ? "温度" : "Temperature"}, °C — ${v.name}`;
		const what = bundle.twoD ? (zh ? "截面上固体和流体的温度" : "Temperature in the section, solid and fluid") : zh ? "固体表面温度" : "Temperature on the solid surfaces";
		figures.push({ id: `temperature-${v.id}`, title, caption: `${what}, ${v.name}.`, png: renderSnapshot(bundle, { width: 1200, height: 800, title, azimuth: v.azimuth, elevation: v.elevation, visible }) });
	}
	for (const f of bundle.fields ?? []) {
		if (!["displacementUm", "vonMisesMPa"].includes(f.id)) continue;
		const title = `${f.label}, ${f.unit}`;
		figures.push({ id: f.id, title, caption: `${f.label}${f.id === "displacementUm" ? (zh ? "，变形已放大" : ", deformation exaggerated") : ""}.`, png: renderSnapshot(bundle, { width: 1200, height: 800, title, field: f.id, deform: "auto", visible }) });
	}
	return figures;
}

function cadSource(spec: SimulationSpec, projectDir: string): ReportData["provenance"]["cad"] {
	if (spec.geometry.kind !== "cad") return undefined;
	const file = resolve(projectDir, spec.geometry.file);
	if (!file.startsWith(resolve(projectDir) + sep)) return { file: spec.geometry.file };
	return { file: spec.geometry.file, ...(existsSync(file) ? { sha256: sha256(readFileSync(file)) } : {}) };
}

/** The data of a run's report, without narrative, and its figures. */
export async function collectRunReport(runId: string, src: ReportSources, opts: { id: string; language: ReportLanguage; title?: string; completed?: boolean; simulation?: boolean }) {
	const lang = opts.language;
	const completed = opts.completed ? completedReportRun(runId, src) : undefined;
	const caseDir = completed?.caseDir ?? src.engine.caseDirOf(runId);
	const meta = readJson<{ spec: SimulationSpec; solver?: string; cores?: number; turbulent?: boolean }>(`${caseDir}/.thermal/case.json`);
	if (!meta) throw new ReportBlocked(`Run ${runId} has no case record.`);
	const spec = meta.spec;
	const status = await src.engine.runStatus(runId);
	if (status.state !== "converged" && status.state !== "stopped") throw new ReportBlocked(`Run ${runId} is ${status.state}; a report needs a finished run.`);
	if (completed && (status.state !== "converged" || status.runId !== runId)) throw new ReportBlocked("The solver status does not match the saved converged and verified run.");
	const checks = await src.engine.verify(runId);
	const failed = checks.filter((c) => c.status === "fail");
	if (failed.length) throw new ReportBlocked(`Checks failed (${failed.map((c) => c.name).join(", ")}); these numbers are not results, so no report is written. Resolve the failures first.`);
	const metrics = await src.engine.metrics(runId, REPORT_METRICS);
	if (completed && (!checks.some(check => check.status === "pass" || check.status === "warning") ||
		!metrics.length || metrics.some(metric => !Number.isFinite(metric.value)))) {
		throw new ReportBlocked("A converged and verified run needs substantive verification checks and finite results.");
	}
	const results = resultValues(metrics, lang);
	const mesh = readJson<MeshReport>(`${caseDir}/.thermal/mesh.json`);
	const goals = spec.goals;
	const evaluation = goals ? evaluateGoals(goals, summarize(metrics) as GoalValues) : undefined;
	const goalValues: ReportValue[] = (goals?.limits ?? []).flatMap((l, i) =>
		(["max", "min"] as const).flatMap((side) => (l[side] === undefined ? [] : [{ key: `goal.limit${i + 1}.${side}`, label: `${l.quantity} ${side === "max" ? "≤" : "≥"}`, value: l[side]!, unit: unitOfQuantity(l.quantity), group: "goal" as const }])),
	);
	const meshValues: ReportValue[] = mesh ? [{ key: "mesh.cells", label: t(lang, "cells"), value: mesh.cells, unit: "", group: "mesh" }] : [];
	const solutionValues: ReportValue[] = [
		{ key: "solution.iterations", label: t(lang, "iterations"), value: status.iteration, unit: "", group: "solution" },
		...(status.elapsedMinutes !== undefined ? [{ key: "solution.minutes", label: t(lang, "runtime"), value: Number(status.elapsedMinutes.toFixed(2)), unit: "min", group: "solution" as const }] : []),
	];
	const readings = src.engine.sensors ? await src.engine.sensors(runId) : [];
	const sensors = sensorSection(readings, results, lang);
	const meshError = opts.simulation ? undefined : meshStudySection(src.projectDir, spec, lang);
	const uncertainty = opts.simulation ? undefined : uncertaintySection(src.projectDir, spec, lang);
	const plan = !opts.simulation && src.taskId ? readRunPlan(caseDir, src.taskId, sha256(JSON.stringify(spec))) : undefined;
	const acceptance = opts.simulation ? undefined : acceptanceSection(src.projectDir, spec, metrics, checks, readings, lang, plan);
	const bundle = src.surfaces ? await src.surfaces(runId).catch(() => undefined) : undefined;
	let figureProblem: string | undefined;
	const figures = bundle ? await renderFigures(bundle, lang).catch((e: Error) => ((figureProblem = e.message), [])) : [];
	// Transient runs: the hottest temperature of each part over time.
	if (spec.physics.time.kind === "transient") {
		const history = maxTemperatureHistory(caseDir, meta as never).filter((h) => h.points.length > 1);
		if (history.length) {
			try {
				const { renderHistory } = await import("./history-figure.ts");
				const title = lang === "zh" ? "各零件最高温度随时间变化，°C" : "Hottest temperature of each part over time, °C";
				figures.unshift({ id: "history", title, caption: lang === "zh" ? "瞬态过程中各零件的最高温度。" : "The hottest temperature in each part during the run.", png: renderHistory(history.map((h) => ({ label: h.region, points: h.points })), title, lang === "zh" ? "时间，s" : "time, s", "°C") });
			} catch (e) {
				figureProblem ??= (e as Error).message;
			}
		}
	}
	const headline = HEADLINE.filter((k) => results.some((r) => r.key === k));
	const data: ReportData = {
		schemaVersion: 1,
		id: opts.id,
		createdAt: new Date().toISOString(),
		language: lang,
		title: opts.title ?? spec.title,
		scope: { kind: "run", runId },
		status: checks.some((c) => c.status === "warning") ? "notes" : "verified",
		provenance: {
			app: src.app,
			solver: meta.solver ?? (existsSync(`${caseDir}/.thermal/coupled-run.json`) ? "openfoam + calculix" : "openfoam"),
			runtimes: src.runtimes.length ? src.runtimes : [...(meta.solver === "calculix" ? [] : [`OpenFOAM ${spec.runtime.version} (ESI)`]), ...(meta.solver === "calculix" || existsSync(`${caseDir}/.thermal/coupled-run.json`) ? ["CalculiX ccx"] : [])],
			specHash: sha256(JSON.stringify(spec)),
			caseFolder: relative(src.projectDir, caseDir),
			runId,
			cad: cadSource(spec, src.projectDir),
			...(src.machine ? { machine: src.machine } : {}),
		},
		...(goals ? { goals: { goals, text: goalsText(goals), evaluation } } : {}),
		setup: describeSetup(spec, lang),
		...(mesh ? { mesh: { cells: mesh.cells, regions: mesh.regions.map((r) => ({ label: r.name, cells: [r.kind, formatNumber(r.cells)] })), checkMeshPassed: mesh.checkMeshPassed, problems: mesh.problems, settings: `${spec.mesh.mesher}, ${spec.mesh.resolution}${spec.mesh.cellSizeMm ? `, ${formatNumber(spec.mesh.cellSizeMm)} mm` : ""}${spec.mesh.layers ? `, ${spec.mesh.layers} layers` : ""}` } } : {}),
		solution: { state: status.state, iterations: status.iteration, ...(meta.cores ? { cores: meta.cores } : {}), ...(status.elapsedMinutes !== undefined ? { minutes: status.elapsedMinutes } : {}), notes: [...(meta.turbulent ? ["k-ω SST"] : []), ...(figureProblem ? [`figures could not be rendered: ${figureProblem}`] : src.surfaces && !bundle ? ["figures could not be rendered: the result surfaces were not available"] : [])] },
		results,
		headline: headline.length ? headline : results.slice(0, 6).map((r) => r.key),
		checks: checks.map(({ name, status, detail }) => ({ name, status, detail })),
		figures: figures.map(({ id, title, caption }) => ({ id, title, caption, file: `figures/${id}.png` })),
		...(sensors.rows.length ? { sensors: { rows: sensors.rows, ...(sensors.rmsKey ? { rmsKey: sensors.rmsKey } : {}) } } : {}),
		...(meshError ? { meshStudy: meshError.section } : {}),
		...(uncertainty ? { uncertainty: uncertainty.section } : {}),
		...(acceptance ? { acceptance: acceptance.section } : {}),
		decisions: src.decisions ?? [],
		narrative: [],
		values: [...results, ...goalValues, ...sensors.values, ...(meshError?.values ?? []), ...(uncertainty?.values ?? []), ...(acceptance?.values ?? []), ...inputValues(spec), ...meshValues, ...solutionValues],
	};
	return { data, figures, completed };
}

/** The run against the project's analysis plan: each target's value, band, margin and verdict; numbers citable. */
export function acceptanceSection(projectDir: string, spec: SimulationSpec, metrics: MetricValue[], checks: Array<Pick<VerificationCheck, "name" | "status">>, readings: ProbeReading[], lang: ReportLanguage, planSnapshot?: AnalysisPlan | null): { section: NonNullable<ReportData["acceptance"]>; values: ReportValue[] } | undefined {
	const found = acceptanceFor(projectDir, spec, metrics, checks, readings, planSnapshot);
	if (!found) return undefined;
	const { plan, acceptance } = found;
	const zh = lang === "zh";
	const values: ReportValue[] = [];
	const rows = acceptance.targets.map((t) => {
		const d = t.unit === "°C" ? "K" : t.unit;
		const target = plan.targets.find((x) => x.quantity === t.quantity)!;
		const requirement = [target.max !== undefined ? `≤ ${formatNumber(target.max)} ${t.unit}` : "", target.min !== undefined ? `≥ ${formatNumber(target.min)} ${t.unit}` : "", t.requiredAccuracy !== undefined ? `± ${formatNumber(Number(t.requiredAccuracy.toPrecision(3)))} ${d}` : ""].filter(Boolean).join(", ");
		const key = (k: string) => `acceptance.${t.quantity}.${k}`;
		if (t.value !== undefined) values.push({ key: key("value"), label: t.label, value: t.value, unit: t.unit, group: "acceptance" });
		if (t.band !== undefined) values.push({ key: key("band"), label: `${t.label}: ${zh ? "不确定带" : "band"} (${t.bandSource})`, value: Number(t.band.toPrecision(3)), unit: d, group: "acceptance" });
		if (t.margin !== undefined) values.push({ key: key("margin"), label: `${t.label}: ${zh ? "裕量" : "margin to the limit"}`, value: Number(t.margin.toPrecision(4)), unit: d, group: "acceptance" });
		return { label: t.label, requirement, ...(t.value !== undefined ? { valueKey: key("value") } : {}), ...(t.band !== undefined ? { bandKey: key("band") } : {}), ...(t.margin !== undefined ? { marginKey: key("margin") } : {}), limit: t.limit, accuracy: t.accuracy, text: t.text };
	});
	return { section: { planVersion: plan.version, question: plan.question, ...(plan.decision ? { decision: plan.decision } : {}), overall: acceptance.overall, reasons: acceptance.reasons, rows }, values };
}

/** Value ± U per target quantity from a finished uncertainty study of the setup; every number citable. */
export function uncertaintySection(projectDir: string, spec: SimulationSpec, lang: ReportLanguage): { section: NonNullable<ReportData["uncertainty"]>; values: ReportValue[] } | undefined {
	const found = uncertaintyFor(projectDir, spec);
	if (!found) return undefined;
	const zh = lang === "zh";
	const values: ReportValue[] = [];
	const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "input";
	const rows = found.result.map((q) => {
		const d = q.unit === "°C" ? "K" : q.unit;
		const valueKey = `uncertainty.${q.quantity}.value`;
		const combinedKey = `uncertainty.${q.quantity}.combined`;
		values.push({ key: valueKey, label: `${q.label} (${zh ? "基准" : "baseline"})`, value: q.value, unit: q.unit, group: "uncertainty" });
		values.push({ key: combinedKey, label: `${q.label}: ${zh ? "合成不确定度" : "combined uncertainty"}`, value: Number(q.combined.toPrecision(3)), unit: d, group: "uncertainty" });
		const parts = q.contributions.map((c) => {
			const key = `uncertainty.${q.quantity}.${slug(c.input)}`;
			values.push({ key, label: `${q.label}: ${c.input}`, value: Number(c.u.toPrecision(3)), unit: d, group: "uncertainty" });
			return { input: c.input, key, asymmetric: Math.abs(c.asymmetry) > 0.2 };
		});
		let meshKey: string | undefined;
		if (q.meshError !== undefined) {
			meshKey = `uncertainty.${q.quantity}.mesh`;
			values.push({ key: meshKey, label: `${q.label}: ${zh ? "网格" : "mesh"}`, value: Number(q.meshError.toPrecision(3)), unit: d, group: "uncertainty" });
		}
		return { label: q.label, valueKey, combinedKey, parts, ...(meshKey ? { meshKey } : {}) };
	});
	return { section: { studyId: found.study.id, inputs: found.study.uncertainty!.inputs.map((i) => ({ label: i.label, low: i.low, high: i.high, reason: i.reason })), rows }, values };
}

/**
 * The mesh error of each target quantity on this run's mesh, from a finished mesh study of the
 * same setup (mesh-study.ts). Temperatures' errors are differences, in K. Every number is citable.
 */
export function meshStudySection(projectDir: string, spec: SimulationSpec, lang: ReportLanguage): { section: NonNullable<ReportData["meshStudy"]>; values: ReportValue[] } | undefined {
	const found = meshStudyFor(projectDir, spec);
	if (!found) return undefined;
	const { result, study } = found;
	const refinement = spec.mesh.refinement ?? 1;
	const byRefinement = result.quantities[0]?.levels.findIndex((l) => Math.abs(l.refinement - refinement) < 1e-6) ?? -1;
	const level = byRefinement >= 0 ? byRefinement : Math.max(0, result.baseLevel);
	const zh = lang === "zh";
	const names = zh ? ["细", "中", "粗"] : ["fine", "medium", "coarse"];
	const values: ReportValue[] = [];
	const rows = result.quantities.map((q) => {
		const delta = q.unit === "°C" ? "K" : q.unit;
		const valueKeys = q.levels.map((l, i) => {
			const key = `mesh.${q.quantity}.${["fine", "medium", "coarse"][i]}`;
			values.push({ key, label: `${q.label}, ${names[i]} (${formatNumber(l.cells)} ${zh ? "单元" : "cells"})`, value: l.value, unit: q.unit, group: "mesh" });
			return key;
		});
		const errorKey = `mesh.${q.quantity}.error`;
		const errorPercentKey = `mesh.${q.quantity}.errorPercent`;
		values.push({ key: errorKey, label: `${q.label}: ${zh ? "网格误差" : "mesh error"}`, value: Number(q.errors[level].toPrecision(3)), unit: delta, group: "mesh" });
		values.push({ key: errorPercentKey, label: `${q.label}: ${zh ? "网格误差" : "mesh error"} (%)`, value: Number(q.errorsPercent[level].toPrecision(3)), unit: "%", group: "mesh" });
		let extrapolatedKey: string | undefined;
		if (q.extrapolated !== undefined) {
			extrapolatedKey = `mesh.${q.quantity}.extrapolated`;
			values.push({ key: extrapolatedKey, label: `${q.label}: ${zh ? "外推值" : "extrapolated"}`, value: Number(q.extrapolated.toPrecision(6)), unit: q.unit, group: "mesh" });
		}
		return { label: q.label, valueKeys, ...(q.order !== undefined ? { order: Number(q.order.toFixed(2)) } : {}), ...(extrapolatedKey ? { extrapolatedKey } : {}), errorKey, errorPercentKey, convergence: q.convergence, note: q.note };
	});
	return { section: { studyId: study.id, ratio: Number(result.ratio.toFixed(3)), cells: result.cells, level, rows }, values };
}

/**
 * The measured-vs-simulated table. The simulated value is the run's probeTemperature result (same
 * key, so the table and the results cannot disagree); measured values, differences (from the
 * rounded simulated value, as printed) and the RMS difference become citable values.
 */
export function sensorSection(readings: ProbeReading[], results: ReportValue[], lang: ReportLanguage): { rows: ReportSensor[]; values: ReportValue[]; rmsKey?: string } {
	const zh = lang === "zh";
	const values: ReportValue[] = [];
	const taken = new Set<string>();
	const diffs: number[] = [];
	const rows = readings.map((r, i): ReportSensor => {
		const id = sensorSlug(r.name, i, taken);
		const where = `${r.name} at (${r.pointMm.join(", ")}) mm in ${r.region}`;
		const sim = r.valueC !== undefined ? results.find((v) => v.key.startsWith("probeTemperature") && v.where === where) : undefined;
		const row: ReportSensor = { name: r.name, pointMm: r.pointMm, ...(r.region ? { region: r.region } : {}), ...(sim ? { simulatedKey: sim.key } : {}), ...(r.uncertaintyK !== undefined ? { uncertaintyK: r.uncertaintyK } : {}), ...(r.method ? { method: r.method } : {}), source: r.source, ...(r.note ? { note: r.note } : {}) };
		if (r.measuredC !== undefined) {
			const measured: ReportValue = { key: `sensor.${id}.measured`, label: `${r.name} ${zh ? "实测" : "measured"}`, value: r.measuredC, unit: "°C", where: `(${r.pointMm.join(", ")}) mm`, group: "measured" };
			values.push(measured);
			row.measuredKey = measured.key;
			if (sim) {
				const d = Number((sim.value - r.measuredC).toPrecision(6));
				diffs.push(d);
				values.push({ key: `sensor.${id}.difference`, label: `${r.name} ${zh ? "仿真 − 实测" : "simulated − measured"}`, value: d, unit: "K", group: "measured" });
				row.differenceKey = `sensor.${id}.difference`;
				if (r.uncertaintyK !== undefined) row.within = Math.abs(d) <= r.uncertaintyK;
			}
		}
		return row;
	});
	let rmsKey: string | undefined;
	if (diffs.length) {
		rmsKey = "sensor.rms";
		values.push({ key: rmsKey, label: zh ? `${diffs.length} 个传感器的均方根偏差` : `RMS difference over ${diffs.length} sensor(s)`, value: Number(Math.sqrt(diffs.reduce((s, d) => s + d * d, 0) / diffs.length).toPrecision(5)), unit: "K", group: "measured" });
	}
	return { rows, values, ...(rmsKey ? { rmsKey } : {}) };
}

/** The unit a goal quantity is reported in. */
function unitOfQuantity(q: string): string {
	return ({ maxSurfaceC: "°C", avgSurfaceC: "°C", maxTemperatureC: "°C", spreadK: "K", coolantRiseK: "K", pressureDropPa: "Pa", rJaKW: "K/W", rJcKW: "K/W", rTimKmm2W: "K·mm²/W", warpageUm: "µm", residualWarpageUm: "µm", maxVonMisesMPa: "MPa", plasticStrainPct: "%" } as Record<string, string>)[q] ?? "";
}

/** A study's report: its table, goals, chart and search report, with the setup and figures of its best verified run. */
export async function collectStudyReport(study: Study, src: ReportSources, opts: { id: string; language: ReportLanguage; chartHtml?: string; completed?: boolean }) {
	const lang = opts.language;
	if (opts.completed && study.state !== "finished" && study.state !== "stopped") throw new ReportBlocked(`Study ${study.id} is still running.`);
	const verified = study.variants.filter((v) => v.verified && v.runId);
	if (!verified.length) throw new ReportBlocked(`Study ${study.id} has no verified run yet.`);
	const goals = study.goals;
	const objective = goals?.objective.quantity;
	const pick = goals && objective
		? verified.filter((v) => evaluateGoals(goals, v.summary as GoalValues).feasible).sort((a, b) => ((a.summary as Record<string, number>)[objective] - (b.summary as Record<string, number>)[objective]) * (goals.objective.sense === "minimize" ? 1 : -1))[0] ?? verified[0]
		: verified[0];
	// A mesh study is reported on the setup's own mesh (refinement 1).
	// A calibration on its best-fitting run (its sensor table is the measured-vs-simulated result).
	const shown = study.uncertainty ? verified.find((v) => v.label === "baseline") ?? pick : study.meshStudy ? verified.find((v) => Math.abs(Number(v.changes.find((c) => c.path === "/mesh/refinement")?.value ?? 1) - 1) < 1e-9) ?? pick : study.calibration ? bestCalibrationRun(study) ?? pick : pick;
	const base = await collectRunReport(shown.runId!, src, { id: opts.id, language: lang, title: study.title, completed: opts.completed });
	const columns = studyColumns(study);
	const values: ReportValue[] = [];
	const rows = study.variants.map((v, i) => {
		const s = (v.summary ?? {}) as Record<string, number | undefined>;
		const cells = columns.map((c) => {
			const x = s[c.key];
			if (x !== undefined) values.push({ key: `study.${i + 1}.${c.key}`, label: `${v.label}: ${c.label}`, value: x, unit: c.label.match(/(°C|K·mm²\/W|K\/W|W\/m²K|Pa|K|µm|MPa|%)$/)?.[1] ?? "", group: "study" });
			return x === undefined ? "–" : formatNumber(x);
		});
		// What the variant changed is citable too (e.g. each TIM conductivity of the study).
		for (const change of v.changes) {
			const field = change.path.split("/").at(-1) ?? "";
			const unit = unitOfField(field);
			if (typeof change.value === "number" && unit) values.push({ key: `study.${i + 1}.input.${field}`, label: `${v.label}: ${change.path}`, value: change.value, unit, group: "study" });
		}
		const judged = goals && v.summary ? evaluateGoals(goals, v.summary as GoalValues).feasible : undefined;
		const state = v.verified ? (v.warnings?.length ? t(lang, "statusNotes") : t(lang, "statusVerified")) : v.state === "converged" || v.state === "stopped" ? t(lang, "failed") : v.state;
		return { label: `${i + 1}. ${v.label}${v === pick ? " ★" : ""}`, cells: [...cells, ...(goals ? [judged === true ? t(lang, "met") : judged === false ? t(lang, "missed") : "–"] : []), state] };
	});
	const data: ReportData = {
		...base.data,
		scope: { kind: "study", studyId: study.id },
		study: {
			title: study.title,
			columns: [...columns.map((c) => c.label), ...(goals ? [t(lang, "goals")] : []), t(lang, "status")],
			rows,
			...(opts.chartHtml ? { chartHtml: opts.chartHtml } : {}),
			lines: goals && study.optimization ? optimizationReport(goals, study) : study.calibration ? calibrationText(study) : study.uncertainty ? uncertaintyText(study) : study.rve ? rveText(study.rve, study.rve.kMatrix, study.rve.kFiller) : [],
		},
		values: [...base.data.values, ...values],
	};
	return { ...base, data };
}
