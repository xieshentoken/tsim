import type { ReportRow, SimulationSection } from "../model.ts";
import type { SimulationInputs } from "./evidence.ts";
import { partMaterials } from "../../engine/calculix/deck.ts";

export const missing = "未记录";
export function display(value: unknown): string {
	if (value === undefined || value === null) return missing;
	if (typeof value === "number") return Number.isFinite(value) ? String(value) : missing;
	if (typeof value === "boolean") return value ? "是" : "否";
	if (Array.isArray(value)) return value.map(display).join(", ");
	if (typeof value === "object") return Object.entries(value).map(([k, v]) => k + " = " + display(v)).join(" · ");
	return String(value);
}
export const row = (label: string, ...cells: unknown[]): ReportRow => ({ label, cells: cells.map(display) });
export const section = (id: string, title: string, columns: string[], rows: ReportRow[]): SimulationSection => ({ id, title, columns, rows });

export function conditions({ meta, mesh }: SimulationInputs): SimulationSection[] {
	const { spec, plan } = meta;
	const g = spec.geometry;
	const parts = new Map(g.kind === "layeredStack" || g.kind === "lidStack" ? partMaterials(spec) : []);
	const regions = mesh.regions.map(r => {
		const source = g.kind === "cad" ? g.bodies.find(b => b.id === r.name) : undefined;
		const region = plan.regions.find(p => p.name === r.name);
		const material = source?.material ?? parts.get(r.name) ?? region?.material;
		return row(r.name, source?.cadName ?? (r.kind === "fluid" && spec.fluidDomain ? spec.fluidDomain.kind : r.name), r.kind, material, material && spec.materials[material]?.name, r.cells);
	});
	const props = Object.entries(spec.materials).flatMap(([id, material]) =>
		Object.entries(material).filter(([k]) => !["source", "name", "kind"].includes(k)).map(([k, v]) => row(id, k, v)));
	const loads = [...spec.heatSources.map(h => row(h.id, h.body, h)), ...spec.boundaries.map(b => row(b.id, b.where, b.condition))];
	return [
		section("regions", "组件、求解区域与材料", ["区域", "模型组件或流体域", "类型", "材料 ID", "材料名", "实际单元数"], regions),
		section("properties", "运行采用的材料参数", ["材料 ID", "物性与单位（字段名）", "值或温度函数"], props),
		section("loads", "热源及边界设置", ["名称", "作用位置", "运行工况"], loads),
	];
}

/** Saved target identity accompanies manually requested reports of imported runs. */
export function cloudSource({ cloud }: SimulationInputs): SimulationSection[] {
	if (!cloud) return [];
	const usage = cloud.resourceUsage;
	return [section("cloud-source", "云端求解与回传来源", ["项目", "已保存记录"], [
		row("计算包 ID", cloud.exportId), row("本地运行 ID", cloud.runId), row("远端运行 ID", cloud.remoteRunId),
		row("原网格尝试", cloud.sourceAttemptId), row("回传记录 SHA-256", cloud.resultHash),
		row("目标 OpenFOAM", cloud.environment?.foamVersion), row("目标平台", cloud.environment?.platform),
		row("目标进程数", cloud.environment?.cores), row("目标 Python", cloud.environment?.python),
		...(usage ? [row("求解进程运行时间（秒）", usage.solverWallMs / 1000),
			...(usage.peakSampledSolverTreeRssBytes === null ? [] : [row("求解进程树 RSS 采样最大值（MiB，共享页可重复计数）", (usage.peakSampledSolverTreeRssBytes / 2 ** 20).toFixed(2))]),
			...(usage.peakSampledWorkCaseAllocatedBytes === null ? [] : [row("求解工作目录已分配磁盘采样最大值（MiB）", (usage.peakSampledWorkCaseAllocatedBytes / 2 ** 20).toFixed(2))]),
			row("内存 / 磁盘采样次数", `${usage.rssSamples} / ${usage.diskSamples}`)] : []),
	])];
}
