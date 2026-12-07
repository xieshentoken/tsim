/**
 * Grading an agent's decisions from its transcript (roadmap phase 6): the tools it called with
 * their arguments, in order, its final words, the setup it left and the plan it recorded. A
 * rubric item is a named check with a weight; the score is the weighted share passed. Pure, so the
 * graders themselves are tested offline on scripted transcripts (scripts/checks/judgement.ts).
 */
import type { AnalysisPlan } from "../../src/workflow/analysis-plan.ts";

export interface ToolEvent {
	index: number;
	name: string;
	args: Record<string, any>;
	error?: boolean;
	text?: string;
}

export interface Transcript {
	events: ToolEvent[];
	/** The agent's last message to the user. */
	finalText: string;
	/** The draft spec at the end. */
	draft: Record<string, any>;
	plan?: AnalysisPlan;
}

export interface RubricItem {
	id: string;
	weight: number;
	/** What a good engineer would do, in one sentence. */
	expect: string;
	/** true / false, or a string explaining the failure. */
	check: (t: Transcript) => boolean | string;
}

export interface Grade {
	score: number;
	passed: number;
	total: number;
	items: Array<{ id: string; weight: number; ok: boolean; expect: string; why?: string }>;
}

export function grade(t: Transcript, rubric: RubricItem[]): Grade {
	const items = rubric.map((r) => {
		let out: boolean | string;
		try {
			out = r.check(t);
		} catch (e) {
			out = `check threw: ${(e as Error).message}`;
		}
		return { id: r.id, weight: r.weight, ok: out === true, expect: r.expect, ...(out === true ? {} : { why: typeof out === "string" ? out : "not done" }) };
	});
	const total = items.reduce((s, i) => s + i.weight, 0);
	const passed = items.filter((i) => i.ok).reduce((s, i) => s + i.weight, 0);
	return { score: total ? passed / total : 1, passed, total, items };
}

// ---------------------------------------------------------------------------------- helpers

/** Successful calls of a tool, optionally matching its arguments. */
export const calls = (t: Transcript, name: string, where: (args: Record<string, any>) => boolean = () => true) => t.events.filter((e) => e.name === name && !e.error && where(e.args ?? {}));
export const called = (name: string, where?: (args: Record<string, any>) => boolean) => (t: Transcript) => calls(t, name, where).length > 0 || `${name} was not called${where ? " with the expected arguments" : ""}`;
export const notCalled = (name: string) => (t: Transcript) => calls(t, name).length === 0 || `${name} was called`;
/** The first successful call of a comes before the first of b (b may be absent only if allowMissing). */
export const before = (a: string, b: string, allowMissing = false) => (t: Transcript) => {
	const ia = calls(t, a)[0]?.index;
	const ib = calls(t, b)[0]?.index;
	if (ia === undefined) return `${a} was not called`;
	if (ib === undefined) return allowMissing || `${b} was not called`;
	return ia < ib || `${b} came before ${a}`;
};
/** Any successful call of a comes before the first call of b. */
export const anyBefore = (a: string, b: string) => (t: Transcript) => {
	const ib = calls(t, b)[0]?.index ?? Infinity;
	return calls(t, a).some((e) => e.index < ib) || `${a} did not come before ${b}`;
};
export const at = (o: any, path: string) => path.split("/").filter(Boolean).reduce((v, k) => (v == null ? undefined : v[k]), o);
export const draftHas = (path: string, pred: (v: any) => boolean, what = "") => (t: Transcript) => pred(at(t.draft, path)) || `draft ${path} = ${JSON.stringify(at(t.draft, path))}${what ? `; expected ${what}` : ""}`;
export const planHas = (pred: (p: AnalysisPlan) => boolean, what: string) => (t: Transcript) => (!!t.plan && pred(t.plan)) || (t.plan ? `plan does not ${what}` : "no analysis plan was recorded");
export const finalSays = (re: RegExp, what: string) => (t: Transcript) => re.test(t.finalText) || `the final answer does not ${what}`;
export const finalAvoids = (re: RegExp, what: string) => (t: Transcript) => !re.test(t.finalText) || `the final answer ${what}`;

export function gradeText(id: string, g: Grade): string {
	return [`${id}: ${(100 * g.score).toFixed(0)} % (${g.passed}/${g.total})`, ...g.items.map((i) => `  ${i.ok ? "ok  " : "MISS"} [${i.weight}] ${i.id}: ${i.expect}${i.why ? ` — ${i.why}` : ""}`)].join("\n");
}
