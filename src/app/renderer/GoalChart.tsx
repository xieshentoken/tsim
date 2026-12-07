/**
 * A study judged by goals: each verified run as a dot, the objective (y) against the first limit's
 * quantity (x), with the limit drawn and its allowed side shaded. Runs that meet every limit are
 * filled dots, runs that miss one are hollow rings (shape as well as colour). Hover a dot for its
 * numbers; the table above lists every value.
 */
import { useState } from "react";
import { evaluateGoals, GOAL_INFO, type GoalValues } from "../../engine/goals.ts";
import type { Study, VariantResult } from "../../engine/study.ts";

const W = 480;
const H = 230;
const M = { left: 56, right: 16, top: 14, bottom: 38 };
const MET = "#15803d";
const MISSED = "#b45309";

const fmt = (x: number) => String(Number(x.toPrecision(4)));

/** About five round ticks over [lo, hi]. */
function ticks(lo: number, hi: number): number[] {
	const span = hi - lo || Math.abs(hi) || 1;
	const raw = span / 5;
	const mag = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw)!;
	const out: number[] = [];
	for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9 * span; t += step) out.push(Number(t.toPrecision(10)));
	return out;
}

export function GoalChart({ study, best }: { study: Study; best?: VariantResult }) {
	const goals = study.goals;
	const [hover, setHover] = useState<number>();
	const limit = goals?.limits[0];
	if (!goals || !limit) return null;
	const xq = limit.quantity;
	const yq = goals.objective.quantity;
	const pts = study.variants
		.map((v, i) => ({ v, i, x: (v.summary as GoalValues | undefined)?.[xq], y: (v.summary as GoalValues | undefined)?.[yq] }))
		.filter((p): p is { v: VariantResult; i: number; x: number; y: number } => p.v.verified === true && p.x !== undefined && p.y !== undefined);
	if (pts.length === 0) return null;

	const bounds = [limit.max, limit.min].filter((b): b is number => b !== undefined);
	const xs = [...pts.map((p) => p.x), ...bounds];
	const ys = pts.map((p) => p.y);
	const pad = (lo: number, hi: number) => {
		const s = hi - lo || Math.abs(hi) * 0.1 || 1;
		return [lo - 0.08 * s, hi + 0.08 * s] as const;
	};
	const [x0, x1] = pad(Math.min(...xs), Math.max(...xs));
	const [y0, y1] = pad(Math.min(...ys), Math.max(...ys));
	const sx = (x: number) => M.left + ((x - x0) / (x1 - x0)) * (W - M.left - M.right);
	const sy = (y: number) => H - M.bottom - ((y - y0) / (y1 - y0)) * (H - M.top - M.bottom);
	const xi = GOAL_INFO[xq];
	const yi = GOAL_INFO[yq];
	const shown = hover !== undefined ? pts.find((p) => p.i === hover) : undefined;

	return (
		<figure className="goal-chart">
			<figcaption className="small">
				<strong>{yi.label}</strong> against <strong>{xi.label}</strong>, one dot per verified run
				<span className="goal-legend">
					<span><svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="5" fill={MET} /></svg> meets every limit</span>
					<span><svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="#fff" stroke={MISSED} strokeWidth="2" /></svg> misses a limit</span>
				</span>
			</figcaption>
			<div className="goal-plot">
				<svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${yi.label} against ${xi.label} for ${pts.length} runs`}>
					{/* The allowed side of the limit, then the limit itself. */}
					{limit.max !== undefined && <rect x={M.left} y={M.top} width={Math.max(0, sx(limit.max) - M.left)} height={H - M.top - M.bottom} fill={MET} opacity="0.06" />}
					{limit.min !== undefined && <rect x={sx(limit.min)} y={M.top} width={Math.max(0, W - M.right - sx(limit.min))} height={H - M.top - M.bottom} fill={MET} opacity="0.06" />}
					{ticks(y0, y1).map((t) => (
						<g key={`y${t}`}>
							<line x1={M.left} x2={W - M.right} y1={sy(t)} y2={sy(t)} stroke="#eceef1" />
							<text x={M.left - 6} y={sy(t) + 4} textAnchor="end" className="axis-text">{fmt(t)}</text>
						</g>
					))}
					{ticks(x0, x1).map((t) => (
						<text key={`x${t}`} x={sx(t)} y={H - M.bottom + 16} textAnchor="middle" className="axis-text">{fmt(t)}</text>
					))}
					<line x1={M.left} x2={W - M.right} y1={H - M.bottom} y2={H - M.bottom} stroke="#c9ced5" />
					{bounds.map((b) => (
						<g key={`b${b}`}>
							<line x1={sx(b)} x2={sx(b)} y1={M.top} y2={H - M.bottom} stroke="#67707b" strokeWidth="2" strokeDasharray="5 4" />
							<text x={sx(b) + 4} y={M.top + 10} className="axis-text">limit {fmt(b)} {xi.unit}</text>
						</g>
					))}
					<text x={(M.left + W - M.right) / 2} y={H - 6} textAnchor="middle" className="axis-label">{xi.label} ({xi.unit})</text>
					<text x={12} y={(M.top + H - M.bottom) / 2} transform={`rotate(-90 12 ${(M.top + H - M.bottom) / 2})`} textAnchor="middle" className="axis-label">{yi.label} ({yi.unit})</text>
					{pts.map((p) => {
						const met = evaluateGoals(goals, p.v.summary as GoalValues).feasible === true;
						const label = p.i === 0 && /^baseline/.test(p.v.label) ? "baseline" : p.v === best ? "best" : undefined;
						return (
							<g key={p.i} onMouseEnter={() => setHover(p.i)} onMouseLeave={() => setHover(undefined)} onFocus={() => setHover(p.i)} onBlur={() => setHover(undefined)} tabIndex={0} aria-label={`${p.v.label}: ${fmt(p.y)} ${yi.unit}, ${fmt(p.x)} ${xi.unit}, ${met ? "meets every limit" : "misses a limit"}`}>
								<circle cx={sx(p.x)} cy={sy(p.y)} r="12" fill="transparent" />
								{met ? <circle cx={sx(p.x)} cy={sy(p.y)} r="5.5" fill={MET} stroke="#fff" strokeWidth="2" /> : <circle cx={sx(p.x)} cy={sy(p.y)} r="4.5" fill="#fff" stroke={MISSED} strokeWidth="2.5" />}
								{label && (
									// Near the right edge the label goes on the dot's left, so it is never cut off.
									<text x={sx(p.x) > W - M.right - 70 ? sx(p.x) - 9 : sx(p.x) + 9} y={sy(p.y) - 7} textAnchor={sx(p.x) > W - M.right - 70 ? "end" : "start"} className="point-label">
										{label}
									</text>
								)}
							</g>
						);
					})}
				</svg>
				{shown && (
					<div className="goal-tip" style={{ left: `${(sx(shown.x) / W) * 100}%`, top: `${(sy(shown.y) / H) * 100}%` }} role="tooltip">
						<strong>{shown.i + 1}. {shown.v.label}</strong>
						<div>{yi.label}: {fmt(shown.y)} {yi.unit}</div>
						<div>{xi.label}: {fmt(shown.x)} {xi.unit}</div>
						<div className="muted">{evaluateGoals(goals, shown.v.summary as GoalValues).feasible ? "Meets every limit" : "Misses a limit"}</div>
					</div>
				)}
			</div>
		</figure>
	);
}
