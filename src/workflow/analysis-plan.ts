/**
 * The analysis plan (roadmap phase 6): the user's requirements turned into what every run is
 * judged by. The engineering question, the decision the answer informs, the target quantities
 * with their limits and required accuracy, and the evidence needed before the numbers count
 * (a mesh study, input uncertainty, agreement with measurements).
 *
 * The plan is kept beside the spec (.thermal/analysis-plan.json, every version), not in it: it
 * changes what a result is judged by, not the physics, so editing it must not invalidate the
 * confirmed setup, the mesh or the studies tied to the setup's hash.
 *
 * acceptanceVerdict judges one run against the plan with the evidence at hand:
 *   limit     pass when value + band ≤ max (value − band ≥ min), fail when even value − band > max,
 *             too close to call in between; band = the combined uncertainty (inputs and mesh) or,
 *             without an uncertainty study, the mesh error
 *   accuracy  met when the mesh error of the run's mesh ≤ the required accuracy (± in the
 *             quantity's unit, or % of the temperature rise for temperatures, of the value otherwise)
 * and an overall verdict: rejected (checks failed), fails, incomplete (required evidence missing),
 * inconclusive (too close, accuracy not met), or accepted.
 */
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { projectGeometryDirectory } from "../engine/cad/project-diagnostics.ts";
import { QUANTITIES } from "../engine/mesh-study.ts";
import type { StudySummary } from "../engine/study.ts";

export type PlanQuantity = keyof StudySummary;
export const PLAN_QUANTITIES = Object.keys(QUANTITIES) as PlanQuantity[];

export interface PlanTarget {
	quantity: PlanQuantity;
	/** Limits in the quantity's unit. */
	max?: number;
	min?: number;
	/** How exact the number must be: ± in the quantity's unit, or % (of the rise for temperatures). */
	accuracy?: { abs?: number; rel?: number };
	/** Why this target matters, in the user's words. */
	why?: string;
}

export interface AnalysisPlan {
	version: number;
	createdAt: string;
	/** The engineering question, e.g. "Does the 15 W chip stay below 85 °C with the new pad?" */
	question: string;
	/** What the answer decides, e.g. "choose between pad A and pad B". */
	decision?: string;
	targets: PlanTarget[];
	evidence: {
		/** required: always; auto: when a target has an accuracy; no: not needed for this question. */
		meshStudy: "required" | "auto" | "no";
		/** required: always; ifClose: when a limit's margin is small against the mesh error; no. */
		uncertainty: "required" | "ifClose" | "no";
		/** Agreement with the user's measurements: RMS of the sensors' residuals at most this, K. */
		validation?: { maxRmsK: number };
	};
	/** The user agreed to this plan (the agent asked). */
	agreedWithUser: true;
	notes?: string;
}

export type PlanInput = Omit<AnalysisPlan, "version" | "createdAt">;

const positive = z.number().positive();
const planInputSchema = z.looseObject({
	question: z.string().refine(question => question.trim().length > 0, "State the engineering question."),
	decision: z.string().optional(),
	targets: z.array(z.looseObject({
		quantity: z.enum(PLAN_QUANTITIES),
		max: z.number().optional(),
		min: z.number().optional(),
		accuracy: z.looseObject({ abs: positive.optional(), rel: positive.optional() }).optional(),
		why: z.string().optional(),
	})).min(1),
	evidence: z.looseObject({
		meshStudy: z.enum(["required", "auto", "no"]),
		uncertainty: z.enum(["required", "ifClose", "no"]),
		validation: z.looseObject({ maxRmsK: positive }).optional(),
	}),
	agreedWithUser: z.literal(true),
	notes: z.string().optional(),
});

export function validatePlan(value: unknown): string[] {
	const checked = planInputSchema.safeParse(value);
	if (!checked.success) return checked.error.issues.map(issue => {
		const path = issue.path.join("/") || "plan";
		if (path === "question") return "State the engineering question.";
		if (path === "targets") return "Give at least one target quantity.";
		if (issue.path[0] === "targets" && issue.path[2] === "quantity")
			return `${path}: not a result quantity (${PLAN_QUANTITIES.join(", ")}).`;
		return `${path}: ${issue.message}`;
	});
	const { targets } = checked.data;
	const problems: string[] = [];
	for (const [i, t] of targets.entries()) {
		if (t.max !== undefined && t.min !== undefined && t.min >= t.max) problems.push(`targets/${i}: min must be below max.`);
		if (t.accuracy && t.accuracy.abs === undefined && t.accuracy.rel === undefined) problems.push(`targets/${i}: accuracy needs a positive abs or rel.`);
		if (t.max === undefined && t.min === undefined && !t.accuracy) problems.push(`targets/${i}: give a limit (max/min) or an accuracy.`);
	}
	if (new Set(targets.map(t => t.quantity)).size !== targets.length) problems.push("Each quantity appears once. Combine its limit and accuracy in one target.");
	return problems;
}

export const analysisPlanSchema = planInputSchema.extend({
	version: z.number().int().positive(),
	createdAt: z.string().refine(date => Number.isFinite(Date.parse(date))),
}).refine(plan => validatePlan(plan).length === 0).transform((plan): AnalysisPlan => plan);

function storedPlan(value: unknown): value is AnalysisPlan {
	return analysisPlanSchema.safeParse(value).success;
}

function readPlanRecord(file: string): unknown {
	try { lstatSync(file); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
	if (realpathSync(file) !== file) throw new Error("The analysis plan record is linked.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) throw new Error("The analysis plan record is not a regular file.");
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)));
	} finally { closeSync(fd); }
}

/** Isolates desktop task plans. Standalone benchmark callers can still use a project plan. */
export class PlanStore {
	private readonly projectDir: string;
	private readonly file: string;
	readonly evidencePath: string;
	constructor(projectDir: string, taskId?: string) {
		if (taskId !== undefined && !/^[\w-]{1,128}$/.test(taskId)) throw new Error("Invalid task for the analysis plan.");
		this.evidencePath = taskId ? `.thermal/simulation-workflow/${taskId}/engineering-plan.json` : ".thermal/analysis-plan.json";
		this.projectDir = realpathSync(projectDir);
		this.file = join(this.projectDir, this.evidencePath);
	}
	list(): AnalysisPlan[] {
		try {
			const value = readPlanRecord(this.file);
			if (value === undefined) return [];
			const plans = (value as { plans?: unknown } | null)?.plans;
			if (!Array.isArray(plans) || !plans.every(storedPlan) ||
				plans.some((plan, index) => index > 0 && plan.version <= plans[index - 1].version)) {
				throw new Error("Invalid plan history or version ordering.");
			}
			return plans;
		} catch (error) {
			throw new Error(`The saved analysis plan could not be verified (${this.evidencePath}). Restore a valid task plan before approving the solver again.`, { cause: error });
		}
	}
	latest(): AnalysisPlan | undefined {
		return this.list().at(-1);
	}
	save(input: PlanInput): AnalysisPlan {
		const problems = validatePlan(input);
		if (problems.length) throw new Error(problems.join(" "));
		const plans = this.list();
		const plan: AnalysisPlan = { ...structuredClone(input), version: (plans.at(-1)?.version ?? 0) + 1, createdAt: new Date().toISOString() };
		projectGeometryDirectory(this.projectDir, dirname(this.evidencePath));
		const tmp = `${this.file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify({ plans: [...plans, plan] }, null, 2), { flag: "wx", mode: 0o600 });
			renameSync(tmp, this.file);
		} finally {
			rmSync(tmp, { force: true });
		}
		return plan;
	}
}

/** Attaches the reviewed task plan version to this unique solver Case at launch. */
export function bindRunPlan(caseDir: string, taskId: string, specHash: string, plan: AnalysisPlan | undefined): void {
	const file = join(realpathSync(caseDir), ".thermal", "run-plan.json");
	const bound = { taskId, specHash, plan: plan ?? null };
	const text = JSON.stringify(bound);
	const dir = dirname(file);
	if (realpathSync(dir) !== dir) throw new Error("The analysis plan directory is linked.");
	const matches = (value: unknown) => isDeepStrictEqual(value, JSON.parse(text));
	const existing = readPlanRecord(file);
	if (existing !== undefined) {
		if (!matches(existing)) throw new Error("The checked Case already has a different or invalid analysis plan binding.");
	} else {
		const stage = file + "." + randomUUID() + ".tmp";
		try {
			writeFileSync(stage, text, { flag: "wx", mode: 0o600, flush: true });
			try { linkSync(stage, file); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				if (!matches(readPlanRecord(file))) throw new Error("The checked Case already has a different or invalid analysis plan binding.");
			}
		} finally { rmSync(stage, { force: true }); }
	}
	const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Explicit null tells desktop callers there is no task-owned plan for the saved Case. */
export function readRunPlan(caseDir: string, taskId: string, specHash: string): AnalysisPlan | null {
	const value = readPlanRecord(join(realpathSync(caseDir), ".thermal", "run-plan.json"));
	if (value === undefined) return null;
	if (!value || typeof value !== "object") throw new Error("The saved plan for this run is invalid.");
	const bound = value as { taskId?: unknown; specHash?: unknown; plan?: unknown };
	if (bound.taskId !== taskId || bound.specHash !== specHash) return null;
	if (bound.plan === null) return null;
	if (!storedPlan(bound.plan)) throw new Error("The saved plan for this run is invalid.");
	return bound.plan;
}

export interface EvidenceNeed {
	kind: "meshStudy" | "uncertainty" | "validation";
	required: boolean;
	why: string;
}

const label = (q: PlanQuantity) => QUANTITIES[q][0];
const unit = (q: PlanQuantity) => QUANTITIES[q][1];
const g = (x: number) => Number(x.toPrecision(3));

/** The evidence the plan asks for before its numbers count. */
export function planEvidence(plan: Pick<AnalysisPlan, "targets" | "evidence">): EvidenceNeed[] {
	const out: EvidenceNeed[] = [];
	const accurate = plan.targets.filter((t) => t.accuracy);
	if (plan.evidence.meshStudy === "required" || (plan.evidence.meshStudy === "auto" && accurate.length)) {
		out.push({ kind: "meshStudy", required: true, why: accurate.length ? `The mesh error of ${accurate.map((t) => label(t.quantity)).join(", ")} must be shown within the required accuracy.` : "The plan asks for the mesh error of every target." });
	}
	if (plan.evidence.uncertainty === "required") out.push({ kind: "uncertainty", required: true, why: "The plan asks for the targets' range given the uncertain inputs." });
	else if (plan.evidence.uncertainty === "ifClose" && plan.targets.some((t) => t.max !== undefined || t.min !== undefined)) out.push({ kind: "uncertainty", required: false, why: "Needed if a limit's margin turns out small against the mesh error or the inputs' uncertainty." });
	if (plan.evidence.validation) out.push({ kind: "validation", required: true, why: `Simulated and measured sensor temperatures must agree within ${plan.evidence.validation.maxRmsK} K RMS.` });
	return out;
}

export interface AcceptanceEvidence {
	summary: StudySummary;
	/** Names of verification checks that failed. */
	checksFailed: string[];
	/** Mesh error of the run's mesh per quantity (from a mesh study of the setup). */
	meshErrors?: Partial<Record<PlanQuantity, number>>;
	/** Combined uncertainty per quantity (inputs and mesh; from an uncertainty study of the setup). */
	uncertainty?: Partial<Record<PlanQuantity, number>>;
	/** RMS of the sensors' residuals, K, when measurements exist. */
	sensorRmsK?: number;
	/** The temperature rises are measured from this, °C. */
	referenceC: number;
}

export type LimitStatus = "pass" | "fail" | "tooClose" | "noLimit" | "notComputed";
export type AccuracyStatus = "met" | "notMet" | "notAssessed" | "noRequirement";

export interface TargetVerdict {
	quantity: PlanQuantity;
	label: string;
	unit: string;
	value?: number;
	band?: number;
	bandSource?: "uncertainty study" | "mesh study";
	limit: LimitStatus;
	/** Distance to the limit, in the quantity's unit (positive: on the safe side). */
	margin?: number;
	accuracy: AccuracyStatus;
	meshError?: number;
	requiredAccuracy?: number;
	text: string;
}

export interface Acceptance {
	planVersion: number;
	overall: "accepted" | "fails" | "inconclusive" | "incomplete" | "rejected";
	targets: TargetVerdict[];
	missing: string[];
	reasons: string[];
}

export function acceptanceVerdict(plan: AnalysisPlan, ev: AcceptanceEvidence): Acceptance {
	const targets: TargetVerdict[] = plan.targets.map((t) => {
		const q = t.quantity;
		const value = ev.summary[q];
		const [lab, un, temperature] = QUANTITIES[q];
		const meshError = ev.meshErrors?.[q];
		const u = ev.uncertainty?.[q];
		const band = u ?? meshError;
		const bandSource = u !== undefined ? "uncertainty study" as const : meshError !== undefined ? "mesh study" as const : undefined;
		const base = { quantity: q, label: lab, unit: un, ...(meshError !== undefined ? { meshError } : {}) };
		if (value === undefined || !Number.isFinite(value)) return { ...base, limit: "notComputed" as const, accuracy: "notAssessed" as const, text: `${lab}: not computed by this run (another geometry or physics gives it).` };
		let limit: LimitStatus = "noLimit";
		let margin: number | undefined;
		const b = band ?? 0;
		if (t.max !== undefined || t.min !== undefined) {
			const up = t.max !== undefined ? t.max - value : Infinity;
			const down = t.min !== undefined ? value - t.min : Infinity;
			margin = Math.min(up, down);
			limit = margin - b >= 0 ? "pass" : margin + b < 0 ? "fail" : "tooClose";
		}
		const delta = temperature ? Math.abs(value - ev.referenceC) : Math.abs(value);
		const required = t.accuracy ? (t.accuracy.abs ?? (delta * (t.accuracy.rel ?? 0)) / 100) : undefined;
		const accuracy: AccuracyStatus = required === undefined ? "noRequirement" : meshError === undefined ? "notAssessed" : meshError <= required ? "met" : "notMet";
		const d = un === "°C" ? "K" : un;
		const parts = [`${lab} = ${g(value)} ${un}${band !== undefined ? ` ± ${g(band)} ${d} (${bandSource})` : ""}`];
		if (limit !== "noLimit") parts.push(`${t.max !== undefined ? `limit ≤ ${t.max}` : `limit ≥ ${t.min}`} ${un}: ${limit === "pass" ? `passes with ${g(margin!)} ${d} margin` : limit === "fail" ? `FAILS by ${g(-margin!)} ${d}` : `too close to call (margin ${g(margin!)} ${d} within the ± ${g(b)} ${d} band)`}${band === undefined ? " (no uncertainty band yet)" : ""}`);
		if (required !== undefined) parts.push(accuracy === "met" ? `mesh error ${g(meshError!)} ${d} within the required ±${g(required)} ${d}` : accuracy === "notMet" ? `mesh error ${g(meshError!)} ${d} exceeds the required ±${g(required)} ${d}: refine the mesh` : `required accuracy ±${g(required)} ${d} not yet shown (no mesh study)`);
		return { ...base, value, ...(band !== undefined ? { band, bandSource } : {}), limit, ...(margin !== undefined && Number.isFinite(margin) ? { margin } : {}), accuracy, ...(required !== undefined ? { requiredAccuracy: required } : {}), text: parts.join("; ") + "." };
	});

	const missing: string[] = [];
	const reasons: string[] = [];
	for (const need of planEvidence(plan)) {
		if (need.kind === "meshStudy" && !ev.meshErrors) missing.push(`mesh study (${need.why})`);
		if (need.kind === "uncertainty" && need.required && !ev.uncertainty) missing.push(`uncertainty study (${need.why})`);
		if (need.kind === "validation" && ev.sensorRmsK === undefined) missing.push("sensor readings with measured values (read_sensors)");
	}
	// Small margins without an uncertainty study: below three mesh errors, or 5 % of the value (rise).
	if (plan.evidence.uncertainty === "ifClose" && !ev.uncertainty) {
		const close = targets.filter((t) => t.margin !== undefined && t.margin >= 0 && t.value !== undefined && t.margin < Math.max(3 * (t.meshError ?? 0), 0.05 * (QUANTITIES[t.quantity][2] ? Math.abs(t.value - ev.referenceC) : Math.abs(t.value))));
		if (close.length) missing.push(`uncertainty study (small margin on ${close.map((t) => t.label).join(", ")})`);
	}
	if (ev.checksFailed.length) reasons.push(`Verification checks failed (${ev.checksFailed.join(", ")}): the run's numbers cannot be judged.`);
	const failed = targets.filter((t) => t.limit === "fail");
	if (failed.length) reasons.push(`Fails ${failed.map((t) => t.label).join(", ")}.`);
	const validationFails = plan.evidence.validation && ev.sensorRmsK !== undefined && ev.sensorRmsK > plan.evidence.validation.maxRmsK;
	if (validationFails) reasons.push(`Sensors disagree: RMS ${g(ev.sensorRmsK!)} K against the allowed ${plan.evidence.validation!.maxRmsK} K (calibrate or check the setup).`);
	const close = targets.filter((t) => t.limit === "tooClose");
	if (close.length) reasons.push(`Too close to call: ${close.map((t) => t.label).join(", ")}.`);
	const rough = targets.filter((t) => t.accuracy === "notMet");
	if (rough.length) reasons.push(`Mesh error above the required accuracy: ${rough.map((t) => t.label).join(", ")}.`);
	if (missing.length) reasons.push(`Missing evidence: ${missing.join("; ")}.`);
	const overall: Acceptance["overall"] = ev.checksFailed.length ? "rejected" : failed.length || validationFails ? "fails" : missing.length ? "incomplete" : close.length || rough.length ? "inconclusive" : "accepted";
	if (overall === "accepted") reasons.push("Every target is met with the evidence the plan asks for.");
	return { planVersion: plan.version, overall, targets, missing, reasons };
}

export function planText(plan: AnalysisPlan): string[] {
	const t = (x: PlanTarget) => `${label(x.quantity)} [${x.quantity}]${x.max !== undefined ? ` ≤ ${x.max} ${unit(x.quantity)}` : ""}${x.min !== undefined ? ` ≥ ${x.min} ${unit(x.quantity)}` : ""}${x.accuracy ? `, accurate to ${x.accuracy.abs !== undefined ? `±${x.accuracy.abs} ${unit(x.quantity) === "°C" ? "K" : unit(x.quantity)}` : `±${x.accuracy.rel} %`}` : ""}${x.why ? ` (${x.why})` : ""}`;
	return [
		`Plan v${plan.version}: ${plan.question}${plan.decision ? ` Decides: ${plan.decision}.` : ""}`,
		...plan.targets.map((x) => `- ${t(x)}`),
		`Evidence: ${planEvidence(plan).map((e) => `${e.kind}${e.required ? "" : " (if needed)"}: ${e.why}`).join(" ") || "the run's own checks."}`,
	];
}

export function acceptanceText(a: Acceptance): string[] {
	const word = { accepted: "ACCEPTED", fails: "FAILS THE PLAN", inconclusive: "INCONCLUSIVE", incomplete: "INCOMPLETE", rejected: "REJECTED" }[a.overall];
	return [`Against plan v${a.planVersion}: ${word}. ${a.reasons.join(" ")}`, ...a.targets.map((t) => `- ${t.text}`)];
}
