import { collectRunReport, completedReportRun, ReportBlocked, type ReportSources } from "../collect.ts";
import { ReportAlreadyExists, type ReportStore } from "../store.ts";
import type { WorkflowReportSource } from "../model.ts";
import { maxTemperatureHistory } from "../../engine/transient.ts";
import { calculix } from "./calculix.ts";
import { hashText, readInputs } from "./evidence.ts";
import { openfoam } from "./openfoam.ts";
import { cloudSource, conditions, row, section } from "./sections.ts";

// Each collector contributes versioned report sections using only this run's inputs.
const collectors = [conditions, openfoam, calculix, cloudSource];

export async function publishSimulationReport(store: ReportStore, src: ReportSources, runId: string,
	validate?: () => Promise<void>, workflow?: WorkflowReportSource) {
	await validate?.();
	const saved = completedReportRun(runId, src);
	const inputs = await readInputs(saved);
	const specHash = hashText(JSON.stringify(inputs.meta.spec));
	if (workflow && (workflow.runId !== runId || workflow.savedRunSha256 !== saved.runSha256 || workflow.specSha256 !== specHash))
		throw new ReportBlocked("已验证的工作流与运行或工况不一致");
	const solver = inputs.structure ? (inputs.lastTime ? "coupled" : "calculix") : "openfoam";
	const fingerprint = hashText(JSON.stringify(inputs.evidence));
	const id = "sim-v1-" + hashText(JSON.stringify([runId, workflow ?? null, fingerprint]));
	const recheck = async () => {
		await validate?.();
		const current = await readInputs(completedReportRun(runId, src));
		if (hashText(JSON.stringify(current.evidence)) !== fingerprint) throw new ReportBlocked("导出期间 Case 输入或结果发生变化，请重新导出");
	};
	const existing = () => {
		const item = store.published(id);
		if (!item) return;
		const d = item.data;
		if (d.id !== id || d.scope.kind !== "run" || d.scope.runId !== runId || d.provenance.savedRunSha256 !== saved.runSha256 ||
			d.simulation?.version !== 1 || d.simulation.solver !== solver || hashText(JSON.stringify(d.simulation.evidence)) !== fingerprint ||
			JSON.stringify(d.provenance.workflow) !== JSON.stringify(workflow)) throw new ReportBlocked("已有报告与本次证据不一致");
		return item.entry;
	};
	const cached = existing();
	if (cached) { await validate?.(); return cached; }
	let childWarning = false;
	const sections = collectors.flatMap(collect => collect(inputs)).filter(s => s.rows.length);
	if (solver === "coupled" && inputs.structure) {
		if (src.engine.caseDirOf(inputs.structure.runId) !== inputs.structure.dir) throw new ReportBlocked("CalculiX 结构子运行指向不同的 Case 目录");
		const checks = await src.engine.verify(inputs.structure.runId);
		if (!checks.some(c => c.status === "pass") || checks.some(c => c.status === "fail")) throw new ReportBlocked("CalculiX 结构子运行校验失败：" + checks.filter(c => c.status === "fail").map(c => c.name).join(", "));
		childWarning = checks.some(c => c.status === "warning");
		sections.push(section("mechanical-checks", "CalculiX 子运行校验", ["检查", "状态", "详情"], checks.map(c => row(c.name, c.status, c.detail))));
	}
	const { data, figures } = await collectRunReport(runId, src, { id, language: "zh", completed: true, simulation: true, title: "仿真条件与结果 · " + inputs.meta.spec.title });
	if (childWarning) data.status = "notes";
	if (inputs.structure) {
		for (const figure of figures.filter(f => f.id.startsWith("temperature-"))) {
			figure.title = "CalculiX · " + figure.title;
			figure.caption = "CalculiX 节点场 · " + figure.caption;
			const saved = data.figures.find(f => f.id === figure.id);
			if (saved) { saved.title = figure.title; saved.caption = figure.caption; }
		}
	}
	if (!figures.length) sections.push(section("missing-figures", "结果图可用性", ["项目", "状态"], [row("结果图", "无法从已保存的场生成图像，数值结果见下表。")]));
	const { physics, materials, heatSources, boundaries, mechanics, mesh } = inputs.meta.spec;
	const history = physics.time.kind === "transient" && inputs.lastTime ? maxTemperatureHistory(inputs.root, inputs.meta) : [];
	data.simulation = {		
version: 1, solver, evidence: inputs.evidence, sections, conditions: { physics, materials, heatSources, boundaries, mechanics, mesh },
		...(history.length ? { temperatureHistory: history.map(r => ({ ...r, timeUnit: "s", temperatureUnit: "°C" })) } : {})	
};
	data.provenance.savedRunSha256 = saved.runSha256;
	if (workflow) data.provenance.workflow = workflow;
	try { return await store.saveVerified(data, figures, recheck); }
	catch (error) {
		if (error instanceof ReportAlreadyExists) {
			await recheck();
			const same = existing();
			if (same) return same;
		}
		throw error;
	}
}
