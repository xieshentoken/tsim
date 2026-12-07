/**
 * Studies: one confirmed spec run in several variants (port layouts, flow
 * rates, coolants), one after another, with the same checks and metrics for
 * each, so the user can compare them in one table and filter, e.g. by
 * pressure-drop limit, then sort by temperature.
 *
 * A variant is a list of JSON-pointer changes to the base spec: not the mesh,
 * nor a CAD model's geometry, but a parametric shape's dimensions. Variants run
 * sequentially (each already uses all fast cores); the study's state is saved
 * after every step in <project>/.thermal/studies/<id>.json, so the table
 * survives an app restart. A study interrupted by a restart is reported as
 * stopped at the variant it was on.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Value } from "typebox/value";
import type { Goals, Probe, SimulationSpec } from "../spec/schema.ts";
import type { CalibrationInfo } from "./calibrate.ts";
import type { RveInfo } from "./rve.ts";
import type { UncertaintyInfo } from "./uncertainty.ts";
import { validateSpec } from "../spec/validate.ts";
import type { Engines } from "./engines.ts";
import type { MetricValue, RunState } from "./types.ts";
import { readStageCosts, writeJsonAtomic } from "./acceleration/dataset.ts";
import type { InitializationReceipt, StageCosts } from "./acceleration/contracts.ts";

export interface VariantInput {
	label: string;
	changes: Array<{ path: string; value: unknown }>;
}

export type VariantState = "queued" | "meshing" | RunState;

export interface VariantResult {
	label: string;
	changes: Array<{ path: string; value: unknown }>;
	state: VariantState;
	initialization?: InitializationReceipt;
	costs?: StageCosts;
	runId?: string;
	caseDir?: string;
	iteration?: number;
	/** No verification check failed (warnings allowed; see `warnings`). */
	verified?: boolean;
	warnings?: string[];
	failedChecks?: string[];
	/** Headline numbers for the comparison table (°C, K, Pa). */
	summary?: StudySummary;
	metrics?: MetricValue[];
	message?: string;
	/** Material comparison: the material this variant puts in the slot. */
	material?: string;
	/** The hand estimate's headline for this variant (known before it runs). */
	estimate?: { label: string; value: number; unit: string; low: number; high: number };
	/** Optimisation: why this candidate was picked, in a sentence. */
	reason?: string;
	/** Optimisation: the candidate's variable values, and the calibrated prediction of the goals. */
	point?: Record<string, unknown>;
	predicted?: Partial<Record<string, number>>;
	/** Cells of this variant's mesh (mesh studies compare them). */
	cells?: number;
	/** Optimisation: the hand estimate's goal values for this candidate and its reference temperature (°C). */
	hand?: { values: Partial<Record<string, number>>; ref: number };
}

export interface StudySummary {
	maxSurfaceC?: number;
	avgSurfaceC?: number;
	spreadK?: number;
	coolantRiseK?: number;
	pressureDropPa?: number;
	maxTemperatureC?: number;
	/** Lid stacks (CalculiX). */
	rJaKW?: number;
	rJcKW?: number;
	rTimKmm2W?: number;
	/** Air computed by OpenFOAM around a lid stack: the effective h over its outer surface. */
	hEffWm2K?: number;
	bltMeanUm?: number;
	warpageUm?: number;
	maxVonMisesMPa?: number;
	/** Plasticity / power cycles: warpage left at room temperature, largest plastic strain (%), its increment per cycle (%). */
	residualWarpageUm?: number;
	plasticStrainPct?: number;
	plasticPerCyclePct?: number;
}

export interface Study {
	id: string;
	title: string;
	createdAt: string;
	state: "running" | "finished" | "stopped";
	variants: VariantResult[];
	/** A material comparison: which spec material is swapped; the first variant is the baseline. */
	compare?: { slot: string; baseline: string };
	/** The goals the rows are judged by (copied from the spec when the study starts). */
	goals?: Goals;
	/** An optimisation: its set-up and progress (see optimize.ts). */
	optimization?: OptimizationInfo;
	/** A mesh-independence study (mesh-study.ts): the refinement ratio, levels and the temperature the rise is measured from. */
	meshStudy?: { ratio: number; levels: number[]; referenceC: number; note: string; baseSpecHash: string; dims?: 2 | 3 };
	/** A calibration against measured sensors (calibrate.ts): the input, its bounds and progress, and the sensors. */
	calibration?: CalibrationInfo & { probes: Probe[] };
	/** An RVE study (rve.ts): the microstructure and each direction's conductivity. */
	rve?: RveInfo;
	/** An uncertainty study (uncertainty.ts): the uncertain inputs and their ranges. */
	uncertainty?: UncertaintyInfo;
}

/** An optimisation study's set-up and progress, saved with the study. */
export interface OptimizationInfo {
	variables: Array<{ name: string; paths: string[]; min?: number; max?: number; step?: number; values?: unknown[]; materials?: string[]; seen: boolean }>;
	budgetRuns: number;
	screened: number;
	feasibleScreened: number;
	/** Where the search stands, for the user. */
	status: string;
	/** Why it ended. */
	ended?: string;
	/** What 10 % more room on the first limit would buy, by the calibrated model (at the end). */
	tradeOff?: string;
}

/** Supplies an adaptive study's next variant after each finished one; undefined ends the study. */
export type Planner = (study: Study) => Promise<(VariantInput & Pick<VariantResult, "reason" | "estimate" | "point" | "predicted" | "hand">) | undefined>;

/** Extra information per variant, given when a study starts. */
export interface StudyExtras {
	compare?: Study["compare"];
	materials?: Array<string | undefined>;
	estimates?: Array<VariantResult["estimate"]>;
	goals?: Goals;
	optimization?: OptimizationInfo;
	meshStudy?: Study["meshStudy"];
	calibration?: Study["calibration"];
	rve?: Study["rve"];
	uncertainty?: Study["uncertainty"];
}

export const METRICS = [
	"maxTemperature", "heatedSurfaceTemperature", "surfaceTemperatureSpread", "coolantTemperatureRise", "pressureDrop", "outletTemperature", "thermalResistance",
	"junctionToCaseResistance", "timResistance", "bondLineThickness", "warpage", "vonMisesStress", "heatTransferCoefficient",
	"residualWarpage", "plasticStrain", "probeTemperature", "peakTemperature",
];

export function applyVariant(base: SimulationSpec, v: VariantInput, opts: { meshStudy?: boolean } = {}): SimulationSpec {
	const spec = structuredClone(base) as SimulationSpec;
	for (const c of v.changes) {
		// The user's mesh choice holds for the whole study, and for a CAD model the geometry is
		// part of that choice. A parametric shape's dimensions (a TIM gap) may vary. A mesh study
		// varies only the refinement of that choice.
		if (opts.meshStudy && c.path === "/mesh/refinement") {
			Value.Pointer.Set(spec, c.path, c.value);
			continue;
		}
		const cadGeometry = base.geometry.kind === "cad" && c.path.startsWith("/geometry");
		if (opts.meshStudy || cadGeometry || c.path.startsWith("/mesh") || c.path.startsWith("/execution")) {
			throw new Error(`Variant '${v.label}': ${c.path} cannot change within a study; the mesh choice applies to all variants.`);
		}
		Value.Pointer.Set(spec, c.path, c.value);
	}
	spec.title = `${base.title} - ${v.label}`;
	return spec;
}

/** Problems that stop a study before anything runs, per variant. */
export function checkVariants(base: SimulationSpec, variants: VariantInput[], opts: { meshStudy?: boolean } = {}): string[] {
	const problems: string[] = [];
	const labels = variants.map((v) => v.label);
	labels.forEach((l, i) => labels.indexOf(l) !== i && problems.push(`Two variants are called '${l}'.`));
	for (const v of variants) {
		try {
			const errors = validateSpec(applyVariant(base, v, opts)).filter((i) => i.level === "error");
			for (const e of errors) problems.push(`Variant '${v.label}' ${e.path}: ${e.message}`);
		} catch (e) {
			problems.push((e as Error).message);
		}
	}
	return problems;
}

export function summarize(ms: MetricValue[]): StudySummary {
	const find = (metric: string, where?: RegExp) => ms.find((m) => m.metric === metric && (!where || where.test(m.where ?? "")))?.value;
	return {
		maxSurfaceC: find("heatedSurfaceTemperature", /^maximum/),
		avgSurfaceC: find("heatedSurfaceTemperature", /^average/),
		spreadK: find("surfaceTemperatureSpread"),
		coolantRiseK: find("coolantTemperatureRise"),
		pressureDropPa: find("pressureDrop"),
		maxTemperatureC: find("maxTemperature"),
		rJaKW: find("thermalResistance"),
		rJcKW: find("junctionToCaseResistance"),
		rTimKmm2W: ms.find((m) => m.metric === "timResistance" && m.unit === "K·mm²/W")?.value,
		hEffWm2K: find("heatTransferCoefficient", /^effective/),
		bltMeanUm: find("bondLineThickness", /^mean/),
		warpageUm: find("warpage", /peak-to-valley/),
		// The 99th percentile: maxima sit at sharp corners and depend on the mesh.
		residualWarpageUm: find("residualWarpage", /peak-to-valley/),
		plasticStrainPct: ms.filter((m) => m.metric === "plasticStrain" && /largest/.test(m.where ?? "")).reduce<number | undefined>((a, m) => Math.max(a ?? -Infinity, m.value), undefined),
		plasticPerCyclePct: ms.filter((m) => m.metric === "plasticStrain" && /last cycle/.test(m.where ?? "")).reduce<number | undefined>((a, m) => Math.max(a ?? -Infinity, m.value), undefined),
		maxVonMisesMPa: ms.filter((m) => m.metric === "vonMisesStress" && /99th/.test(m.where ?? "")).reduce<number | undefined>((a, m) => Math.max(a ?? -Infinity, m.value), undefined),
	};
}

export class StudyRunner {
	private readonly engine: Engines;
	private readonly dir: string;
	private readonly active = new Map<string, { study: Study; stop: boolean; controller?: AbortController; currentRun?: string; done: Promise<void> }>();

	constructor(engine: Engines, projectDir: string) {
		this.engine = engine;
		this.dir = join(projectDir, ".thermal", "studies");
	}

	start(title: string, base: SimulationSpec, variants: VariantInput[], extras: StudyExtras = {}): Study {
		const problems = checkVariants(base, variants, { meshStudy: !!extras.meshStudy });
		if (problems.length > 0) throw new Error(problems.join("\n"));
		const id = `study-${createHash("sha256").update(`${title}${Date.now()}`).digest("hex").slice(0, 8)}`;
		const study: Study = {
			id,
			title,
			createdAt: new Date().toISOString(),
			state: "running",
			variants: variants.map((v, i) => ({ label: v.label, changes: v.changes, state: "queued", ...(extras.materials?.[i] ? { material: extras.materials[i] } : {}), ...(extras.estimates?.[i] ? { estimate: extras.estimates[i] } : {}) })),
			...(extras.compare ? { compare: extras.compare } : {}),
			...(extras.goals ?? base.goals ? { goals: extras.goals ?? base.goals } : {}),
			...(extras.optimization ? { optimization: extras.optimization } : {}),
			...(extras.meshStudy ? { meshStudy: extras.meshStudy } : {}),
			...(extras.uncertainty ? { uncertainty: extras.uncertainty } : {}),
		};
		this.save(study);
		const entry = { study, stop: false, currentRun: undefined as string | undefined, done: Promise.resolve() };
		entry.done = this.run(entry, base, variants);
		this.active.set(id, entry);
		return study;
	}

	/**
	 * An adaptive study: `next` picks each variant after the previous one has finished, from all
	 * results so far (an optimisation). `history`: variants already run (a resumed optimisation).
	 */
	startAdaptive(title: string, base: SimulationSpec, next: Planner, extras: StudyExtras = {}, history: VariantResult[] = []): Study {
		const id = `study-${createHash("sha256").update(`${title}${Date.now()}`).digest("hex").slice(0, 8)}`;
		const study: Study = {
			id,
			title,
			createdAt: new Date().toISOString(),
			state: "running",
			variants: structuredClone(history),
			...(extras.goals ?? base.goals ? { goals: extras.goals ?? base.goals } : {}),
			...(extras.optimization ? { optimization: extras.optimization } : {}),
			...(extras.calibration ? { calibration: extras.calibration } : {}),
			...(extras.rve ? { rve: extras.rve } : {}),
		};
		this.save(study);
		const entry = { study, stop: false, currentRun: undefined as string | undefined, done: Promise.resolve() };
		entry.done = this.runAdaptive(entry, base, next);
		this.active.set(id, entry);
		return study;
	}

	private async runAdaptive(entry: { study: Study; stop: boolean; controller?: AbortController; currentRun?: string }, base: SimulationSpec, next: Planner): Promise<void> {
		const { study } = entry;
		while (!entry.stop) {
			let input: Awaited<ReturnType<Planner>>;
			try {
				input = await next(study);
			} catch (e) {
				if (study.optimization) study.optimization.ended = `The search stopped on an error: ${(e as Error).message}`;
				if (study.calibration) study.calibration.ended = `The calibration stopped on an error: ${(e as Error).message}`;
				break;
			}
			if (!input) break;
			const { reason, estimate, point, predicted, hand } = input;
			const v: VariantResult = { label: input.label, changes: input.changes, state: "queued", ...(reason ? { reason } : {}), ...(estimate ? { estimate } : {}), ...(point ? { point } : {}), ...(predicted ? { predicted } : {}), ...(hand ? { hand } : {}) };
			study.variants.push(v);
			this.save(study);
			const problems = checkVariants(base, [input]);
			if (problems.length > 0) {
				v.state = "failed";
				v.message = problems.join(" ");
				this.save(study);
				continue;
			}
			await this.runVariant(entry, base, input, v);
		}
		study.state = entry.stop ? "stopped" : "finished";
		if (entry.stop && study.optimization && !study.optimization.ended) study.optimization.ended = "Stopped by the user.";
		this.save(study);
	}

	private async run(entry: { study: Study; stop: boolean; controller?: AbortController; currentRun?: string }, base: SimulationSpec, variants: VariantInput[]): Promise<void> {
		const { study } = entry;
		for (let i = 0; i < variants.length; i++) {
			if (entry.stop) break;
			await this.runVariant(entry, base, variants[i], study.variants[i]);
		}
		study.state = entry.stop ? "stopped" : "finished";
		this.save(study);
	}

	/** Meshes, runs, verifies and summarises one variant, saving the study after each step. */
	private async runVariant(entry: { study: Study; stop: boolean; controller?: AbortController; currentRun?: string }, base: SimulationSpec, input: VariantInput, v: VariantResult): Promise<void> {
		const { study } = entry;
		const controller = entry.controller = new AbortController();
		try {
			controller.signal.throwIfAborted();
			v.state = "meshing";
			this.save(study);
			const { caseDir } = await this.engine.generateCase(applyVariant(base, input, { meshStudy: !!study.meshStudy }), { caseKey: randomUUID(), signal: controller.signal });
			v.caseDir = caseDir;
			writeJsonAtomic(join(caseDir, ".thermal", "dataset-context.json"), { trajectoryId: study.id });
			const mesh = await this.engine.mesh(caseDir, controller.signal);
			if (!mesh.checkMeshPassed) throw new Error(`The mesh failed its quality check: ${mesh.problems.join("; ")}`);
			v.cells = mesh.cells;
			if (entry.stop) {
				v.state = "stopped";
				v.message = "Stopped before the run.";
				return;
			}
			v.initialization = await this.engine.prepareInitialization?.(caseDir, undefined, controller.signal);
			controller.signal.throwIfAborted();
			v.runId = await this.engine.startRun(caseDir, controller.signal);
			entry.currentRun = v.runId;
			if (entry.stop || controller.signal.aborted) await this.engine.stopRun(v.runId);
			v.state = "running";
			this.save(study);
			const status = await this.engine.waitForRun(v.runId);
			entry.currentRun = undefined;
			v.state = status.state;
			v.iteration = status.iteration;
			if (status.state === "converged" || status.state === "stopped") {
				const checks = await this.engine.verify(v.runId);
				v.failedChecks = checks.filter((c) => c.status === "fail").map((c) => `${c.name}: ${c.detail}`);
				v.verified = v.failedChecks.length === 0;
				v.warnings = checks.filter((c) => c.status === "warning").map((c) => `${c.name}: ${c.detail}`);
				v.metrics = await this.engine.metrics(v.runId, METRICS);
				v.summary = summarize(v.metrics);
			} else {
				v.message = status.logTail[0];
			}
		} catch (e) {
			v.state = entry.stop || controller.signal.aborted ? "stopped" : "failed";
			v.message = v.state === "stopped" ? "Stopped by the user." : (e as Error).message;
		} finally {
			entry.controller = undefined;
			entry.currentRun = undefined;
			if (v.caseDir) v.costs = readStageCosts(v.caseDir);
			this.save(study);
		}
	}

	async stop(id: string): Promise<void> {
		const entry = this.active.get(id);
		if (!entry) return;
		entry.stop = true;
		entry.controller?.abort();
		if (entry.currentRun) await this.engine.stopRun(entry.currentRun);
	}

	/** Includes queued variants during a live Study, without reading saved Study history. */
	hasActiveStudies(): boolean {
		return [...this.active.values()].some(({ study }) => study.state === "running");
	}

	/** Resolves when the study has run all its variants (or was stopped). */
	async wait(id: string): Promise<Study> {
		await this.active.get(id)?.done;
		return this.get(id);
	}

	get(id: string): Study {
		const live = this.active.get(id)?.study;
		if (live) {
			for (const v of live.variants) {
				if (v.state === "running" && v.runId) {
					void this.engine.runStatus(v.runId).then((s) => (v.iteration = s.iteration)).catch(() => {});
				}
			}
			return live;
		}
		const file = join(this.dir, `${id}.json`);
		if (!existsSync(file)) throw new Error(`Unknown study '${id}'.`);
		const saved = JSON.parse(readFileSync(file, "utf8")) as Study;
		// Saved as running but not in this process: the app was closed while it ran.
		if (saved.state === "running") {
			saved.state = "stopped";
			for (const v of saved.variants) if (v.state === "running" || v.state === "meshing") (v.state = "stopped"), (v.message = "The app was closed while this ran.");
		}
		return saved;
	}

	list(): Array<Pick<Study, "id" | "title" | "createdAt" | "state">> {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => this.get(f.replace(/\.json$/, "")))
			.map(({ id, title, createdAt, state }) => ({ id, title, createdAt, state }));
	}

	private save(study: Study): void {
		mkdirSync(this.dir, { recursive: true });
		writeFileSync(join(this.dir, `${study.id}.json`), JSON.stringify(study, null, 2));
	}
}
