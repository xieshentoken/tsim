/**
 * Benchmarks: complete runs against reference values (scripts/bench/cases.ts).
 *
 *   node scripts/bench.ts                fast cases
 *   node scripts/bench.ts --all          fast and slow cases
 *   node scripts/bench.ts --only a,b     these cases
 *
 * Runs in <home>/projects/bench (never the working directory). Writes
 * <home>/data/bench/<time>.json and latest.md. Exit code 1 when a case fails; a case whose
 * runtime (OpenFOAM, gmsh, CalculiX) is not installed is skipped and says so.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import type { MetricValue, VerificationCheck } from "../src/engine/types.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { CASES, type BenchCase, type Expectation } from "./bench/cases.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";
import { readFileSync } from "node:fs";
import { formatValue } from "../src/report/model.ts";
import { REPORT_METRICS } from "../src/report/collect.ts";
import { acceptanceFor } from "../src/workflow/acceptance.ts";
import type { AnalysisPlan } from "../src/workflow/analysis-plan.ts";
import { ReportService } from "../src/report/service.ts";
import { StudyRunner } from "../src/engine/study.ts";
import { studyColumns } from "../src/engine/study-columns.ts";
import { criteriaText, selectFaces } from "../src/engine/cad/face-groups.ts";
import { inputRange, uncertaintyResult, uncertaintyText, uncertaintyVariants } from "../src/engine/uncertainty.ts";
import { Value } from "typebox/value";
import { rveMaterial, rveText, twoPhaseBounds, type RveInfo } from "../src/engine/rve.ts";
import { rvePlanner, rveSpec } from "../src/agent/rve-tools.ts";
import { calibrationPlanner, calibrationResult, calibrationText, rmsOf, sensorResiduals } from "../src/engine/calibrate.ts";
import { DEFAULT_RATIO, meshDims, meshStudyFor, meshStudyKey, meshStudyLevels, meshStudyText, referenceTemperatureC } from "../src/engine/mesh-study.ts";

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1]?.split(",") ?? [] : undefined;
const all = args.includes("--all");
const selected = CASES.filter((c) => (only ? only.includes(c.id) : all || c.speed === "fast"));
if (only) for (const id of only) if (!CASES.some((c) => c.id === id)) throw new Error(`Unknown case '${id}'. Cases: ${CASES.map((c) => c.id).join(", ")}`);

const projectDir = join(home.projects, "bench");
mkdirSync(join(projectDir, "cad"), { recursive: true });
const runtime = findRuntime(home);
const ccx = findCalculix(home);
const geometry = findGeometryWorker(home);
const available = { openfoam: !!runtime, calculix: !!ccx, gmsh: !!geometry };
const openfoam = runtime && new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0, calibrate: false });
const engine = openfoam && new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: ccx, timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const calculixOnly = !runtime && ccx ? new CalculixEngine({ projectDir, runtime: ccx, timing: async () => ({ source: "typical" }) as never, machine: () => ({}) as never }) : undefined;

const METRICS = REPORT_METRICS;
const reports = engine && new ReportService({ engine, runtime, projectDir, app: "ThermalSim benchmark" });

interface ValueResult { label: string; value?: number; unit?: string; expected: number; bound?: string; difference?: number; ok: boolean; source: string; note: string }
interface CaseResult {
	id: string;
	title: string;
	status: "pass" | "fail" | "skip";
	reason?: string;
	seconds: { mesh?: number; solve?: number; total: number };
	cells?: number;
	iterations?: number;
	checks: Array<Pick<VerificationCheck, "name" | "status">>;
	values: ValueResult[];
	/** The report written for the run, and whether its numbers match the engine's. */
	report?: { id: string; figures: number; values: number; problems: string[] };
	/** Lines from the case's own checks (afterRun). */
	notes?: string[];
}

const round = (x: number, digits = 5) => Number(x.toPrecision(digits));

function judge(e: Expectation, ms: MetricValue[]): ValueResult {
	const m = ms.find((x) => x.metric === e.metric && (!e.where || e.where.test(x.where ?? "")) && (!e.unit || x.unit === e.unit));
	const base = { label: e.label, expected: e.value, source: e.source, note: e.note, ...(e.bound ? { bound: e.bound } : {}) };
	if (!m) return { ...base, ok: false };
	const difference = m.value - e.value;
	const ok = e.bound === "upper" ? m.value <= e.value : e.bound === "lower" ? m.value >= e.value : (e.tolerance.abs !== undefined && Math.abs(difference) <= e.tolerance.abs) || (e.tolerance.rel !== undefined && Math.abs(difference) <= e.tolerance.rel * Math.abs(e.value));
	return { ...base, value: m.value, unit: m.unit, difference: round(difference, 4), ok };
}

function prepareCad(files: string[]): void {
	if (files.every((f) => existsSync(join(projectDir, "cad", f)))) return;
	execFileSync("bash", ["-c", syntheticStepCommand(geometry!.envScript, join(projectDir, "cad"))]);
	const missing = files.filter((f) => !existsSync(join(projectDir, "cad", f)));
	if (missing.length) throw new Error(`The synthetic STEP generator did not write ${missing.join(", ")}.`);
}

async function runCase(c: BenchCase): Promise<CaseResult> {
	const t0 = Date.now();
	const result: CaseResult = { id: c.id, title: c.title, status: "pass", seconds: { total: 0 }, checks: [], values: [] };
	const done = (status: CaseResult["status"], reason?: string) => ({ ...result, status, ...(reason ? { reason } : {}), seconds: { ...result.seconds, total: round((Date.now() - t0) / 1000, 3) } });
	const missing = c.needs.filter((n) => !available[n]);
	if (missing.length) return done("skip", `${missing.join(", ")} not installed in ${home.root}/runtime (scripts/setup/setup-runtime.sh)`);
	const runner = engine ?? calculixOnly!;
	try {
		if (c.cad) prepareCad(c.cad);
		let spec = c.spec();
		if (c.prepare) {
			const p = await c.prepare({ openfoam: openfoam!, projectDir }, spec);
			result.notes = [...(result.notes ?? []), ...p.lines];
			if (p.problems.length) return done("fail", p.problems.join("; "));
			spec = p.spec;
		}
		for (const fg of c.faceGroups ?? []) {
			const listed = await openfoam!.listFaces(fg.file);
			const faces = selectFaces(listed.faces, fg.criteria);
			if (faces.length !== fg.expectCount) return done("fail", `face group ${fg.id}: ${faces.length} faces match, expected ${fg.expectCount}`);
			const { evidence, evidenceSha256 } = openfoam!.faceGroups().save({ name: fg.id, by: "agent", how: criteriaText(fg.criteria), file: fg.file, fileSha256: listed.fileSha256, faces });
			const g = spec.geometry as { faceGroups?: Array<{ id: string; evidenceId: string; evidenceSha256: string }> };
			g.faceGroups = [...(g.faceGroups ?? []).filter((x) => x.id !== fg.id), { id: fg.id, evidenceId: evidence.evidenceId, evidenceSha256 }];
		}
		const errors = validateSpec(spec).filter((i) => i.level === "error");
		if (errors.length) return done("fail", `invalid spec: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
		if (c.study) return await runStudy(c, spec, result, done);
		if (c.meshStudy) return await runMeshStudy(c, spec, result, done);
		if (c.calibration) return await runCalibration(c, spec, result, done);
		if (c.rve) return await runRve(c, result, done);
		if (c.uncertainty) return await runUncertainty(c, spec, result, done);
		if (c.refuses) {
			const message = await runner.generateCase(spec).then(() => "", (e: Error) => e.message);
			return c.refuses.test(message) ? done("pass", `refused: ${message}`) : done("fail", `expected a refusal matching ${c.refuses}, got ${message ? `'${message}'` : "a generated case"}`);
		}
		const { caseDir } = await runner.generateCase(spec);
		const tm = Date.now();
		const mesh = await runner.mesh(caseDir);
		result.seconds.mesh = round((Date.now() - tm) / 1000, 3);
		result.cells = mesh.cells;
		if (!mesh.checkMeshPassed) return done("fail", `checkMesh: ${mesh.problems.join("; ")}`);
		const ts = Date.now();
		const runId = await runner.startRun(caseDir);
		const status = await (runner as Engines).waitForRun(runId);
		result.seconds.solve = round((Date.now() - ts) / 1000, 3);
		result.iterations = status.iteration;
		if (status.state !== "converged" && status.state !== "stopped") return done("fail", `solver ${status.state}: ${status.logTail.slice(-3).join(" | ")}`);
		if (c.sensorsAfter) await runner.readSensors!(runId, c.sensorsAfter);
		const checks = await runner.verify(runId);
		result.checks = checks.map(({ name, status }) => ({ name, status }));
		const ms = await runner.metrics(runId, METRICS);
		result.values = c.expect.map((e) => judge(e, ms));
		const extra = c.afterRun ? await c.afterRun({ openfoam: openfoam!, runId, spec, projectDir }) : undefined;
		if (extra) result.notes = [...(result.notes ?? []), ...extra.lines];
		const acceptanceProblems: string[] = [];
		for (const [i, a] of (c.acceptance ?? []).entries()) {
			const readings = runner.sensors ? await runner.sensors(runId).catch(() => []) : [];
			const v = acceptanceFor(projectDir, spec, ms, checks, readings, { ...a.plan, version: i + 1, createdAt: new Date().toISOString(), agreedWithUser: true } as AnalysisPlan)!.acceptance;
			result.notes = [...(result.notes ?? []), `plan "${a.plan.question}": ${v.overall.toUpperCase()}; ${v.targets.map((t) => t.text).join(" ")}`];
			if (v.overall !== a.overall) acceptanceProblems.push(`plan "${a.plan.question}": ${v.overall}, expected ${a.overall}`);
			if (a.missing && !a.missing.test(v.missing.join(" "))) acceptanceProblems.push(`plan "${a.plan.question}": missing evidence ${JSON.stringify(v.missing)} does not match ${a.missing}`);
			if (a.margin) {
				const t = v.targets.find((x) => x.quantity === a.margin!.quantity);
				if (t?.margin === undefined || Math.abs(t.margin - a.margin.value) > a.margin.tolerance) acceptanceProblems.push(`plan "${a.plan.question}": margin ${t?.margin} vs ${a.margin.value}`);
			}
		}
		const problems = [
			...(extra?.problems ?? []),
			...acceptanceProblems,
			...checks.filter((x) => x.status === "fail").map((x) => `check failed: ${x.name}: ${x.detail}`),
			...(c.mustPass ?? []).filter((n) => checks.find((x) => x.name === n)?.status !== "pass").map((n) => `check not passed: ${n} (${checks.find((x) => x.name === n)?.status ?? "missing"})`),
			...result.values.filter((v) => !v.ok).map((v) => `${v.label}: ${v.value ?? "not reported"} vs ${v.bound ? `${v.bound} bound ` : ""}${v.expected}`),
		];
		if (!problems.length && reports) {
			result.report = await reportFor(runId, c, ms);
			problems.push(...result.report.problems.map((p) => `report: ${p}`));
		}
		return problems.length ? done("fail", problems.join("; ")) : done("pass");
	} catch (e) {
		return done("fail", (e as Error).message.split("\n")[0]);
	}
}

/**
 * A report for the run, with a narrative citing one value by key and one as a rounded literal; then
 * the report's numbers against the engine's: every metric in report.json with the identical value,
 * every value printed in the HTML exactly as formatted, and figures rendered.
 */
async function reportFor(runId: string, c: BenchCase, ms: MetricValue[]) {
	const draft = await reports!.draft({ runId });
	const first = draft.values.find((v) => v.key === draft.headline[0]) ?? draft.results[0];
	const literal = first ? `${Number(first.value.toFixed(1))} ${first.unit}` : "";
	const { entry, data } = await reports!.generate({ runId }, { summary: `Benchmark ${c.id}: ${first ? `{{${first.key}}}, about ${literal}.` : "no values."}` }, "en", `Benchmark ${c.id}`);
	const html = readFileSync(entry.html, "utf8");
	const problems: string[] = [];
	for (const m of ms) {
		const hit = data.results.find((v) => v.value === m.value && v.unit === m.unit && (v.where ?? "") === (m.where ?? ""));
		if (!hit) problems.push(`${m.metric} ${m.value} ${m.unit} (${m.where ?? ""}) is missing from the report data`);
		else if (!html.includes(`data-key="${hit.key}">${formatValue(hit).replace(/&/g, "&amp;")}<`)) problems.push(`${hit.key} is not printed as ${formatValue(hit)}`);
	}
	if (!data.figures.length) problems.push("no figures");
	if (!data.narrative.length) problems.push("no narrative");
	return { id: entry.id, figures: data.figures.length, values: data.values.length, problems };
}

/** A study through the study runner, each variant against its reference, then its report against the table. */
async function runStudy(c: BenchCase, spec: ReturnType<BenchCase["spec"]>, result: CaseResult, done: (s: CaseResult["status"], reason?: string) => CaseResult): Promise<CaseResult> {
	const runner = new StudyRunner(engine!, projectDir);
	const study = await runner.wait(runner.start(c.title, { ...spec, goals: c.study!.goals }, c.study!.variants, { goals: c.study!.goals }).id);
	const problems: string[] = [];
	for (const v of study.variants) if (!v.verified) problems.push(`${v.label}: ${v.state}${v.failedChecks?.length ? `, ${v.failedChecks.join("; ")}` : v.message ? `, ${v.message}` : ""}`);
	for (const e of c.study!.expect) {
		const v = study.variants.find((x) => x.label === e.variant);
		const value = (v?.summary as Record<string, number | undefined> | undefined)?.[e.quantity];
		const ok = value !== undefined && Math.abs(value - e.value) <= e.tolerance;
		result.values.push({ label: `${e.variant}: ${e.quantity}`, value, unit: "°C", expected: e.value, ok, source: e.source, note: e.note });
		if (!ok) problems.push(`${e.variant} ${e.quantity} ${value} vs ${e.value}`);
	}
	if (!problems.length && reports) {
		const studyReports = new ReportService({ engine: engine!, runtime, projectDir, app: "ThermalSim benchmark", studies: runner });
		const { entry, data } = await studyReports.generate({ studyId: study.id }, { summary: "Benchmark study report." }, "en", c.title);
		const html = readFileSync(entry.html, "utf8");
		const reportProblems: string[] = [];
		// The columns the study table shows (it leaves out Tj where it repeats the surface maximum).
		const shown = studyColumns(study).map((col) => col.key);
		study.variants.forEach((v, i) => {
			for (const key of shown) {
				const x = (v.summary as Record<string, number | undefined> | undefined)?.[key];
				if (x === undefined) continue;
				const hit = data.values.find((r) => r.key === `study.${i + 1}.${key}`);
				if (!hit || hit.value !== x) reportProblems.push(`${v.label} ${key} ${x} is ${hit ? hit.value : "missing"} in the report`);
			}
		});
		const judged = data.study?.rows.map((r) => r.cells.at(-2));
		if (JSON.stringify(judged) !== JSON.stringify(study.variants.map((v) => ((v.summary?.maxSurfaceC ?? Infinity) <= 55 ? "met" : "missed")))) reportProblems.push(`goal column ${JSON.stringify(judged)}`);
		if (!html.includes("<table class=\"study\">")) reportProblems.push("no study table in the HTML");
		result.report = { id: entry.id, figures: data.figures.length, values: data.values.length, problems: reportProblems };
		problems.push(...reportProblems.map((p) => `report: ${p}`));
	}
	return problems.length ? done("fail", problems.join("; ")) : done("pass");
}

/**
 * A mesh-independence study through the study runner and the mesh_study plan, then: the order and
 * extrapolated value of the case's quantities, the Mesh resolution check of the setup's run, and
 * its report, which must state every quantity's mesh error and accept a narrative citing one.
 */
async function runMeshStudy(c: BenchCase, spec: ReturnType<BenchCase["spec"]>, result: CaseResult, done: (s: CaseResult["status"], reason?: string) => CaseResult): Promise<CaseResult> {
	const runner = new StudyRunner(engine!, projectDir);
	const estimate = await engine!.estimateResources(spec);
	const plan = meshStudyLevels(estimate.cells, spec.mesh.maxCells, DEFAULT_RATIO, meshDims(spec));
	const variants = plan.levels.map((f) => ({ label: `refinement ${f.toFixed(3)}`, changes: [{ path: "/mesh/refinement", value: Number(f.toFixed(6)) }] }));
	const study = await runner.wait(runner.start(c.title, spec, variants, { meshStudy: { ratio: plan.ratio, levels: plan.levels, referenceC: referenceTemperatureC(spec), note: plan.note, baseSpecHash: meshStudyKey(spec), dims: meshDims(spec) } }).id);
	const problems: string[] = [];
	for (const v of study.variants) if (!v.verified) problems.push(`${v.label}: ${v.state}${v.failedChecks?.length ? `, ${v.failedChecks.join("; ")}` : v.message ? `, ${v.message}` : ""}`);
	if (problems.length) return done("fail", problems.join("; "));
	const found = meshStudyFor(projectDir, spec);
	if (!found) return done("fail", "the finished mesh study is not found for its setup");
	result.notes = meshStudyText(found.result);
	for (const e of c.meshStudy!.expect) {
		const q = found.result.quantities.find((x) => x.quantity === e.quantity);
		const ok = !!q && q.convergence === e.convergence && (e.orderRange ? q.order !== undefined && q.order >= e.orderRange[0] && q.order <= e.orderRange[1] : true) && (e.extrapolated ? Math.abs(q.extrapolated! - e.extrapolated.value) <= e.extrapolated.tolerance : true);
		result.values.push({ label: `${e.quantity}: ${q?.convergence ?? "missing"}${q?.order !== undefined ? `, order ${q.order.toFixed(2)}` : ""}`, value: q?.extrapolated, unit: q?.unit, expected: e.extrapolated?.value ?? NaN, ok, source: e.extrapolated?.source ?? "recorded", note: e.note });
		if (!ok) problems.push(`${e.quantity}: ${q ? `${q.convergence}, order ${q.order}, extrapolated ${q.extrapolated}` : "missing"}`);
	}
	const baseRun = study.variants.find((v) => Math.abs(Number(v.changes[0].value) - 1) < 1e-9)!;
	const check = (await engine!.verify(baseRun.runId!)).find((x) => x.name === "Mesh resolution");
	if (!check || !check.detail.includes(study.id)) problems.push(`the Mesh resolution check does not use the study: ${check?.detail.slice(0, 120)}`);
	if (reports) {
		const draft = await reports.draft({ runId: baseRun.runId! });
		const key = draft.values.find((v) => v.key.startsWith("mesh.") && v.key.endsWith(".error"))?.key;
		const { entry, data } = await reports.generate({ runId: baseRun.runId! }, { summary: `Benchmark ${c.id}: mesh error {{${key}}}.` }, "en", `Benchmark ${c.id}`);
		const html = readFileSync(entry.html, "utf8");
		const reportProblems: string[] = [];
		if (!data.meshStudy || data.meshStudy.rows.length !== found.result.quantities.length) reportProblems.push("no mesh-independence section");
		for (const q of found.result.quantities) if (!html.includes(`data-key="mesh.${q.quantity}.error"`)) reportProblems.push(`mesh error of ${q.quantity} not printed`);
		result.report = { id: entry.id, figures: data.figures.length, values: data.values.length, problems: reportProblems };
		problems.push(...reportProblems.map((p) => `report: ${p}`));
	}
	return problems.length ? done("fail", problems.join("; ")) : done("pass");
}

/** A calibration through the adaptive study and its planner: the recovered value, then the study's report with the measured-vs-simulated table. */
async function runCalibration(c: BenchCase, spec: ReturnType<BenchCase["spec"]>, result: CaseResult, done: (s: CaseResult["status"], reason?: string) => CaseResult): Promise<CaseResult> {
	const k = c.calibration!;
	const probes = (spec.outputs.probes ?? []).filter((p) => p.measuredC !== undefined);
	const runner = new StudyRunner(engine!, projectDir);
	const info = { name: k.name, path: k.path, min: k.min, max: k.max, unit: "", budgetRuns: k.budgetRuns, status: "", probes };
	const study = await runner.wait(runner.startAdaptive(c.title, spec, calibrationPlanner(k.name, k.path, k.min, k.max, k.budgetRuns, probes), { calibration: info }).id);
	result.notes = calibrationText(study);
	const points = study.variants.filter((v) => v.verified).map((v) => ({ x: Number(v.changes[0].value), rms: rmsOf(sensorResiduals(v.metrics, probes)) }));
	const r = calibrationResult(points, probes.map((p) => p.uncertaintyK ?? 0));
	const value = r.estimate ?? r.best.x;
	const ok = Math.abs(value - k.expected) <= k.tolerance.rel * k.expected;
	result.values.push({ label: `calibrated ${k.name} (${points.length} runs)`, value, unit: "", expected: k.expected, ok, source: "analytic", note: k.note });
	const problems = ok ? [] : [`calibrated ${value} vs ${k.expected}`];
	if (reports && ok) {
		const studyReports = new ReportService({ engine: engine!, runtime, projectDir, app: "ThermalSim benchmark", studies: runner });
		const { entry, data } = await studyReports.generate({ studyId: study.id }, { summary: "Benchmark calibration report." }, "en", c.title);
		const reportProblems: string[] = [];
		if (!data.sensors?.rows.every((row) => row.within)) reportProblems.push(`sensors not all within their uncertainty at the best run: ${JSON.stringify(data.sensors?.rows.map((x) => x.within))}`);
		if (!data.study?.lines.some((l) => l.startsWith("Calibration of"))) reportProblems.push("no calibration lines in the study section");
		result.report = { id: entry.id, figures: data.figures.length, values: data.values.length, problems: reportProblems };
		problems.push(...reportProblems.map((p) => `report: ${p}`));
	}
	return problems.length ? done("fail", problems.join("; ")) : done("pass");
}

/** An RVE study through the generator and the rve_study planner: every direction inside the Hashin–Shtrikman bounds, and the material it would save. */
async function runRve(c: BenchCase, result: CaseResult, done: (s: CaseResult["status"], reason?: string) => CaseResult): Promise<CaseResult> {
	const r = c.rve!;
	const sizeMm = r.sizeInDiameters * r.diameterMm;
	const g = await engine!.generateRve(`bench-${c.id}`, { sizeMm, radiusMm: r.diameterMm / 2, volumeFraction: r.volumeFraction, seed: r.seed });
	const matrixCad = [...(await engine!.inspectGeometry(g.file)).bodies].sort((a, b) => b.volumeMm3 - a.volumeMm3)[0].cadName;
	const base = rveSpec(g.file, matrixCad, r.matrix, r.filler, "coarse");
	const km = (r.matrix.conductivity as { wPerMK: number }).wPerMK;
	const kf = (r.filler.conductivity as { wPerMK: number }).wPerMK;
	const info: RveInfo = { file: g.file, sizeMm, diameterMm: r.diameterMm, volumeFraction: g.volumeFraction, particles: g.particles, deltaTK: 1, directions: ["x", "y", "z"], matrix: r.matrix.name, filler: r.filler.name, kMatrix: km, kFiller: kf, results: [] };
	const runner = new StudyRunner(engine!, projectDir);
	const study = await runner.wait(runner.startAdaptive(c.title, base, rvePlanner(engine!, info, base, g.fillerOnFaces ?? {}) as never, { rve: info }).id);
	result.notes = rveText(info, km, kf);
	const b = twoPhaseBounds(km, kf, g.volumeFraction);
	const problems: string[] = [];
	for (const v of study.variants) if (!v.verified) problems.push(`${v.label}: ${v.state} ${v.failedChecks?.join("; ") ?? v.message ?? ""}`);
	if (info.results.length !== 3) problems.push(`${info.results.length} of 3 directions computed`);
	for (const d of info.results) {
		const ok = d.kWPerMK >= b.hsLower && d.kWPerMK <= b.hsUpper;
		result.values.push({ label: `k along ${d.axis}`, value: d.kWPerMK, unit: "W/(m·K)", expected: b.hsLower, bound: "lower", ok, source: "analytic", note: `Hashin–Shtrikman ${b.hsLower.toFixed(4)}–${b.hsUpper.toFixed(3)}` });
		if (!ok) problems.push(`k along ${d.axis} ${d.kWPerMK} outside ${b.hsLower}–${b.hsUpper}`);
	}
	if (info.results.length === 3) {
		const mat = rveMaterial(info, r.matrix, r.filler, "bench RVE", info.results[0].runId);
		const mean = info.results.reduce((s2, d) => s2 + d.kWPerMK, 0) / 3;
		const k = (mat.conductivity as { wPerMK: number }).wPerMK;
		result.notes.push(`Saved as: isotropic ${k} W/(m·K), ρ ${mat.densityKgPerM3}, cp ${mat.specificHeatJPerKgK}, source ${mat.source.kind}`);
		if (mat.source.kind !== "rveResult" || Math.abs(k - mean) > 1e-3 * mean || !(k >= b.hsLower && k <= b.hsUpper)) problems.push("the saved material is not the RVE mean within the bounds");
	}
	return problems.length ? done("fail", problems.join("; ")) : done("pass");
}

/** An uncertainty study: each input's contribution and the combined range against the exact values, then the baseline's report. */
async function runUncertainty(c: BenchCase, spec: ReturnType<BenchCase["spec"]>, result: CaseResult, done: (s: CaseResult["status"], reason?: string) => CaseResult): Promise<CaseResult> {
	const u = c.uncertainty!;
	const inputs = u.inputs.map((i) => {
		const value = Value.Pointer.Get(spec, i.path) as number;
		return { ...i, value, ...inputRange(value, i) };
	});
	const info = { inputs, baseSpecHash: meshStudyKey(spec) };
	const runner = new StudyRunner(engine!, projectDir);
	const study = await runner.wait(runner.start(c.title, spec, uncertaintyVariants(info), { uncertainty: info }).id);
	result.notes = uncertaintyText(study);
	const problems: string[] = [];
	for (const v of study.variants) if (!v.verified) problems.push(`${v.label}: ${v.state}`);
	const q = uncertaintyResult(study).find((x) => x.quantity === u.quantity);
	if (!q) return done("fail", `no ${u.quantity}: ${problems.join("; ")}`);
	for (const [input, exact] of Object.entries(u.expected)) {
		const got = q.contributions.find((x) => x.input === input)?.u;
		const ok = got !== undefined && Math.abs(got - exact) <= u.tolerance;
		result.values.push({ label: `${u.quantity}: ${input}`, value: got, unit: "K", expected: exact, ok, source: "analytic", note: "central difference of the exact 1D solution" });
		if (!ok) problems.push(`${input}: ${got} vs ${exact}`);
	}
	const okC = Math.abs(q.combined - u.combined) <= u.tolerance;
	result.values.push({ label: `${u.quantity}: combined`, value: q.combined, unit: "K", expected: u.combined, ok: okC, source: "analytic", note: "root sum of squares" });
	if (!okC) problems.push(`combined ${q.combined} vs ${u.combined}`);
	if (reports && !problems.length) {
		const base = study.variants.find((v) => v.label === "baseline")!;
		const { entry, data } = await reports.generate({ runId: base.runId! }, { summary: `Benchmark ${c.id}: ± {{uncertainty.${u.quantity}.combined}}.` }, "en", `Benchmark ${c.id}`);
		const html = readFileSync(entry.html, "utf8");
		const reportProblems = [...(data.uncertainty ? [] : ["no uncertainty section"]), ...(html.includes(`data-key="uncertainty.${u.quantity}.combined"`) ? [] : ["combined range not printed"])];
		result.report = { id: entry.id, figures: data.figures.length, values: data.values.length, problems: reportProblems };
		problems.push(...reportProblems.map((p) => `report: ${p}`));
	}
	return problems.length ? done("fail", problems.join("; ")) : done("pass");
}

const started = new Date();
const results: CaseResult[] = [];
console.log(`ThermalSim benchmarks: ${selected.map((c) => c.id).join(", ")}\nhome ${home.root}; runtimes: ${Object.entries(available).map(([k, v]) => `${k} ${v ? "yes" : "no"}`).join(", ")}\n`);
for (const c of selected) {
	process.stdout.write(`${c.id.padEnd(18)} `);
	const r = await runCase(c);
	results.push(r);
	console.log(`${r.status.toUpperCase().padEnd(5)} ${String(r.seconds.total).padStart(7)} s${r.cells ? `  ${r.cells} cells` : ""}${r.reason ? `  ${r.reason}` : ""}`);
	for (const v of r.values) console.log(`${"".padEnd(24)}${v.ok ? "ok  " : "MISS"} ${v.label}: ${v.value !== undefined ? round(v.value) : "—"} ${v.unit ?? ""} (${v.bound ? `${v.bound} bound` : "reference"} ${round(v.expected)}, ${v.source})`);
	for (const line of r.notes ?? []) console.log(`${"".padEnd(24)}     ${line}`);
	if (r.report) console.log(`${"".padEnd(24)}${r.report.problems.length ? "MISS" : "ok  "} report ${r.report.id}: ${r.report.figures} figures, ${r.report.values} citable values${r.report.problems.length ? `; ${r.report.problems.join("; ")}` : ", numbers match the engine's"}`);
}

const outDir = join(home.data, "bench");
mkdirSync(outDir, { recursive: true });
const record = { schemaVersion: 1, started: started.toISOString(), finished: new Date().toISOString(), home: home.root, runtimes: available, results };
const stamp = started.toISOString().replace(/[:.]/g, "-");
writeFileSync(join(outDir, `${stamp}.json`), JSON.stringify(record, null, 2));
const md = [
	`# Benchmarks ${started.toISOString()}`,
	"",
	"| Case | Status | Time (s) | Cells | Values |",
	"|---|---|---|---|---|",
	...results.map((r) => `| ${r.id} | ${r.status}${r.reason && r.status !== "pass" ? `: ${r.reason}` : ""} | ${r.seconds.total} | ${r.cells ?? ""} | ${r.values.map((v) => `${v.label} ${v.value !== undefined ? round(v.value) : "—"} vs ${round(v.expected)} (${v.source}) ${v.ok ? "✓" : "✗"}`).join("; ")}${r.report ? `; report ${r.report.id} ${r.report.problems.length ? "✗" : "✓"}` : ""} |`),
	"",
].join("\n");
writeFileSync(join(outDir, "latest.md"), md);
const failed = results.filter((r) => r.status === "fail");
console.log(`\n${results.filter((r) => r.status === "pass").length} passed, ${failed.length} failed, ${results.filter((r) => r.status === "skip").length} skipped. Record: ${join(outDir, `${stamp}.json`)}`);
process.exit(failed.length ? 1 : 0);
