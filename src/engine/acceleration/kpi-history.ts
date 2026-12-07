/** Durable scalar evidence for the existing adaptive optimiser. Fields use dataset.ts instead. */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { VariableInput } from "../optimize.ts";
import type { Planner, Study, VariantResult } from "../study.ts";

export interface KpiHistoryContext { schemaVersion: 1; familyHash: string; variables: VariableInput[]; projectDir: string }
interface KpiEvidence {
	schemaVersion: 1; fidelity: "verified-solver-kpi"; familyHash: string;
	studyId: string; runId: string; recordedAt: string; variant: VariantResult; digest: string;
}
const canonical = (value: unknown): string => JSON.stringify(value, function (_key, item: unknown) {
	return item && typeof item === "object" && !Array.isArray(item)
		? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item;
});
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

/** Strict family identity: only explicitly varied values, title and objective are removed. */
export async function kpiHistoryContext(projectDir: string, base: SimulationSpec, variables: VariableInput[]): Promise<KpiHistoryContext> {
	const invariant = structuredClone(base) as unknown as Record<string, unknown>;
	delete invariant.title; delete invariant.goals;
	for (const variable of variables) for (const path of variable.paths) {
		if (!Value.Pointer.Has(invariant, path)) throw new Error(`KPI history variable is absent: ${path}`);
		Value.Pointer.Set(invariant, path, { thermalVariable: variable.name });
	}
	let geometryHash: string | undefined;
	if (base.geometry.kind === "cad") {
		const hash = createHash("sha256");
		for await (const block of createReadStream(resolve(projectDir, base.geometry.file))) hash.update(block);
		geometryHash = hash.digest("hex");
	}
	return { schemaVersion: 1, projectDir, variables: structuredClone(variables), familyHash: digest({ invariant, variables, geometryHash }) };
}

function eligible(variant: VariantResult, variables: VariableInput[]): boolean {
	if (variant.state !== "converged" || !variant.verified || !variant.runId || !variant.point || !variant.summary ||
		variant.warnings?.length || variant.failedChecks?.length || !variant.hand || !Number.isFinite(variant.hand.ref)) return false;
	if (!Object.keys(variant.summary).length || Object.values(variant.summary).some(v => v !== undefined && !Number.isFinite(v))) return false;
	for (const variable of variables) {
		const value = variant.point[variable.name];
		if (!variable.values && !variable.materials && (typeof value !== "number" || !Number.isFinite(value) ||
			variable.min === undefined || variable.max === undefined || value < variable.min || value > variable.max)) return false;
		if (variable.values && !variable.values.some(v => (typeof v === "object" ? JSON.stringify(v) : String(v)) === String(value))) return false;
		if (variable.materials && typeof value !== "string") return false;
	}
	return Object.values(variant.hand.values).every(v => v === undefined || Number.isFinite(v));
}

/** Prior rows inform prediction only. They never consume this study's run budget or replace its baseline. */
export function loadKpiHistory(context: KpiHistoryContext, maxRows = 200): { variants: VariantResult[]; warnings: string[] } {
	const dir = join(context.projectDir, ".thermal", "acceleration", "kpi-history", context.familyHash);
	if (!existsSync(dir)) return { variants: [], warnings: [] };
	const variants: VariantResult[] = [], warnings: string[] = [];
	const seen = new Set<string>();
	for (const name of readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort().reverse()) {
		try {
			const row = JSON.parse(readFileSync(join(dir, name), "utf8")) as KpiEvidence;
			const { digest: checksum, ...body } = row;
			if (row.schemaVersion !== 1 || row.fidelity !== "verified-solver-kpi" || row.familyHash !== context.familyHash ||
				checksum !== digest(body) || row.runId !== row.variant.runId || !eligible(row.variant, context.variables)) throw new Error("identity, checksum or quality mismatch");
			if (!seen.has(row.runId)) { seen.add(row.runId); variants.push(structuredClone(row.variant)); }
			if (variants.length >= maxRows) break;
		} catch { warnings.push(`Ignored damaged or ineligible KPI evidence ${name}.`); }
	}
	return { variants, warnings };
}

export function recordKpiHistory(context: KpiHistoryContext, study: Study): void {
	const dir = join(context.projectDir, ".thermal", "acceleration", "kpi-history", context.familyHash);
	for (const variant of study.variants.filter(v => eligible(v, context.variables))) {
		mkdirSync(dir, { recursive: true });
		const path = join(dir, `${digest({ studyId: study.id, runId: variant.runId })}.json`);
		const body: Omit<KpiEvidence, "digest"> = { schemaVersion: 1, fidelity: "verified-solver-kpi", familyHash: context.familyHash,
			studyId: study.id, runId: variant.runId!, recordedAt: new Date().toISOString(), variant: structuredClone(variant) };
		try { writeFileSync(path, `${JSON.stringify({ ...body, digest: digest(body) }, null, 2)}\n`, { flag: "wx", mode: 0o600 }); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	}
}

export function withKpiHistory(context: KpiHistoryContext | undefined, next: Planner): Planner {
	return async study => {
		if (context) {
			try { recordKpiHistory(context, study); }
			catch (error) {
				// A full disk must not turn a scalar-cache failure into a failed physical solve.
				if (study.optimization) study.optimization.status = `KPI history not saved: ${String(error)}`;
			}
		}
		return next(study);
	};
}
