/**
 * The decision log of one task: what was decided at each stage, by whom, why, and on which
 * evidence. The agent records its judgement calls (record_decision); the app records the user's
 * confirmations and choices as they happen. The report (phase 1) cites these entries, so every
 * entry names its evidence: evidence IDs, file hashes, run IDs, user message IDs or source URLs.
 *
 * Append-only JSON lines in <project>/.thermal/decisions/<taskId>.jsonl.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { STAGES, type StageId } from "./stages.ts";

export const DECISION_KINDS = ["decision", "assumption", "finding", "user-confirmation"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export interface DecisionEntry {
	id: string;
	at: string;
	stage: StageId;
	/** decision: a choice between alternatives; assumption: a value or simplification taken without
	 * proof; finding: an observation that shapes later steps; user-confirmation: the user approved. */
	kind: DecisionKind;
	by: "agent" | "user" | "app";
	summary: string;
	rationale?: string;
	alternatives?: string[];
	evidence: string[];
	specHash?: string;
}

export type DecisionInput = Omit<DecisionEntry, "id" | "at">;

const LIMITS = { summary: 500, rationale: 4000, item: 400, items: 32 };

function problems(input: DecisionInput): string[] {
	const out: string[] = [];
	if (!STAGES.includes(input.stage)) out.push(`Unknown stage '${input.stage}'. Stages: ${STAGES.join(", ")}.`);
	if (!DECISION_KINDS.includes(input.kind)) out.push(`Unknown kind '${input.kind}'.`);
	if (!["agent", "user", "app"].includes(input.by)) out.push(`Unknown author '${input.by}'.`);
	if (input.kind === "user-confirmation" && input.by === "agent") out.push("Only the app records the user's confirmations; the agent cannot.");
	if (!input.summary?.trim() || input.summary.length > LIMITS.summary) out.push(`The summary must be one sentence of 1–${LIMITS.summary} characters.`);
	if (input.rationale !== undefined && input.rationale.length > LIMITS.rationale) out.push(`The rationale is longer than ${LIMITS.rationale} characters.`);
	if ((input.kind === "decision" || input.kind === "assumption") && input.by === "agent" && !input.rationale?.trim()) out.push("A decision or assumption needs its rationale.");
	for (const [name, list] of [["evidence", input.evidence], ["alternatives", input.alternatives ?? []]] as const) {
		if (!Array.isArray(list) || list.length > LIMITS.items || list.some((x) => typeof x !== "string" || !x.trim() || x.length > LIMITS.item)) out.push(`${name}: at most ${LIMITS.items} non-empty items of ≤ ${LIMITS.item} characters.`);
	}
	if (input.by === "agent" && !input.evidence?.length) out.push("Name the evidence: an evidence ID, file hash, run ID, the user's message, or a source URL.");
	return out;
}

export class DecisionLog {
	readonly file: string;
	readonly taskId: string;
	private readonly dir: string;

	constructor(projectDir: string, taskId: string) {
		this.taskId = taskId;
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("Invalid task ID for the decision log.");
		this.dir = join(projectDir, ".thermal", "decisions");
		this.file = join(this.dir, `${taskId}.jsonl`);
	}

	list(): DecisionEntry[] {
		if (!existsSync(this.file)) return [];
		const out: DecisionEntry[] = [];
		for (const line of readFileSync(this.file, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line) as DecisionEntry;
				if (entry && typeof entry.id === "string" && STAGES.includes(entry.stage)) out.push(entry);
			} catch {
				// A torn last line after a crash is skipped; earlier entries stay readable.
			}
		}
		return out;
	}

	append(input: DecisionInput): DecisionEntry {
		const issues = problems(input);
		if (issues.length) throw new Error(issues.join(" "));
		const entry: DecisionEntry = {
			id: randomUUID(),
			at: new Date().toISOString(),
			stage: input.stage,
			kind: input.kind,
			by: input.by,
			summary: input.summary.trim(),
			...(input.rationale?.trim() ? { rationale: input.rationale.trim() } : {}),
			...(input.alternatives?.length ? { alternatives: input.alternatives } : {}),
			evidence: input.evidence ?? [],
			...(input.specHash ? { specHash: input.specHash } : {}),
		};
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		if (!lstatSync(this.dir).isDirectory() || realpathSync(this.dir) !== this.dir) throw new Error("The decision log folder must be a local directory inside the project.");
		appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		return entry;
	}

	/** Records without letting a logging problem break the action it describes. */
	note(input: DecisionInput): DecisionEntry | undefined {
		try {
			return this.append(input);
		} catch {
			return undefined;
		}
	}
}

export function decisionsText(entries: DecisionEntry[], limit = 12): string {
	if (!entries.length) return "No decisions recorded yet.";
	const shown = entries.slice(-limit);
	return [
		...(entries.length > shown.length ? [`(${entries.length - shown.length} earlier entries not shown)`] : []),
		...shown.map((d) => `${d.at.slice(0, 16).replace("T", " ")} ${d.stage}/${d.kind} by ${d.by}: ${d.summary}${d.rationale ? ` Why: ${d.rationale}` : ""}${d.evidence.length ? ` [${d.evidence.join("; ")}]` : ""}`),
	].join("\n");
}
