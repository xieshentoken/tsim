import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ccxFailed, readFrdSteps } from "../../engine/calculix/results.ts";
import { isNonlinear, loadSteps, stepEnds } from "../../engine/calculix/history.ts";
import { ReportBlocked } from "../collect.ts";
import { json, type SimulationInputs } from "./evidence.ts";
import { row, section } from "./sections.ts";
import type { ReportRow } from "../model.ts";

function deckRows(file: string, name: string) {
	const rows: ReportRow[] = [];
	let card = "", material = "", step = 0, count = 0;
	let values: string[] = [];
	const summarize = () => {
		if (!card) return;
		const key = card.split(",")[0];
		if (["*SOLID SECTION", "*ELEMENT", "*MATERIAL", "*ELASTIC", "*PLASTIC", "*CREEP", "*EXPANSION", "*CONDUCTIVITY", "*SPECIFIC HEAT", "*DENSITY", "*INITIAL CONDITIONS", "*STEP", "*STATIC", "*VISCO", "*HEAT TRANSFER", "*COUPLED TEMPERATURE-DISPLACEMENT", "*BOUNDARY", "*DFLUX", "*DLOAD", "*CFLUX", "*FILM", "*RADIATE", "*INCLUDE", "*TEMPERATURE"].includes(key))
			rows.push(row(name, step ? "步 " + step : material || "模型", card, key === "*ELEMENT" ? "网格连接见输入卡" : values.join(" / ") + (count > values.length ? " …（共 " + count + " 行，详见输入卡）" : "")));
	};
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		if (line.startsWith("**") || !line.trim()) continue;
		if (!line.startsWith("*")) {
			if (values.length < 8) values.push(line.trim());
			count++;
			continue;
		}
		summarize();
		card = line.trim().toUpperCase(); values = []; count = 0;
		if (card.startsWith("*MATERIAL,")) material = card.match(/NAME=([^,]+)/)?.[1] ?? "";
		if (/^\*STEP(?:,|$)/.test(card)) step++;
	}
	summarize();
	return rows;
}

export function calculix({ structure }: SimulationInputs) {
	if (!structure) return [];
	const { dir, meta, mesh, runId } = structure;
	const saved = json<{ iterations: number; cores: number; seconds?: number }>(dir, ".thermal/run.json");
	const log = readFileSync(join(dir, "log.ccx"), "utf8");
	for (const text of meta.deck.twoRun ? [log, readFileSync(join(dir, "log.ccx-thermal"), "utf8")] : [log]) {
		if (ccxFailed(text) || !/Job finished/i.test(text)) throw new ReportBlocked("CalculiX 日志缺少成功结束标记或含求解错误");
	}
	const steps = isNonlinear(meta.spec) ? loadSteps(meta.spec) : undefined;
	const frames = readFrdSteps(join(dir, "job.frd"), steps && stepEnds(steps));
	const final = frames.at(-1);
	if (!final?.results.index.size || (steps && final.step !== steps.length) || !final.results.temperature ||
		(meta.deck.mechanics && (!final.results.displacement || !final.results.stress))) throw new ReportBlocked("CalculiX 缺少末步必需的节点结果场");
	if (meta.deck.mapped || meta.deck.twoRun) {
		const nodes = new Set<number>();
		for (const line of readFileSync(join(dir, "temperatures.inp"), "utf8").split(/\r?\n/)) {
			if (!line.trim() || line.startsWith("*")) continue;
			const fields = line.trim().split(",");
			const node = Number(fields[0]);
			if (fields.length !== 2 || !fields[1].trim() || !Number.isFinite(Number(fields[1])) || !final.results.index.has(node) || nodes.has(node))
				throw new ReportBlocked("CalculiX 节点温度输入包含无效或重复节点");
			nodes.add(node);
		}
		if (nodes.size !== final.results.index.size) throw new ReportBlocked("CalculiX 节点温度输入不完整");
	}
	const fields: ReportRow[] = [];
	for (const { step, results } of frames) {
		if (!results.temperature) continue;
		let low = Infinity, high = -Infinity, maxU = -1;
		let lowNode: number | undefined, highNode: number | undefined, uNode: number | undefined;
		for (const [node, i] of results.index) {
			const t = results.temperature[i];
			if (!Number.isFinite(t)) throw new ReportBlocked("CalculiX 节点温度无效");
			if (t < low) { low = t; lowNode = node; }
			if (t > high) { high = t; highNode = node; }
			const u = results.displacement;
			if (u) {
				const norm = Math.hypot(u[3 * i], u[3 * i + 1], u[3 * i + 2]) * 1e6;
				if (!Number.isFinite(norm)) throw new ReportBlocked("CalculiX 节点位移无效");
				if (norm > maxU) { maxU = norm; uNode = node; }
			}
		}
		fields.push(row("步 " + step, steps?.[step - 1]?.label ?? "求解步末", low, lowNode, high, highNode, maxU >= 0 ? maxU : undefined, uNode));
	}
	const decks = [...(meta.deck.twoRun ? ["thermal.inp"] : []), "job.inp"];
	return [
		section("calculix-run", "CalculiX 有限元计算", ["项目", "值"], [
			row("结构或热运行 ID", runId), row("求解器版本", log.match(/CalculiX Version\s+([\d.]+)/i)?.[1]),
			row("计算路径", meta.thermal ? "OpenFOAM 温度载入结构求解" : meta.deck.twoRun ? "CalculiX 先求温度，再求结构响应" : "独立 CalculiX"),
			row("节点", final.results.index.size), row("单元", mesh.cells), row("区域单元", mesh.regions.map(r => r.name + " " + r.cells)),
			row("有限元网格校验", mesh.checkMeshPassed), row("CPU 核数", saved.cores), row("耗时 (s)", saved.seconds), row("求解记录迭代", saved.iterations),
			...(meta.spec.mechanics ? [row("无应力参考温度 (°C)", meta.spec.mechanics.referenceTemperatureC), row("支承", meta.spec.mechanics.support)] : []),
		]),
		section("calculix-cards", "CalculiX 实际输入卡", ["输入文件", "材料或步", "关键词与集合", "数据（SI，温度 °C）"], decks.flatMap(f => deckRows(join(dir, f), f))),
		...(meta.thermal ? [section("thermal-mapping", "热场传递与结构运行关联", ["项目", "证据"], [
			row("OpenFOAM 运行", meta.thermal.runId), row("CalculiX 运行", runId), row("节点温度输入", "temperatures.inp"),
			...(meta.thermal.mapping ? [row("近邻回退节点数", meta.thermal.mapping.fallbackNodes), row("最大回退距离 (mm)", meta.thermal.mapping.maxFallbackDistanceMm),
			...meta.thermal.mapping.parts.map(p => row(p.part, { "OpenFOAM °C": p.foam, "映射节点 °C": p.mapped }))] : [row("固体网格直接传递", meta.unstructured?.foam)]),
		])] : []),
		section("calculix-fields", "CalculiX 各步节点结果", ["步", "状态", "最低温 (°C)", "节点", "最高温 (°C)", "节点", "最大合位移 (µm)", "节点"], fields),
	];
}
