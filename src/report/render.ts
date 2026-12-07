/**
 * A report as one self-contained HTML file: inline CSS and figures, A4 print styles for the PDF.
 * Rendered from ReportData alone; every string is escaped. Pure.
 */
import { formatNumber, formatValue, type ReportData, type ReportRow, type ReportValue } from "./model.ts";
import { t } from "./i18n.ts";

export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function table(head: string[], rows: ReportRow[], cls = ""): string {
	if (!rows.length) return "";
	return `<table class="${cls}"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr><th scope="row">${esc(r.label)}</th>${r.cells.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

/** Paragraphs separated by blank lines; lines starting with "- " become a list; **bold**. */
function prose(text: string): string {
	const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
	return text
		.split(/\n\s*\n/)
		.map((block) => {
			const lines = block.split("\n").filter((l) => l.trim());
			if (lines.length && lines.every((l) => /^\s*[-•]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*[-•]\s+/, ""))}</li>`).join("")}</ul>`;
			return `<p>${lines.map(inline).join("<br>")}</p>`;
		})
		.join("");
}

const CSS = `
.simulation td, .simulation th {overflow-wrap:anywhere}
@media print {.simulation td, .simulation th {font-size:9pt}}
:root { --ink:#19273b; --muted:#5b6b80; --line:#dce4ee; --soft:#f6f8fb; --pass:#166534; --warn:#92400e; --fail:#b4232c; --accent:#c2410c; }
* { box-sizing: border-box; }
body { margin: 0; color: var(--ink); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif; background: #fff; }
main { max-width: 920px; margin: 0 auto; padding: 32px 28px 64px; }
header { border-bottom: 2px solid var(--ink); padding-bottom: 12px; margin-bottom: 20px; }
header .kicker { color: var(--accent); font-weight: 700; letter-spacing: .02em; text-transform: uppercase; font-size: 12px; }
h1 { font-size: 26px; margin: 4px 0 8px; }
h2 { font-size: 19px; margin: 30px 0 10px; padding-bottom: 4px; border-bottom: 1px solid var(--line); }
h3 { font-size: 15px; margin: 18px 0 6px; }
.meta { color: var(--muted); font-size: 13px; }
.badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-weight: 600; font-size: 12.5px; border: 1px solid currentColor; }
.badge.verified { color: var(--pass); } .badge.notes { color: var(--warn); }
table { border-collapse: collapse; width: 100%; margin: 6px 0 12px; font-size: 13px; }
th, td { text-align: left; vertical-align: top; padding: 5px 8px; border-bottom: 1px solid var(--line); }
thead th { color: var(--muted); font-weight: 600; border-bottom: 1px solid var(--ink); }
tbody th { font-weight: 600; }
td.num, th.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.key-results td.num { font-size: 15px; font-weight: 700; }
.status-pass { color: var(--pass); font-weight: 600; } .status-warning { color: var(--warn); font-weight: 600; } .status-fail { color: var(--fail); font-weight: 600; } .status-notApplicable { color: var(--muted); }
.met { color: var(--pass); font-weight: 600; } .missed { color: var(--fail); font-weight: 600; }
figure { margin: 12px 0 18px; break-inside: avoid; }
figure img { width: 100%; height: auto; border: 1px solid var(--line); }
figcaption { color: var(--muted); font-size: 12.5px; margin-top: 4px; }
.narrative { background: var(--soft); border-left: 3px solid var(--accent); padding: 4px 16px; }
.note { color: var(--muted); font-size: 12.5px; }
.detail { color: var(--muted); font-size: 12.5px; }
.provenance td { font-family: ui-monospace, Menlo, monospace; font-size: 12px; overflow-wrap: anywhere; }
.goal-chart figcaption { display: flex; gap: 12px; flex-wrap: wrap; }
.goal-legend { display: inline-flex; gap: 12px; }
.goal-plot svg { width: 100%; height: auto; }
.axis-text { font-size: 11px; fill: var(--muted); } .axis-label { font-size: 11.5px; fill: var(--ink); } .point-label { font-size: 11px; font-weight: 600; fill: var(--ink); }
@page { size: A4; margin: 16mm 14mm; }
@media print { main { padding: 0; max-width: none; } h2 { break-after: avoid; } tr, figure, .narrative { break-inside: avoid; } a { color: inherit; } }
`;

const statusCell = (lang: ReportData["language"], s: string) => `<td class="status-${esc(s)}">${esc(t(lang, s as never))}</td>`;
const byKey = (data: ReportData) => new Map(data.values.map((v) => [v.key, v]));

export function renderReportHtml(data: ReportData): string {
	const lang = data.language;
	const values = byKey(data);
	const narrative = (id: string) => data.narrative.find((s) => s.id === id);
	const section = (title: string, body: string) => (body.trim() ? `<section><h2>${esc(title)}</h2>${body}</section>` : "");
	const valueRows = (vs: ReportValue[]) => `<table class="results"><thead><tr><th>${esc(t(lang, "quantity"))}</th><th class="num">${esc(t(lang, "value"))}</th><th>${esc(t(lang, "where"))}</th></tr></thead><tbody>${vs.map((v) => `<tr><th scope="row">${esc(v.label)}</th><td class="num" data-key="${esc(v.key)}">${esc(formatValue(v))}</td><td class="detail">${esc(v.where ?? "")}</td></tr>`).join("")}</tbody></table>`;

	const head = `<header><div class="kicker">${esc(t(lang, "report"))}</div><h1>${esc(data.title)}</h1>
<div class="meta">${esc(t(lang, "created"))} ${esc(data.createdAt.slice(0, 16).replace("T", " "))} UTC · ${esc(data.scope.kind === "run" ? `${t(lang, "run")} ${data.scope.runId}` : `${t(lang, "study")} ${data.scope.studyId}`)} · ${esc(data.provenance.app)}</div>
<p><span class="badge ${data.status}">${esc(t(lang, data.status === "verified" ? "statusVerified" : "statusNotes"))}</span></p></header>`;

	const headline = data.headline.map((k) => values.get(k)).filter((v): v is ReportValue => !!v);
	const summary = narrative("summary");
	const summaryNote = data.provenance.workflow ? "workflowNarrativeNote" : data.provenance.savedRunSha256 ? "completedNarrativeNote" : "narrativeNote";
	const summaryBody = `${summary ? `<div class="narrative">${prose(summary.text)}</div><p class="note">${esc(t(lang, summaryNote))}</p>` : `<p class="note">${esc(t(lang, "noNarrative"))}</p>`}
${headline.length ? `<h3>${esc(t(lang, "keyResults"))}</h3><table class="key-results"><tbody>${headline.map((v) => `<tr><th scope="row">${esc(v.label)}${v.where ? ` <span class="detail">(${esc(v.where)})</span>` : ""}</th><td class="num" data-key="${esc(v.key)}">${esc(formatValue(v))}</td></tr>`).join("")}</tbody></table>` : ""}`;

	const g = data.goals;
	const goalsBody = g
		? `<p>${esc(g.text)}</p>${g.evaluation ? `<table><thead><tr><th>${esc(t(lang, "quantity"))}</th><th class="num">${esc(t(lang, "value"))}</th><th>${esc(t(lang, "status"))}</th></tr></thead><tbody>${g.evaluation.limits.map((l) => `<tr><th scope="row">${esc(l.quantity)} ${l.kind === "max" ? "≤" : "≥"} ${esc(formatNumber(l.bound))}</th><td class="num">${l.value === undefined ? esc(t(lang, "notReported")) : esc(formatNumber(l.value))}</td><td class="${l.ok ? "met" : "missed"}">${esc(l.ok === undefined ? "–" : t(lang, l.ok ? "met" : "missed"))}${l.margin !== undefined ? ` (${l.margin >= 0 ? "+" : ""}${esc(formatNumber(l.margin))})` : ""}</td></tr>`).join("")}</tbody></table>` : ""}`
		: "";
	const plan = data.decisions.filter((d) => d.stage === "plan");
	const questionBody = `${goalsBody}${plan.length ? `<ul>${plan.map((d) => `<li>${esc(d.summary)}${d.rationale ? ` <span class="detail">${esc(d.rationale)}</span>` : ""}</li>`).join("")}</ul>` : ""}`;

	const s = data.setup;
	const modelBody = `<h3>${esc(t(lang, "geometry"))}</h3><ul>${s.geometry.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
<h3>${esc(t(lang, "materials"))}</h3>${table([t(lang, "part"), t(lang, "role"), t(lang, "material"), t(lang, "conductivity"), t(lang, "densityCp"), t(lang, "mechanical"), t(lang, "source")], s.materials)}
${s.loads.length ? `<h3>${esc(t(lang, "loads"))}</h3>${table(["", t(lang, "where"), t(lang, "value")], s.loads)}` : ""}
<h3>${esc(t(lang, "boundaries"))}</h3>${table(["", t(lang, "where"), t(lang, "condition")], s.boundaries)}
${s.interfaces.length ? `<h3>${esc(t(lang, "interfaces"))}</h3>${table([t(lang, "pair"), t(lang, "resistance")], s.interfaces)}` : ""}
<h3>${esc(t(lang, "physics"))}</h3>${table([t(lang, "setting"), t(lang, "value")], s.physics)}
${s.assumptions.length ? `<h3>${esc(t(lang, "assumptions"))}</h3>${table([t(lang, "path"), t(lang, "source"), t(lang, "reason")], s.assumptions)}` : ""}`;

	const m = data.mesh;
	const sol = data.solution;
	const meshBody = `${m ? `<p>${esc(formatNumber(m.cells))} ${esc(t(lang, "cells"))} (${esc(m.settings)}); ${esc(t(lang, "checkMesh"))} <span class="${m.checkMeshPassed ? "met" : "missed"}">${esc(t(lang, m.checkMeshPassed ? "passed" : "failed"))}</span>${m.problems.length ? `: ${esc(m.problems.join("; "))}` : ""}.</p>${table([t(lang, "region"), t(lang, "kind"), t(lang, "cells")], m.regions)}` : ""}
${sol ? `<p>${esc(sol.state)}, ${esc(formatNumber(sol.iterations))} ${esc(t(lang, "iterations"))}${sol.cores ? `, ${sol.cores} CPU` : ""}${sol.minutes !== undefined ? `, ${esc(t(lang, "runtime"))} ${esc(formatNumber(sol.minutes))} min` : ""}${sol.notes.length ? `, ${esc(sol.notes.join(", "))}` : ""}.</p>` : ""}`;

	const figures = data.figures.map((f) => `<figure><img alt="${esc(f.title)}" src="${esc(f.dataUri ?? f.file)}"><figcaption>${esc(f.caption)}</figcaption></figure>`).join("");
	// Sensor temperatures are printed in the measured-vs-simulated table, by the same keys.
	const tabled = new Set((data.sensors?.rows ?? []).map((r) => r.simulatedKey).filter(Boolean));
	const shownResults = data.results.filter((v) => !tabled.has(v.key));
	const resultsBody = `${figures}${shownResults.length ? valueRows(shownResults) : ""}`;

	const cell = (key?: string) => {
		const v = key ? values.get(key) : undefined;
		return v ? `<td class="num" data-key="${esc(v.key)}">${esc(formatValue(v))}</td>` : `<td class="num">–</td>`;
	};
	const ms = data.meshStudy;
	const meshStudyBody = ms
		? `<p>${esc(t(lang, "study"))} ${esc(ms.studyId)} · ${ms.cells.map((c) => esc(formatNumber(c))).join(" / ")} ${esc(t(lang, "cells"))} · r = ${esc(formatNumber(ms.ratio))}</p><table class="mesh-study"><thead><tr><th>${esc(t(lang, "quantity"))}</th>${ms.cells.map((c, i) => `<th class="num">${esc(formatNumber(c))}${i === ms.level ? ` (${esc(t(lang, "thisMesh"))})` : ""}</th>`).join("")}<th class="num">${esc(t(lang, "observedOrder"))}</th><th class="num">${esc(t(lang, "extrapolated"))}</th><th class="num">${esc(t(lang, "thisMesh"))} ±</th></tr></thead><tbody>${ms.rows
				.map((r) => `<tr><th scope="row">${esc(r.label)}<div class="detail">${esc(r.note)}</div></th>${r.valueKeys.map((k) => cell(k)).join("")}<td class="num">${r.order !== undefined ? esc(formatNumber(r.order)) : "–"}</td>${cell(r.extrapolatedKey)}<td class="num">${values.get(r.errorKey) ? `<span data-key="${esc(r.errorKey)}">${esc(formatValue(values.get(r.errorKey)!))}</span> (<span data-key="${esc(r.errorPercentKey)}">${esc(formatValue(values.get(r.errorPercentKey)!))}</span>)` : "–"}</td></tr>`)
				.join("")}</tbody></table><p class="note">${esc(t(lang, "meshStudyNote"))}</p>`
		: "";
	const un = data.uncertainty;
	const span = (key?: string) => { const v = key ? values.get(key) : undefined; return v ? `<span data-key="${esc(v.key)}">${esc(formatValue(v))}</span>` : "–"; };
	const uncertaintyBody = un
		? `<ul>${un.inputs.map((i) => `<li>${esc(i.label)}: ${esc(formatNumber(i.low))} – ${esc(formatNumber(i.high))} <span class="detail">(${esc(i.reason)})</span></li>`).join("")}</ul><table class="uncertainty"><thead><tr><th>${esc(t(lang, "quantity"))}</th><th class="num">${esc(t(lang, "value"))}</th><th class="num">${esc(t(lang, "combined"))}</th><th>${esc(t(lang, "contributions"))}</th></tr></thead><tbody>${un.rows
				.map((r) => `<tr><th scope="row">${esc(r.label)}</th>${cell(r.valueKey)}<td class="num">${span(r.combinedKey)}</td><td class="detail">${[...r.parts.map((p) => `${esc(p.input)} ±${span(p.key)}${p.asymmetric ? " *" : ""}`), ...(r.meshKey ? [`mesh ±${span(r.meshKey)}`] : [])].join("; ")}</td></tr>`)
				.join("")}</tbody></table><p class="note">${esc(t(lang, "uncertaintyNote"))}${un.rows.some((r) => r.parts.some((p) => p.asymmetric)) ? " * nonlinear over the range: the ± range is approximate." : ""}</p>`
		: "";
	const ac = data.acceptance;
	const acClass = (x: string) => (["pass", "met"].includes(x) ? "met" : ["fail", "notMet"].includes(x) ? "missed" : "");
	const acceptanceBody = ac
		? `<p><strong>${esc(t(lang, "planQuestion"))}</strong> ${esc(ac.question)}${ac.decision ? ` <span class="detail">(${esc(t(lang, "planDecides"))} ${esc(ac.decision)})</span>` : ""}</p><p class="${ac.overall === "accepted" ? "met" : ["fails", "rejected"].includes(ac.overall) ? "missed" : ""}">${esc(t(lang, `verdict_${ac.overall}`))}: ${esc(ac.reasons.join(" "))}</p><table class="acceptance"><thead><tr><th>${esc(t(lang, "quantity"))}</th><th>${esc(t(lang, "requirement"))}</th><th class="num">${esc(t(lang, "value"))}</th><th class="num">± ${esc(t(lang, "band"))}</th><th class="num">${esc(t(lang, "margin"))}</th><th>${esc(t(lang, "limitStatus"))}</th><th>${esc(t(lang, "accuracyStatus"))}</th></tr></thead><tbody>${ac.rows
				.map((r) => `<tr><th scope="row">${esc(r.label)}</th><td>${esc(r.requirement || "–")}</td>${cell(r.valueKey)}${cell(r.bandKey)}${cell(r.marginKey)}<td class="${acClass(r.limit)}">${esc(t(lang, `limit_${r.limit}` as Parameters<typeof t>[1]))}</td><td class="${acClass(r.accuracy)}">${esc(t(lang, `accuracy_${r.accuracy}` as Parameters<typeof t>[1]))}</td></tr>`)
				.join("")}</tbody></table><p class="note">${esc(t(lang, "acceptanceNote"))} (${esc(t(lang, "plan"))} v${ac.planVersion})</p>`
		: "";
	const sn = data.sensors;
	const sensorsBody = sn
		? `<table class="sensors"><thead><tr><th>${esc(t(lang, "sensor"))}</th><th>${esc(t(lang, "point"))}</th><th>${esc(t(lang, "region"))}</th><th class="num">${esc(t(lang, "simulated"))}</th><th class="num">${esc(t(lang, "measured"))}</th><th class="num">${esc(t(lang, "differenceK"))}</th><th class="num">${esc(t(lang, "uncertaintyK"))}</th><th>${esc(t(lang, "withinUncertainty"))}</th></tr></thead><tbody>${sn.rows
				.map((r) => `<tr><th scope="row">${esc(r.name)}${r.note ? `<div class="detail">${esc(r.note)}</div>` : ""}</th><td>${esc(r.pointMm.map((x) => formatNumber(x)).join(", "))}</td><td>${esc(r.region ?? t(lang, "outsideModel"))}${r.method ? `<div class="detail">${esc(r.method)}</div>` : ""}</td>${cell(r.simulatedKey)}${cell(r.measuredKey)}${cell(r.differenceKey)}<td class="num">${r.uncertaintyK !== undefined ? `±${esc(formatNumber(r.uncertaintyK))} K` : "–"}</td><td class="${r.within === undefined ? "" : r.within ? "met" : "missed"}">${r.within === undefined ? "–" : esc(t(lang, r.within ? "yes" : "no"))}</td></tr>`)
				.join("")}</tbody></table>${sn.rmsKey && values.get(sn.rmsKey) ? `<p>${esc(t(lang, "rms"))}: <span class="num" data-key="${esc(sn.rmsKey)}">${esc(formatValue(values.get(sn.rmsKey)!))}</span></p>` : ""}<p class="note">${esc(t(lang, "sensorNote"))}</p>`
		: "";

	const st = data.study;
	const studyBody = st ? `<h3>${esc(st.title)}</h3><table class="study"><thead><tr><th>${esc(t(lang, "variant"))}</th>${st.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${st.rows.map((r) => `<tr><th scope="row">${esc(r.label)}</th>${r.cells.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>${st.chartHtml ?? ""}${st.lines.length ? `<ul>${st.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}` : "";

	const checksBody = `<table><thead><tr><th>${esc(t(lang, "check"))}</th><th>${esc(t(lang, "status"))}</th><th>${esc(t(lang, "detail"))}</th></tr></thead><tbody>${data.checks.map((c) => `<tr><th scope="row">${esc(c.name)}</th>${statusCell(lang, c.status)}<td class="detail">${esc(c.detail)}</td></tr>`).join("")}</tbody></table>`;

	const prosePart = (id: string, key: "discussion" | "recommendations" | "limitations") => {
		const n = narrative(id);
		return n ? section(t(lang, key), `<div class="narrative">${prose(n.text)}</div>`) : "";
	};

	const decisionsBody = data.decisions.length
		? `<table><thead><tr><th>${esc(t(lang, "when"))}</th><th>${esc(t(lang, "stage"))}</th><th>${esc(t(lang, "by"))}</th><th>${esc(t(lang, "decision"))}</th><th>${esc(t(lang, "evidence"))}</th></tr></thead><tbody>${data.decisions.map((d) => `<tr><td>${esc(d.at.slice(0, 16).replace("T", " "))}</td><td>${esc(d.stage)}</td><td>${esc(d.by)}</td><td>${esc(d.summary)}${d.rationale ? `<div class="detail">${esc(d.rationale)}</div>` : ""}</td><td class="detail">${esc(d.evidence.join("; "))}</td></tr>`).join("")}</tbody></table>`
		: "";

	const p = data.provenance;
	const provRows: ReportRow[] = [
		{ label: "App", cells: [p.app] },
		{ label: "Solver", cells: [p.solver] },
		{ label: "Runtimes", cells: [p.runtimes.join("; ")] },
		...(p.runId ? [{ label: "Run", cells: [p.runId] }] : []),
		...(p.caseFolder ? [{ label: "Case", cells: [p.caseFolder] }] : []),
		...(p.specHash ? [{ label: "Spec SHA-256", cells: [p.specHash] }] : []),
		...(p.workflow ? [
			{ label: t(lang, "workflowAnalysis"), cells: [p.workflow.analysisId] },
			{ label: t(lang, "workflowAttempt"), cells: [p.workflow.attemptId] },
			{ label: t(lang, "workflowRunHash"), cells: [p.workflow.savedRunSha256] },
		] : []),
		...(p.savedRunSha256 ? [{ label: t(lang, "workflowRunHash"), cells: [p.savedRunSha256] }] : []),
		...(p.cad ? [{ label: "CAD", cells: [`${p.cad.file}${p.cad.sha256 ? ` · SHA-256 ${p.cad.sha256}` : ""}`] }] : []),
		...(p.machine ? [{ label: "Machine", cells: [p.machine] }] : []),
		{ label: "Report", cells: [data.id] },
	];

	const body = (data.simulation ? [
		head, section("模型、材料与工况", modelBody),
		...data.simulation.sections.map(s => section(s.title, table(s.columns, s.rows))),
		section("计算结果", resultsBody), section(t(lang, "sensors"), sensorsBody),
		section("验证与局限", checksBody), section("运行来源", table(["项目", "值"], provRows, "provenance")),
	] : [
		head,
		section(t(lang, "summary"), summaryBody),
		section(t(lang, "question"), questionBody),
		section(t(lang, "model"), modelBody),
		section(t(lang, "meshSolution"), meshBody),
		section(t(lang, "results"), resultsBody),
		section(t(lang, "sensors"), sensorsBody),
		section(t(lang, "meshIndependence"), meshStudyBody),
		section(t(lang, "uncertaintyTitle"), uncertaintyBody),
		section(t(lang, "acceptanceTitle"), acceptanceBody),
		st ? section(t(lang, "study"), studyBody) : "",
		section(t(lang, "verification"), checksBody),
		prosePart("discussion", "discussion"),
		prosePart("recommendations", "recommendations"),
		prosePart("limitations", "limitations"),
		section(t(lang, "decisions"), decisionsBody),
		section(t(lang, "provenance"), table(["", ""], provRows, "provenance")),
	]).join("\n");
	return `<!doctype html>
<html lang="${lang === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${esc(data.title)} — ${esc(t(lang, "report"))}</title><style>${CSS}</style></head>
<body><main class="${data.simulation ? "simulation" : "report"}">
${body}
</main></body></html>
`;
}
