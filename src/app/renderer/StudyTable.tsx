/**
 * A study's variants side by side. Filter by a pressure-drop limit (the pump's
 * budget) and by verification, sort by any column; the coolest verified
 * variant within the limit is highlighted.
 */
import { useMemo, useState } from "react";
import type { Study, VariantResult } from "../../engine/study.ts";
import { hotKey as hotKeyOf, studyColumns, type SummaryKey } from "../../engine/study-columns.ts";
import { better, evaluateGoals, evaluationText, goalsText, type GoalValues } from "../../engine/goals.ts";
import { GoalChart } from "./GoalChart.tsx";

type Key = SummaryKey;

const signed = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(2)}`;

function status(v: VariantResult): string {
	if (v.state === "converged" || v.state === "stopped") return v.state + " · " + (v.verified === true ? (v.warnings?.length ? "verified, with notes" : "verified") : v.verified === false ? "checks failed" : "not checked");
	return v.state;
}

export function StudyTable({ study }: { study: Study }) {
	const COLUMNS = studyColumns(study);
	const materials = study.variants.some((v) => v.material);
	const estimates = study.variants.some((v) => v.estimate);
	// A material comparison: the change of the judged temperature against the baseline (first variant).
	const baseline = study.compare ? study.variants[0] : undefined;
	const [sortKey, setSortKey] = useState<Key>(COLUMNS[0]?.key ?? "maxSurfaceC");
	const [ascending, setAscending] = useState(true);
	const [maxDp, setMaxDp] = useState("");
	const [verifiedOnly, setVerifiedOnly] = useState(false);

	const rows = useMemo(() => {
		const limit = Number(maxDp);
		return study.variants
			.filter((v) => !verifiedOnly || v.verified)
			.filter((v) => !(maxDp && limit > 0) || (v.summary?.pressureDropPa !== undefined && v.summary.pressureDropPa <= limit))
			.sort((a, b) => {
				const x = a.summary?.[sortKey];
				const y = b.summary?.[sortKey];
				if (x === undefined) return 1;
				if (y === undefined) return -1;
				return ascending ? x - y : y - x;
			});
	}, [study, sortKey, ascending, maxDp, verifiedOnly]);
	const hotKey: Key = hotKeyOf(study);
	const hotLabel = COLUMNS.find((c) => c.key === hotKey)?.label.replace(/ °C$/, "") ?? "temperature";
	// With goals: the best verified row that meets every limit, by the objective; else the coolest.
	const goals = study.goals;
	const judged = (v: VariantResult) => (goals && v.summary ? evaluateGoals(goals, v.summary as GoalValues) : undefined);
	const best = goals
		? study.variants.filter((v) => v.verified && judged(v)?.feasible && judged(v)?.objective !== undefined).reduce<VariantResult | undefined>((a, v) => (!a || better(goals, judged(v)!.objective!, judged(a)!.objective!) ? v : a), undefined)
		: rows.filter((v) => v.verified && v.summary?.[hotKey] !== undefined).sort((a, b) => a.summary![hotKey]! - b.summary![hotKey]!)[0];
	const done = study.variants.filter((v) => !["queued", "meshing", "running"].includes(v.state)).length;

	const header = (c: (typeof COLUMNS)[number]) => (
		<th key={c.key} className="num" aria-sort={c.key === sortKey ? ascending ? "ascending" : "descending" : "none"}>
			<button
				className="sort"
				aria-label={`Sort by ${c.label}`}
				onClick={() => (c.key === sortKey ? setAscending(!ascending) : (setSortKey(c.key), setAscending(true)))}
			>
				{c.label} {c.key === sortKey ? (ascending ? "▲" : "▼") : ""}
			</button>
		</th>
	);

	return (
		<div className="study">
			<h3>
				{study.title} <span className="muted small">({done}/{study.variants.length}{study.optimization ? ` of up to ${study.optimization.budgetRuns}` : ""} done, {study.state})</span>
			</h3>
			{goals && <p className="small">Goals: {goalsText(goals)}</p>}
			{study.optimization && <p className="small muted">{study.optimization.ended ?? study.optimization.status}</p>}
			<div className="row study-filters">
				<label>
					Pressure drop at most <input type="number" min="0" value={maxDp} placeholder="any" onChange={(e) => setMaxDp(e.target.value)} /> Pa
				</label>
				<label>
					<input type="checkbox" checked={verifiedOnly} onChange={(e) => setVerifiedOnly(e.target.checked)} /> verified only
				</label>
			</div>
			<table className="metrics study-table">
				<thead>
					<tr>
						<th>Variant</th>
						{materials && <th>Material</th>}
						{estimates && <th className="num" title="Hand estimate (1D network), known before the run">Hand est.</th>}
						{COLUMNS.map(header)}
						{baseline && <th className="num">Δ {hotLabel} K</th>}
						{goals && <th>Limits</th>}
						<th>Status</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((v) => (
						<tr key={v.label} className={v === best ? "best" : ""} title={[v.reason, v.message ?? [...(v.failedChecks ?? []), ...(v.warnings ?? [])].join("\n")].filter(Boolean).join("\n\n")}>
							<td>
								{v.label}
								{v === best && <span className="badge badge-recommended">{goals ? "best" : "coolest"}</span>}
							</td>
							{materials && <td>{v.material ?? "–"}</td>}
							{estimates && (
								<td className="num muted" title={v.estimate ? `${v.estimate.label}: ${v.estimate.low.toFixed(1)}–${v.estimate.high.toFixed(1)} ${v.estimate.unit}` : undefined}>
									{v.estimate ? `${v.estimate.value.toFixed(1)} ${v.estimate.unit}` : "–"}
								</td>
							)}
							{COLUMNS.map((c) => (
								<td key={c.key} className="num">
									{v.summary?.[c.key] !== undefined ? v.summary[c.key]!.toFixed(c.digits) : "–"}
								</td>
							))}
							{baseline && (
								<td className="num">
									{v === baseline ? "baseline" : v.summary?.[hotKey] !== undefined && baseline.summary?.[hotKey] !== undefined ? signed(v.summary[hotKey]! - baseline.summary[hotKey]!) : "–"}
								</td>
							)}
							{goals && (
								<td title={judged(v) ? evaluationText(goals, judged(v)!) : undefined}>
									{judged(v)?.feasible === true ? "✓ met" : judged(v)?.feasible === false ? <span className="warn">✗ missed</span> : "–"}
								</td>
							)}
							<td className={v.state === "failed" || v.state === "diverged" || (v.verified === false) ? "warn" : ""}>
								{status(v)}
								{v.state === "running" && v.iteration ? ` (${v.iteration})` : ""}
							</td>
						</tr>
					))}
				</tbody>
			</table>
			{rows.length < study.variants.length && <p className="muted small">{study.variants.length - rows.length} variant(s) hidden by the filters.</p>}
			{goals && <GoalChart study={study} best={best} />}
			{study.optimization && (
				<details className="small">
					<summary>Why each candidate was picked</summary>
					<ol className="review-list">
						{study.variants.map((v) => (
							<li key={v.label}>
								<strong>{v.label}</strong>: {v.reason ?? "–"}
							</li>
						))}
					</ol>
				</details>
			)}
		</div>
	);
}
