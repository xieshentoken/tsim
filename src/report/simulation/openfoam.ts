import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { latest, latestMinMax, readDat } from "../../engine/results.ts";
import { json, type SimulationInputs } from "./evidence.ts";
import { row, section } from "./sections.ts";
import type { ReportRow } from "../model.ts";

function celsius(value?: number) { return value !== undefined && Number.isFinite(value) ? Number((value - 273.15).toFixed(6)) : undefined; }
const mm = (xyz?: number[]) => xyz?.map(x => Number((x * 1000).toPrecision(8)));

export function openfoam(inputs: SimulationInputs) {
	const { root, mesh, meta, lastTime } = inputs;
	if (!lastTime) return [];
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	const control = read("system/controlDict");
	const setting = (name: string) => control.match(new RegExp("^\\s*" + name + "\\s+([^;]+);", "m"))?.[1].trim();
	const saved = json<{ iterations: number; maxResidual: number; cores?: number; flowResidual?: number }>(root, ".thermal/run.json");
	const transient = meta.spec.physics.time.kind === "transient";
	const temps: ReportRow[] = [], quality: ReportRow[] = [], dictionaries: ReportRow[] = [];
	for (const r of mesh.regions) {
		const name = r.name;
		const extrema = readDat(root, name, "minMax_" + name), av = readDat(root, name, "Tavg_" + name);
		const t = latestMinMax(extrema);
		const extremaTime = extrema?.rows.at(-1)?.[0], averageTime = av?.rows.at(-1)?.[0];
		if ([extremaTime, averageTime].some(v => v !== undefined && (!Number.isFinite(Number(v)) || Number(v) > Number(lastTime))))
			throw new Error("区域 " + name + " 的温度监测时刻超出本次运行");
		temps.push(row(name, extremaTime, celsius(t?.min), mm(t?.minAt), celsius(t?.max), mm(t?.maxAt), averageTime, celsius(latest(av))));
		const q = "checkMesh_" + name + ".json";
		const stats = existsSync(join(root, q)) ? json<Record<string, number>>(root, q) : undefined;
		quality.push(row(name, r.cells, mesh.quality?.regions.find(x => x.name === name)?.status, stats?.maxNonOrth, stats?.maxSkew, stats?.minDeterminant));
		for (const file of ["fvSolution", "fvSchemes"]) {
			const path = "system/" + name + "/" + file;
			if (!existsSync(join(root, path))) continue;
			const dict = read(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/FoamFile\s*\{[^}]*\}/, "");
			dictionaries.push(row(name, file, dict.trim().replace(/\s+/g, " ")));
		}
		for (const field of ["T", "U", "p", "p_rgh"]) {
			const path = "0/" + name + "/" + field;
			if (!existsSync(join(root, path))) continue;
			const body = read(path).split(/\bboundaryField\b/)[1] ?? "";
			for (const m of body.matchAll(/([\w.-]+)\s*\{([^{}]+)\}/g)) {
				if (/\btype\s+/.test(m[2])) dictionaries.push(row(name, m[1] + " / " + field, m[2].trim().replace(/\s+/g, " ")));
			}
		}
	}
	return [
		section("openfoam-run", "OpenFOAM 求解条件与实际运行", ["项目", "值"], [
			row("求解器", setting("application")), row("版本", meta.spec.runtime.version), row("时间模型", meta.spec.physics.time),
			row("设定 endTime", setting("endTime")), row("deltaT", setting("deltaT")), row(transient ? "末次输出时间 (s)" : "末次输出迭代", lastTime),
			row("完成迭代", saved.iterations), row("CPU 核数", saved.cores ?? meta.cores), row("最大残差", saved.maxResidual), row("流动残差", saved.flowResidual),
			row("网格生成", meta.plan.mesher), row("实际单元总数", mesh.cells), row("网格检查通过", mesh.checkMeshPassed), row("检查模式", mesh.quality?.mode),
		]),
		section("mesh-quality", "分区网格质量", ["区域", "单元", "严格检查", "最大非正交角 (°)", "最大偏斜", "最小行列式"], quality),
		section("interfaces", "共形界面", ["区域对", "共享面数"], (mesh.conformalInterfaces ?? []).map(i => row(i.regions.join(" ↔ "), i.faces))),
		section("surface-power", "受热面功率复核", ["边界", "区域 / 面", "功率 (W)", "CAD 面积 (m²)", "网格面积 (m²)", "热流密度 (W/m²)"], (mesh.surfacePowerEvidence ?? []).map(p => row(p.boundaryId, p.region + " / " + p.patch, p.powerW, p.cadAreaM2, p.areaM2, p.fluxWPerM2))),
		section("ports", "端口几何净面积复核", ["端口", "几何净面积 (m²)", "网格面积 (m²)", "差值 (m²)", "容差 (m²)", "通过"], (mesh.coverPorts ?? []).map(p => row(p.patch, p.comparison?.openAreaM2, p.areaM2, p.comparison?.differenceM2, p.comparison?.toleranceM2, p.comparison?.passed))),
		section("temperature", "各区域最后一次温度监测", ["区域", transient ? "极值采样 (s)" : "极值迭代", "最低 (°C)", "最低温位置 (mm)", "最高 (°C)", "最高温位置 (mm)", transient ? "均值采样 (s)" : "均值迭代", "体积平均 (°C)"], temps),
		section("dictionaries", "实际求解字典与初始边界", ["区域", "文件或面 / 场", "OpenFOAM 设置"], dictionaries),
	];
}
