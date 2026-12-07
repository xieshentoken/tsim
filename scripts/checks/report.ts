/**
 * Offline checks for reports (src/report): the narrative held to the data, the HTML escaped and
 * self-contained, a failed check meaning no report, nothing written for a rejected narrative,
 * reports never overwritten, and the Report stage. A fake engine and case folder stand in for runs.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectState } from "../../src/agent/project-state.ts";
import { createThermalTools } from "../../src/agent/tools.ts";
import { taskStages } from "../../src/agent/workflow-tools.ts";
import type { MetricValue, VerificationCheck } from "../../src/engine/types.ts";
import { ReportBlocked } from "../../src/report/collect.ts";
import { conditionText, describeSetup, inputValues } from "../../src/report/describe.ts";
import { formatNumber, formatValue, type ReportValue } from "../../src/report/model.ts";
import { prepareNarrative } from "../../src/report/narrative.ts";
import { esc } from "../../src/report/render.ts";
import { ReportNarrativeError, ReportService } from "../../src/report/service.ts";
import { DecisionLog } from "../../src/workflow/decisions.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

const v = (key: string, value: number, unit: string, group: ReportValue["group"] = "result"): ReportValue => ({ key, label: key, value, unit, group });

/** A project with one finished case of tutorial 1 and an engine that answers from fixed numbers. */
export function fakeProject(spec: SimulationSpec, checks: VerificationCheck[], metrics: MetricValue[]) {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "report-"));
	const caseDir = join(dir, "cases", "tim-1");
	mkdirSync(join(caseDir, ".thermal"), { recursive: true });
	writeFileSync(join(caseDir, ".thermal", "case.json"), JSON.stringify({ spec, plan: { cells: 6500, regions: [] }, cores: 1, turbulent: false }));
	writeFileSync(join(caseDir, ".thermal", "mesh.json"), JSON.stringify({ cells: 6500, regions: [{ name: "chip", kind: "solid", cells: 1200 }], checkMeshPassed: true, problems: [] }));
	const engine = {
		caseDirOf: () => caseDir,
		runStatus: async (runId: string) => ({ runId, state: "converged" as const, iteration: 658, residuals: {}, logTail: [], elapsedMinutes: 0.05 }),
		verify: async () => checks,
		metrics: async () => metrics,
	};
	return { dir, caseDir, engine };
}

export function reportChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("report narrative: cited keys become exact values; literals must be roundings, differences or changes of report values", () => {
		const values = [v("hot", 34.265, "°C"), v("base", 35.972, "°C"), v("dp", 189.6, "Pa"), v("dp0", 256.4, "Pa"), v("inlet", 25, "°C", "input"), v("q", 20000, "W/m²", "input"), v("warp", 0.6305, "µm"), v("h", 12.4, "W/(m²·K)")];
		const ok = prepareNarrative({ summary: "Peak {{hot}} (34.3 °C, ≈34 °C), 1.7 K below 35.97 °C; Δp 0.19 kPa = 190 Pa, 26 % less than 256 Pa; 2 W/cm²; 0.63 µm; h 12 W/m²K. 温度34.3℃。 3 runs in 2026." }, values);
		assert.deepEqual(ok.issues, []);
		assert.match(ok.sections[0].text, /^Peak 34\.265 °C/);
		const bad = prepareNarrative({ summary: "fine", discussion: "33.1 °C; 5 K; 300 Pa; {{nope}}; 12–14 °C" }, values);
		assert.deepEqual(bad.issues.map((i) => i.text), ["33.1 °C", "5 K", "300 Pa", "12–14 °C", "12–14 °C", "{{nope}}"]);
		assert.ok(bad.issues[0].nearest?.[0].startsWith("hot = 34.265"), "the nearest real value is offered");
		assert.match(prepareNarrative({ summary: " ", discussion: "x" }, values).issues[0].reason, /summary is required/);
		assert.equal(formatNumber(255.7), "255.7");
		assert.equal(formatNumber(20000), "20 000");
		assert.equal(formatValue({ value: 26.05, unit: "%" }), "26.05 %");
	});

	check("report setup: conditions in words, loads apart from boundaries, every unit-named input citable", () => {
		const spec = tutorial("01-tim-stack");
		const setup = describeSetup(spec, "en");
		assert.deepEqual(setup.loads.map((r) => r.cells[1]), ["heat flux 250 000 W/m²"]);
		assert.ok(!setup.boundaries.some((r) => /heat flux/.test(r.cells[1])), "loads are not repeated as boundaries");
		assert.ok(setup.materials.some((r) => r.cells[1] === "BN-filled TIM" && r.cells[2] === "4.2 W/(m·K)" && /laser flash/.test(r.cells[5])));
		assert.equal(conditionText({ kind: "convective", hWPerM2K: 10, ambientTemperatureC: 25 }, "zh"), "h = 10 W/(m²·K), 25 °C");
		assert.match(describeSetup(spec, "zh").physics[0].cells[0], /稳态/);
		const inputs = inputValues(spec);
		assert.ok(inputs.some((x) => x.unit === "W/m²" && x.value === 250000));
		assert.ok(inputs.some((x) => x.unit === "mm" && x.value === 0.2));
		assert.ok(inputs.some((x) => x.unit === "°C" && x.value === 40));
	});

	check("report HTML: escaped, self-contained, no scripts; a failed check means no report", async () => {
		const spec = { ...tutorial("01-tim-stack"), title: `<script>alert("x")</script> TIM & "stack"` };
		const metrics: MetricValue[] = [
			{ metric: "heatedSurfaceTemperature", value: 56.538, unit: "°C", where: "maximum on 'bottom'" },
			{ metric: "heatedSurfaceTemperature", value: 56.538, unit: "°C", where: "average on 'bottom'" },
			{ metric: "thermalResistance", value: 0.1654, unit: "K/W", where: "hottest point to coldPlate (40 °C), for 100 W" },
		];
		const passing: VerificationCheck[] = [{ name: "Energy balance", status: "pass", detail: "100 W in, 100 W out" }, { name: "Mesh resolution", status: "warning", detail: "<b>coarse</b>" }];
		const p = fakeProject(spec, passing, metrics);
		try {
			const decisions = new DecisionLog(p.dir, "task-1");
			decisions.append({ stage: "plan", kind: "decision", by: "agent", summary: "Compare TIMs at 100 W </td><td>", rationale: "user question", evidence: ["user message"] });
			const service = new ReportService({ engine: p.engine, projectDir: p.dir, app: "ThermalSim test", decisions });
			const draft = await service.draft({ runId: "tim-1@1" });
			assert.deepEqual(draft.values.filter((x) => x.group === "result").map((x) => x.key), ["heatedSurfaceTemperature.maximum", "heatedSurfaceTemperature.average", "thermalResistance"]);
			assert.equal(draft.status, "notes");
			await assert.rejects(service.generate({ runId: "tim-1@1" }, { summary: "It reaches 58 °C." }), ReportNarrativeError);
			assert.ok(!existsSync(join(p.dir, "reports")) || readdirSync(join(p.dir, "reports")).length === 0, "nothing written for a rejected narrative");
			const { entry } = await service.generate({ runId: "tim-1@1" }, { summary: "The face reaches {{heatedSurfaceTemperature.maximum}} <img src=x onerror=alert(1)>.", limitations: "- 1D only\n- **no** spreading" });
			const html = readFileSync(entry.html, "utf8");
			assert.ok(!/<script/i.test(html) && !/onerror=alert/.test(html.replace(/&lt;img src=x onerror=alert\(1\)&gt;/, "")), "no live markup from data or narrative");
			assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; TIM &amp; &quot;stack&quot;/);
			assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"/);
			assert.match(html, /<li><strong>no<\/strong> spreading<\/li>/);
			assert.match(html, /data-key="heatedSurfaceTemperature.maximum">56.538 °C</);
			assert.match(html, /Compare TIMs at 100 W &lt;\/td&gt;&lt;td&gt;/);
			assert.match(html, /&lt;b&gt;coarse&lt;\/b&gt;/);
			assert.equal(service.store.latestFor({ runId: "tim-1@1" })?.id, entry.id);
			assert.equal(decisions.list().at(-1)!.stage, "report");
			assert.throws(() => service.store.save({ ...service.store.read(entry.id) }, []), /already exists/);
			assert.equal(esc(`a<b>&"'`), "a&lt;b&gt;&amp;&quot;&#39;");
			const failing = fakeProject(spec, [{ name: "Energy balance", status: "fail", detail: "12 % imbalance" }], metrics);
			try {
				await assert.rejects(new ReportService({ engine: failing.engine, projectDir: failing.dir, app: "t" }).draft({ runId: "x@1" }), (e: unknown) => e instanceof ReportBlocked && /Checks failed \(Energy balance\)/.test((e as Error).message));
			} finally {
				rmSync(failing.dir, { recursive: true, force: true });
			}
		} finally {
			rmSync(p.dir, { recursive: true, force: true });
		}
	});

	check("report tools and stage: generate_report refuses unsupported numbers, writes a report, and the Report stage completes", async () => {
		const spec = tutorial("01-tim-stack");
		const p = fakeProject(spec, [{ name: "Energy balance", status: "pass", detail: "" }], [{ metric: "maxTemperature", value: 56.538, unit: "°C", where: "chip" }]);
		try {
			const state = new ProjectState(p.dir, "v2512");
			state.draft = spec as never;
			state.markConfirmed();
			state.markMeshed();
			const reports = new ReportService({ engine: p.engine, projectDir: p.dir, app: "t" });
			const tools = new Map(createThermalTools({ engine: {} as never, ui: {} as never, state, reports }).map((t) => [t.name, t]));
			const call = (name: string, params: object) => (tools.get(name)!.execute as (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }>)("1", params, undefined, undefined, undefined);
			await assert.rejects(call("draft_report", {}), /No run in this task yet/);
			state.noteRun("tim-1@1", "converged");
			state.noteChecks("tim-1@1", [{ name: "Energy balance", status: "pass" }]);
			assert.match((await call("draft_report", {})).content[0].text, /\{\{maxTemperature\}\} = 56.538 °C/);
			await assert.rejects(call("generate_report", { summary: "Hot: 60 °C." }), /60 °C.*not a rounding/s);
			let stages = await taskStages(state);
			assert.equal(stages.stages.at(-1)!.status, "open");
			assert.equal(stages.current, "report");
			assert.match((await call("generate_report", { summary: "The chip reaches about 56.5 °C.", language: "zh" })).content[0].text, /Report .* written/);
			stages = await taskStages(state);
			assert.equal(stages.stages.at(-1)!.status, "done");
			const html = readFileSync(reports.store.list()[0].html, "utf8");
			assert.match(html, /<html lang="zh-CN">/);
			assert.match(html, /仿真报告/);
		} finally {
			rmSync(p.dir, { recursive: true, force: true });
		}
	});
}
