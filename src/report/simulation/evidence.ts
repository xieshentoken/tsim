import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { CloudResourceUsage } from "../../engine/cloud-handoff/resource-usage.ts";
import type { CaseMeta } from "../../engine/analysis.ts";
import type { CcxMeta } from "../../engine/calculix/engine.ts";
import type { MeshReport } from "../../engine/types.ts";
import { ReportBlocked, type CompletedReportRun } from "../collect.ts";

export const hashText = (value: string) => createHash("sha256").update(value).digest("hex");
export const json = <T>(dir: string, file: string): T => JSON.parse(readFileSync(join(dir, file), "utf8")) as T;

export interface SimulationInputs {
	root: string;
	meta: CaseMeta;
	mesh: MeshReport;
	lastTime?: string;
	structure?: { dir: string; runId: string; meta: CcxMeta; mesh: MeshReport };
	cloud?: { exportId: string; resultHash: string; sourceAttemptId: string; runId: string; remoteRunId?: string; resourceUsage?: CloudResourceUsage; environment?: { openfoam: string; foamVersion: string; platform: string; cores: number; python: string } };
	evidence: { file: string; sha256: string }[];
}

export async function readInputs(run: CompletedReportRun): Promise<SimulationInputs> {
	const root = run.caseDir;
	const files = new Set<string>();
	function requireFile(dir: string, file: string) {
		const path = join(dir, file);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat?.isFile() || !stat.size || stat.nlink !== 1 || realpathSync(path) !== path)
			throw new ReportBlocked("缺少或无法验证 Case 证据 " + relative(root, path));
		files.add(path);
	}
	function tree(dir: string, accept: (name: string) => boolean) {
		if (!existsSync(dir)) return;
		if (realpathSync(dir) !== dir) throw new ReportBlocked("Case 证据目录含链接");
		for (const f of readdirSync(dir, { withFileTypes: true })) {
			if (f.isDirectory()) tree(join(dir, f.name), accept);
			else if (f.isSymbolicLink()) throw new ReportBlocked("Case 证据含链接 " + relative(root, join(dir, f.name)));
			else if (accept(f.name) && lstatSync(join(dir, f.name)).size) requireFile(dir, f.name);
		}
	}
	function records(dir: string) {
		for (const key of ["case", "mesh", "run"]) requireFile(dir, ".thermal/" + key + ".json");
		if (existsSync(join(dir, ".thermal/sensors.json"))) requireFile(dir, ".thermal/sensors.json");
	}
	records(root);
	const meta = json<CaseMeta & { solver?: string; coupled?: unknown }>(root, ".thermal/case.json");
	const mesh = json<MeshReport>(root, ".thermal/mesh.json");
	const result: SimulationInputs = { root, meta, mesh, evidence: [] };
	if (meta.solver && meta.solver !== "calculix" && meta.solver !== "openfoam") throw new ReportBlocked("未知求解器 " + meta.solver);
	if (Boolean(meta.coupled) !== existsSync(join(root, ".thermal/coupled-run.json"))) throw new ReportBlocked("耦合标记与运行记录不一致");
	if ((!meta.coupled && existsSync(join(root, "mechanics/.thermal/case.json"))) ||
		(meta.solver !== "calculix" && existsSync(join(root, "job.inp"))))
		throw new ReportBlocked("Case 中的 CalculiX 文件缺少对应的求解记录");
	if (meta.solver !== "calculix") {
		if (!meta.plan.regions.length) throw new ReportBlocked("OpenFOAM 区域清单为空");
		requireFile(root, "system/controlDict");
		const times = readdirSync(root).filter(t => /^\d+(?:\.\d*)?(?:e[-+]?\d+)?$/i.test(t) && Number(t) > 0).sort((a, b) => Number(b) - Number(a));
		if (!times.length) throw new ReportBlocked("缺少重建的末次 OpenFOAM 温度场");
		result.lastTime = times[0];
		const savedIterations = json<{ iterations?: number }>(root, ".thermal/run.json").iterations;
		if (meta.spec.physics.time.kind === "steady" && savedIterations !== undefined && Number(times[0]) !== savedIterations)
			throw new ReportBlocked("末次 OpenFOAM 输出与已保存的求解迭代不一致");
		if (meta.spec.physics.time.kind === "transient" && Math.abs(Number(times[0]) - meta.spec.physics.time.endTimeS) > 1e-7 * Math.max(1, meta.spec.physics.time.endTimeS))
			throw new ReportBlocked("瞬态温度场未达到设定终止时刻");
		for (const r of meta.plan.regions) {
			if (!/^[A-Za-z0-9_-]+$/.test(r.name)) throw new ReportBlocked("无效的区域名称");
			requireFile(root, join(times[0], r.name, "T"));
			const q = "checkMesh_" + r.name + ".json";
			if (existsSync(join(root, q))) requireFile(root, q);
		}
		for (const folder of ["0", "system", "constant", "postProcessing", times[0]]) tree(join(root, folder), () => true);
	}
	if (existsSync(join(root, ".thermal/cloud-import.json"))) {
		requireFile(root, ".thermal/cloud-import.json");
		const cloud = json<NonNullable<SimulationInputs["cloud"]> & { version: number }>(root, ".thermal/cloud-import.json");
		if (cloud.version !== 1 || cloud.runId !== run.runId || !/^[a-f0-9]{64}$/.test(cloud.resultHash)) throw new ReportBlocked("云端回传来源与本次运行不一致");
		for (const name of ["input-manifest.json", "result-manifest.json", "remote-run.json"]) requireFile(root, ".thermal/cloud-evidence/" + name);
		tree(join(root, ".thermal/cloud-evidence"), () => true);
		result.cloud = cloud;
	}
	if (meta.coupled || meta.solver === "calculix") {
		const dir = meta.coupled ? join(root, "mechanics") : root;
		records(dir);
		const ccx = json<CcxMeta>(dir, ".thermal/case.json");
		const fm = json<MeshReport>(dir, ".thermal/mesh.json");
		const saved = json<{ runId: string; state: string }>(dir, ".thermal/run.json");
		if (ccx.solver !== "calculix" || !fm.checkMeshPassed || fm.problems.length || saved.state !== "converged") throw new ReportBlocked("CalculiX 子运行或有限元网格未通过验证");
		if (meta.coupled) {
			requireFile(root, ".thermal/coupled-run.json");
			const link = json<{ stressRunId?: string }>(root, ".thermal/coupled-run.json");
			if (saved.runId !== link.stressRunId || saved.runId.split("@")[0] !== basename(root) + "/mechanics" ||
				!/@\d{1,16}$/.test(saved.runId) || ccx.thermal?.runId !== run.runId || ccx.thermal.solver !== "openfoam" ||
				JSON.stringify(ccx.spec) !== JSON.stringify(meta.spec) || !ccx.deck.mapped || !(ccx.unstructured?.foam || ccx.thermal.mapping?.parts.length))
				throw new ReportBlocked("OpenFOAM 热运行、温度映射与 CalculiX 结构子运行未绑定到同一工况");
		} else if (ccx.thermal || ccx.deck.mapped) throw new ReportBlocked("缺少此结构子运行的热运行");
		for (const file of ["job.inp", "job.frd", "log.ccx"]) requireFile(dir, file);
		if (ccx.deck.mechanics) requireFile(dir, "job.dat");
		if (ccx.deck.mapped || ccx.deck.twoRun) requireFile(dir, "temperatures.inp");
		if (ccx.deck.twoRun) for (const file of ["thermal.inp", "thermal.frd", "log.ccx-thermal"]) requireFile(dir, file);
		if (ccx.unstructured) requireFile(dir, ".thermal/femesh.bin");
		for (const file of ["job.sta", "thermal.dat", "log.ccx-thermal"]) if (existsSync(join(dir, file)) && lstatSync(join(dir, file)).size) requireFile(dir, file);
		result.structure = { dir, runId: saved.runId, meta: ccx, mesh: fm };
	}
	for (const file of [...files].sort()) {
		const hash = createHash("sha256");
		let tail = "";
		for await (const chunk of createReadStream(file)) {
			hash.update(chunk);
			if (file.endsWith(".frd")) tail = (tail + chunk.subarray(-32).toString("ascii")).slice(-32);
		}
		if (file.endsWith(".frd") && !/(?:^|\n)\s*9999\s*$/.test(tail)) throw new ReportBlocked("CalculiX 结果文件未完整写出：" + relative(root, file));
		result.evidence.push({ file: relative(root, file), sha256: hash.digest("hex") });
	}
	return result;
}
