/**
 * Reports for the agent tools and the app: a draft (the citable values, no figures, quick) and
 * the written report (narrative checked, figures rendered, saved, logged). The study chart is the
 * app's own goal chart rendered to static markup.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { publishSimulationReport } from "./simulation/publish.ts";
import { join } from "node:path";
import type { Study } from "../engine/study.ts";
import { exportSurfaces, type SurfaceBundle } from "../engine/surfaces.ts";
import type { RuntimeAdapter } from "../engine/runtime.ts";
import type { CaseMeta } from "../engine/analysis.ts";
import type { DecisionLog } from "../workflow/decisions.ts";
import { collectRunReport, collectStudyReport, completedReportRun, ReportBlocked, type CompletedReportRun, type ReportSources } from "./collect.ts";
import { formatValue, type ReportData, type ReportLanguage, type WorkflowReportSource } from "./model.ts";
import { issuesText, prepareNarrative, type NarrativeInput } from "./narrative.ts";
import { ReportAlreadyExists, ReportStore, reportId, type ReportEntry } from "./store.ts";
import { t } from "./i18n.ts";

export type { WorkflowReportSource } from "./model.ts";

export type ReportScope = { runId: string } | { studyId: string };

export interface ReportServiceOptions {
	engine: ReportSources["engine"] & { stressRunOf?(runId: string): string | undefined; calculix?: { surfaces(runId: string): SurfaceBundle } };
	runtime?: RuntimeAdapter;
	projectDir: string;
	taskId?: string;
	app: string;
	machine?: string;
	studies?: { get(id: string): Study };
	decisions?: DecisionLog;
	/** The study chart as static markup (the app passes its goal chart; scripts may omit it). */
	studyChart?: (study: Study) => string | undefined;
}

export class ReportNarrativeError extends Error {}

const identifiers = /^[A-Za-z0-9_-]{1,128}$/;
const digest = /^[a-f0-9]{64}$/;
const pendingWorkflowReports = new Map<string, Promise<ReportEntry>>();

function workflowId({ analysisId, attemptId, runId, savedRunSha256, specSha256 }: WorkflowReportSource, language: ReportLanguage): string {
	if (typeof analysisId !== "string" || typeof attemptId !== "string" ||
		!identifiers.test(analysisId) || !identifiers.test(attemptId) || !/^[A-Za-z0-9_-]{1,128}@[0-9]{1,16}$/.test(runId) ||
		!digest.test(savedRunSha256) || !digest.test(specSha256)) throw new ReportBlocked("The workflow report does not identify a verified run.");
	const hash = createHash("sha256").update(JSON.stringify([analysisId, attemptId, runId, savedRunSha256, language])).digest("hex");
	return `workflow-${hash}`;
}

function assertVerifiedReport(data: ReportData, id: string, source: WorkflowReportSource): void {
	if (data?.schemaVersion !== 1 || data.id !== id || data.scope?.kind !== "run" || data.scope.runId !== source.runId ||
		data.solution?.state !== "converged" || data.provenance?.runId !== source.runId || data.provenance.specHash !== source.specSha256 ||
		(data.status !== "verified" && data.status !== "notes") || data.mesh?.checkMeshPassed !== true ||
		!Array.isArray(data.checks) || !data.checks.some(check => check?.status === "pass" || check?.status === "warning") ||
		data.checks.some(check => check?.status === "fail") ||
		!Array.isArray(data.results) || !data.results.length || data.results.some(result => !Number.isFinite(result?.value))) {
		throw new ReportBlocked("The report data does not match the workflow's converged and verified run.");
	}
}

function assertSameCompletedRun(expected: CompletedReportRun, current: CompletedReportRun): void {
	if (expected.caseDir !== current.caseDir || expected.runSha256 !== current.runSha256 ||
		expected.caseSha256 !== current.caseSha256 || expected.meshSha256 !== current.meshSha256 ||
		expected.coupledSha256 !== current.coupledSha256) {
		throw new ReportBlocked("The saved run or Case metadata changed before the report was saved.");
	}
}

export class ReportService {
	readonly store: ReportStore;
	private readonly opts: ReportServiceOptions;

	constructor(opts: ReportServiceOptions) {
		this.opts = opts;
		this.store = new ReportStore(opts.projectDir);
	}

	private sources(withFigures: boolean, simulation = false): ReportSources {
		const { engine, projectDir } = this.opts;
		return {
			engine,
			projectDir,
			taskId: this.opts.taskId,
			app: this.opts.app,
			runtimes: [],
			machine: this.opts.machine,
			decisions: simulation ? [] : this.opts.decisions?.list() ?? [],
			...(withFigures ? { surfaces: async (runId: string) => this.surfaces(runId, simulation) } : {}),
		};
	}

	private async surfaces(runId: string, simulation: boolean): Promise<SurfaceBundle | undefined> {
		const { engine, runtime } = this.opts;
		const stress = engine.stressRunOf?.(runId);
		if (stress && engine.calculix) return engine.calculix.surfaces(stress);
		if (!runtime) return undefined;
		const caseDir = engine.caseDirOf(runId);
		const meta = JSON.parse(readFileSync(join(caseDir, ".thermal", "case.json"), "utf8")) as CaseMeta;
		if (!simulation) return exportSurfaces(runtime, caseDir, meta);
		const scratch = mkdtempSync(join(caseDir, "VTK-report-"));
		try { return await exportSurfaces(runtime, caseDir, meta, basename(scratch)); }
		finally { rmSync(scratch, {recursive:true,force:true}); }
	}

	private async collect(scope: ReportScope, language: ReportLanguage, withFigures: boolean, title?: string, completed?: boolean) {
		const id = reportId(title ?? ("runId" in scope ? scope.runId.split("@")[0] : scope.studyId));
		const src = this.sources(withFigures);
		let result: Awaited<ReturnType<typeof collectRunReport>>;
		if ("runId" in scope) result = await collectRunReport(scope.runId, src, { id, language, title, completed });
		else {
			if (!this.opts.studies) throw new Error("Studies are not available in this session.");
			const study = this.opts.studies.get(scope.studyId);
			const chartHtml = study.goals?.limits.length ? this.opts.studyChart?.(study) : undefined;
			result = await collectStudyReport(study, src, { id, language, chartHtml, completed });
		}
		return result;
	}

	/** The values a narrative may cite, without figures: quick, and nothing is written. */
	async draft(scope: ReportScope, language: ReportLanguage = "en"): Promise<ReportData> {
		return (await this.collect(scope, language, false)).data;
	}

	/** Writes a requested report from a completed, verified Case or a terminal study's verified reference Case. */
	async generateCompletedReport(scope: ReportScope, language: ReportLanguage = "en", simulation = false, validate?: () => Promise<void>): Promise<ReportEntry> {
		if (simulation) {
			if (!("runId" in scope)) throw new ReportBlocked("/reportsim 需要一次已完成的 Case 运行");
			return publishSimulationReport(this.store, this.sources(true,true), scope.runId, validate);
		}
		const { data, figures, completed } = await this.collect(scope, language, true, undefined, true);
		if (!completed) throw new ReportBlocked("A saved converged and verified run is required.");
		data.id = `${data.id}-${randomUUID().slice(0, 8)}`;
		data.provenance.savedRunSha256 = completed.runSha256;
		data.narrative = [{ id: "summary", text: t(language, data.scope.kind === "study" ? "completedStudySummary" : "completedRunSummary") }];
		const entry = await this.store.saveVerified(data, figures, async () => {
			assertSameCompletedRun(completed, completedReportRun(completed.runId, this.opts));
		});
		this.opts.decisions?.note({
			stage: "report", kind: "finding", by: "app",
			summary: `Report ${entry.id} written from verified run ${completed.runId}.`,
			evidence: [entry.id, completed.runId, completed.runSha256],
			specHash: data.provenance.specHash,
		});
		return entry;
	}

	/** Publishes once for the verified workflow attempt. Validation rechecks the persisted binding. */
	async generateWorkflowReport(source: WorkflowReportSource, validate: () => Promise<void>, language: ReportLanguage = "en", simulation = false): Promise<ReportEntry> {
		source = { ...source };
		if (simulation) return publishSimulationReport(this.store, this.sources(true,true), source.runId, validate, source);
		const id = workflowId(source, language);
		const readVerifiedRun = async () => {
			await validate();
			const run = completedReportRun(source.runId, this.opts);
			if (run.runSha256 !== source.savedRunSha256) throw new ReportBlocked("The saved run does not match the verified workflow evidence.");
			return run;
		};
		const run = await readVerifiedRun();
		const key = this.store.folder(id);
		const pending = pendingWorkflowReports.get(key);
		if (pending) {
			await pending;
			assertSameCompletedRun(run, await readVerifiedRun());
			const completed = this.existingWorkflowReport(id, source, language);
			if (!completed) throw new ReportBlocked("The completed workflow report is missing.");
			return completed;
		}
		const existing = this.existingWorkflowReport(id, source, language);
		if (existing) return existing;
		const work = this.publishWorkflowReport(id, source, async () => assertSameCompletedRun(run, await readVerifiedRun()), language);
		pendingWorkflowReports.set(key, work);
		try { return await work; }
		finally { pendingWorkflowReports.delete(key); }
	}

	private existingWorkflowReport(id: string, source: WorkflowReportSource, language: ReportLanguage): ReportEntry | undefined {
		const existing = this.store.published(id);
		if (!existing) return;
		assertVerifiedReport(existing.data, id, source);
		const saved = existing.data.provenance.workflow;
		if (existing.data.language !== language || !saved || saved.analysisId !== source.analysisId || saved.attemptId !== source.attemptId || saved.runId !== source.runId ||
			saved.savedRunSha256 !== source.savedRunSha256 || saved.specSha256 !== source.specSha256) {
			throw new ReportBlocked("The stored report belongs to different workflow evidence.");
		}
		return existing.entry;
	}

	private async publishWorkflowReport(id: string, source: WorkflowReportSource, validate: () => Promise<void>, language: ReportLanguage): Promise<ReportEntry> {
		const { data, figures } = await collectRunReport(source.runId, this.sources(true), { id, language, completed: true });
		assertVerifiedReport(data, id, source);
		data.provenance.workflow = source;
		data.narrative = [{ id: "summary", text: t(language, "workflowSummary") }];
		let entry: ReportEntry;
		try { entry = await this.store.saveVerified(data, figures, validate); }
		catch (error) {
			if (error instanceof ReportAlreadyExists) {
				await validate();
				const existing = this.existingWorkflowReport(id, source, language);
				if (existing) return existing;
			}
			throw error;
		}
		this.opts.decisions?.note({
			stage: "report", kind: "finding", by: "app",
			summary: `Workflow report ${entry.id} written for run ${source.runId}.`,
			evidence: [entry.id, source.attemptId, source.savedRunSha256],
			specHash: source.specSha256,
		});
		return entry;
	}

	/** Checks the narrative against the data, renders and saves. Throws ReportNarrativeError listing every unsupported number. */
	async generate(scope: ReportScope, narrative: NarrativeInput, language: ReportLanguage = "en", title?: string): Promise<{ entry: ReportEntry; data: ReportData }> {
		const { data, figures } = await this.collect(scope, language, true, title);
		const { sections, issues } = prepareNarrative(narrative, data.values);
		if (issues.length) throw new ReportNarrativeError(`The narrative cites numbers the report does not contain, so no report was written:\n${issuesText(issues)}\nCite values by key ({{key}}) or use correctly rounded values from draft_report.`);
		data.narrative = sections;
		const entry = this.store.save(data, figures);
		this.opts.decisions?.note({
			stage: "report",
			kind: "finding",
			by: "app",
			summary: `Report ${entry.id} written for ${"runId" in scope ? `run ${scope.runId}` : `study ${scope.studyId}`} (${data.status}).`,
			evidence: [entry.id, "runId" in scope ? scope.runId : scope.studyId],
		});
		return { entry, data };
	}
}

/** The draft as text for the agent: status, headline, and the citable values by group. */
export function draftText(data: ReportData, limit = 80): string {
	const groups: Array<[string, ReportData["values"]]> = [
		["Results", data.values.filter((v) => v.group === "result")],
		["Acceptance against the analysis plan (value, band, margin to the limit)", data.values.filter((v) => v.group === "acceptance")],
		["Uncertainty ranges (uncertainty study: combined and per input)", data.values.filter((v) => v.group === "uncertainty")],
		["Mesh errors (mesh-independence study; cite these when stating how accurate a result is)", data.values.filter((v) => v.group === "mesh" && /\.(error|errorPercent|extrapolated)$/.test(v.key))],
		["Goals", data.values.filter((v) => v.group === "goal")],
		["Sensors: measured and simulated − measured", data.values.filter((v) => v.group === "measured")],
		["Study table", data.values.filter((v) => v.group === "study")],
		["Mesh and solution", data.values.filter((v) => (v.group === "mesh" && !/\.(error|errorPercent|extrapolated)$/.test(v.key)) || v.group === "solution")],
		["Inputs", data.values.filter((v) => v.group === "input")],
	];
	const lines = [
		`Report draft for ${data.scope.kind === "run" ? `run ${data.scope.runId}` : `study ${data.scope.studyId}`}: ${data.status === "verified" ? "every check passed" : `checks pass with notes (${data.checks.filter((c) => c.status === "warning").map((c) => c.name).join(", ")})`}.`,
		...(data.acceptance ? [`Against the analysis plan v${data.acceptance.planVersion} ("${data.acceptance.question}"): ${data.acceptance.overall.toUpperCase()}. ${data.acceptance.reasons.join(" ")} State this verdict in the summary; do not call a design safe when it is inconclusive or incomplete.`] : []),
		...(data.goals ? [`Goals: ${data.goals.text}${data.goals.evaluation ? `; ${data.goals.evaluation.feasible === true ? "all limits met" : data.goals.evaluation.feasible === false ? "a limit is missed" : "not every limit is known"}` : ""}.`] : []),
		"Narrative rules: cite values as {{key}} (replaced by the exact value), or write correctly rounded numbers with units; differences and % changes between values of one quantity are allowed. Any other number makes generate_report refuse. Do not restate the setup tables; explain what the numbers mean for the user's question, the checks' notes, and what the model leaves out.",
	];
	let shown = 0;
	for (const [name, vs] of groups) {
		if (!vs.length) continue;
		lines.push(`${name}:`);
		for (const v of vs) {
			if (shown++ >= limit) break;
			lines.push(`- {{${v.key}}} = ${formatValue(v)}: ${v.label}${v.where ? ` (${v.where})` : ""}`);
		}
	}
	if (data.values.length > limit) lines.push(`(${data.values.length - limit} more input values not listed; literal inputs from the spec are accepted when correctly rounded.)`);
	return lines.join("\n");
}
