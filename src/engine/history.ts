/**
 * The project's past work, and bringing in work done elsewhere.
 *
 * Every generated case lives in <project>/cases/<title>-<hash>/ with its
 * records in .thermal/ (case.json: spec and plan; mesh.json; run.json once a
 * run finished). Studies are <project>/.thermal/studies/<id>.json. Nothing
 * else is needed to show a run again, so importing results means copying case
 * folders (from another project, or a project folder from another computer)
 * and pointing their records at the new place.
 */
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { CaseMeta } from "./analysis.ts";
import type { Study } from "./study.ts";

export interface RunEntry {
	runId: string;
	/** Case folder name inside cases/. */
	caseName: string;
	title: string;
	state: string;
	iterations: number;
	cells?: number;
	finishedAt: string;
	/** What was varied most visibly: coolant, flow and ports, in a few words. */
	setup: string;
}

export interface ModelEntry {
	/** Relative to the project folder, e.g. cad/model.step. */
	path: string;
	sizeMB: number;
	modifiedAt: string;
}

const readJson = <T>(file: string): T | undefined => {
	try {
		return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
	} catch {
		return undefined;
	}
};

const STEP = new Set([".step", ".stp"]);

/** STEP files in the project's cad/ folder, newest first. */
export function listModels(projectDir: string): ModelEntry[] {
	const dir = join(projectDir, "cad");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => STEP.has(extname(f).toLowerCase()))
		.map((f) => {
			const st = statSync(join(dir, f));
			return { path: `cad/${f}`, sizeMB: Number((st.size / 1e6).toFixed(2)), modifiedAt: st.mtime.toISOString(), t: st.mtimeMs };
		})
		.sort((a, b) => b.t - a.t)
		.map(({ t: _t, ...m }) => m);
}

/** A short line describing a run's setup, for the list. */
function describeSetup(meta: CaseMeta): string {
	const s = meta.spec;
	const parts: string[] = [];
	const fluids = Object.values(s.materials).filter((m) => m.kind === "fluid").map((m) => m.name);
	if (fluids.length) parts.push(fluids.join(", "));
	for (const b of s.boundaries) {
		const c = b.condition;
		if (c.kind === "inlet") {
			const f = c.flow;
			parts.push(f.kind === "volumetric" ? `${f.litersPerMin} L/min` : f.kind === "velocity" ? `${f.mPerS} m/s` : `${f.kgPerS} kg/s`);
		}
		if (c.kind === "heatFlux" && c.wPerM2 > 0) parts.push(`${c.wPerM2 >= 1e4 ? `${c.wPerM2 / 1e4} W/cm²` : `${c.wPerM2} W/m²`}`);
		if (c.kind === "surfacePower") parts.push(`${c.powerW} W surface power`);
	}
	if (s.fluidDomain?.kind === "coverPlate") {
		parts.push(`ports ${s.fluidDomain.ports.map((p) => `Ø${p.diameterMm} at (${p.xMm}, ${p.yMm})`).join(", ")}`);
	}
	if (s.geometry.kind === "lidStack") parts.push(`TIM gap ${Number((s.geometry.tim.gapMm * 1000).toPrecision(4))} µm`);
	if (s.fluidDomain?.kind === "enclosure") parts.push(s.boundaries.some((b) => b.condition.kind === "inlet") ? "forced air" : "still air (computed)");
	if (s.mechanics) parts.push("warpage + stress");
	const power = s.heatSources.reduce((a, h) => a + h.powerW, 0);
	if (power > 0) parts.push(`${power} W`);
	return parts.join(" · ");
}

/** Finished runs in the project, newest first. */
export function listRuns(projectDir: string): RunEntry[] {
	const dir = join(projectDir, "cases");
	if (!existsSync(dir)) return [];
	const out: Array<RunEntry & { t: number }> = [];
	for (const name of readdirSync(dir)) {
		const records = join(dir, name, ".thermal");
		const run = readJson<{ runId: string; state: string; iterations: number }>(join(records, "run.json"));
		const meta = readJson<CaseMeta>(join(records, "case.json"));
		if (!run || !meta) continue;
		// A coupled run (OpenFOAM, then CalculiX) is finished when both steps are.
		const coupled = readJson<{ state: string; stage: string }>(join(records, "coupled-run.json"));
		const t = statSync(join(records, coupled ? "coupled-run.json" : "run.json")).mtimeMs;
		out.push({
			runId: run.runId,
			caseName: name,
			title: meta.spec.title,
			state: coupled ? (coupled.stage === "done" ? coupled.state : "stopped") : run.state,
			iterations: run.iterations,
			cells: meta.plan.cells,
			finishedAt: new Date(t).toISOString(),
			setup: describeSetup(meta),
			t,
		});
	}
	return out.sort((a, b) => b.t - a.t).map(({ t: _t, ...r }) => r);
}

const digest = (file: string) => createHash("sha1").update(readFileSync(file)).digest("hex");

/**
 * Copies a STEP file into projectDir/cad. A file with the same name and content is reused; a
 * different file with the same name gets a numbered name. Returns the path relative to the project.
 */
export function importModel(source: string, projectDir: string): { path: string; reused: boolean } {
	const src = resolve(source);
	if (!existsSync(src) || !statSync(src).isFile()) throw new Error(`No file at ${src}.`);
	const ext = extname(src).toLowerCase();
	if (!STEP.has(ext)) {
		throw new Error(`'${basename(src)}' is not a STEP file (.step or .stp).${ext === ".stl" ? " STL is not supported yet: export STEP from your CAD tool." : ""}`);
	}
	const head = readFileSync(src, { encoding: "latin1" }).slice(0, 64);
	if (!head.startsWith("ISO-10303-21")) throw new Error(`'${basename(src)}' does not look like a STEP file (it does not start with ISO-10303-21).`);
	const dir = join(projectDir, "cad");
	mkdirSync(dir, { recursive: true });
	// Spaces and quotes would trouble OpenFOAM and the shell later; keep names plain.
	const clean = basename(src).replace(/[^\w.-]+/g, "_");
	const stem = clean.slice(0, clean.length - ext.length);
	let name = clean;
	for (let i = 2; existsSync(join(dir, name)); i++) {
		const existing = join(dir, name);
		if (statSync(existing).size === statSync(src).size && digest(existing) === digest(src)) return { path: `cad/${name}`, reused: true };
		name = `${stem}-${i}${ext}`;
	}
	copyFileSync(src, join(dir, name));
	return { path: `cad/${name}`, reused: false };
}

/** A free name under dir: `name`, else `name-2`, `name-3`, ... */
function freeName(dir: string, name: string): string {
	if (!existsSync(join(dir, name))) return name;
	for (let i = 2; ; i++) if (!existsSync(join(dir, `${name}-${i}`))) return `${name}-${i}`;
}

/** True for a case folder this app wrote that has finished a run. */
export const isCaseFolder = (dir: string) => existsSync(join(dir, ".thermal", "case.json")) && existsSync(join(dir, ".thermal", "run.json"));

/** True for a project folder (has cases/ with at least one case). */
export const isProjectFolder = (dir: string) =>
	existsSync(join(dir, "cases")) && readdirSync(join(dir, "cases")).some((n) => isCaseFolder(join(dir, "cases", n)));

/**
 * Copies one finished case into projectDir/cases. Processor folders (parallel runs, already
 * gathered by reconstructPar) are left behind. The run record is renamed to the new folder.
 * Returns the new run id, or undefined if the same run is already in the project.
 */
export function importCase(source: string, projectDir: string): { runId: string; caseName: string } | undefined {
	const src = resolve(source);
	if (!isCaseFolder(src)) throw new Error(`'${basename(src)}' is not a finished case from this app (no .thermal/case.json and run.json).`);
	const run = readJson<{ runId: string; [k: string]: unknown }>(join(src, ".thermal", "run.json"))!;
	const casesDir = join(projectDir, "cases");
	mkdirSync(casesDir, { recursive: true });
	// The same run (same id) imported twice: keep the one already there.
	for (const existing of listRuns(projectDir)) if (existing.runId.split("@")[1] === run.runId.split("@")[1] && existing.caseName.startsWith(basename(src))) return undefined;
	const name = freeName(casesDir, basename(src));
	const dest = join(casesDir, name);
	cpSync(src, dest, { recursive: true, filter: (p) => !/[\\/]processor\d+$/.test(p) && !/[\\/]STOP$/.test(p) });
	const stamp = run.runId.split("@")[1] ?? String(Date.now());
	const runId = `${name}@${stamp}`;
	writeFileSync(join(dest, ".thermal", "run.json"), JSON.stringify({ ...run, runId, caseDir: dest, child: undefined }, null, 2));
	// A coupled run: its record and the stress step's run id carry the folder name too.
	const coupled = readJson<{ stressRunId?: string; [k: string]: unknown }>(join(dest, ".thermal", "coupled-run.json"));
	if (coupled) {
		const stressStamp = coupled.stressRunId?.split("@")[1];
		const stressRunId = stressStamp ? `${name}/mechanics@${stressStamp}` : undefined;
		writeFileSync(join(dest, ".thermal", "coupled-run.json"), JSON.stringify({ ...coupled, runId, caseDir: dest, stressRunId }, null, 2));
		const stressRun = join(dest, "mechanics", ".thermal", "run.json");
		const rec = readJson<Record<string, unknown>>(stressRun);
		if (rec && stressRunId) writeFileSync(stressRun, JSON.stringify({ ...rec, runId: stressRunId, caseDir: join(dest, "mechanics") }, null, 2));
	}
	return { runId, caseName: name };
}

/**
 * Imports every finished case of another project folder, and its studies with their
 * variants pointed at the imported cases. Returns how many of each were added.
 */
export function importProject(source: string, projectDir: string): { runs: number; studies: number; skipped: number } {
	const src = resolve(source);
	const renamed = new Map<string, { runId: string; caseDir: string }>();
	let runs = 0;
	let skipped = 0;
	for (const name of readdirSync(join(src, "cases"))) {
		const dir = join(src, "cases", name);
		if (!isCaseFolder(dir)) continue;
		const oldRun = readJson<{ runId: string }>(join(dir, ".thermal", "run.json"))!.runId;
		const added = importCase(dir, projectDir);
		if (!added) {
			skipped++;
			continue;
		}
		runs++;
		renamed.set(oldRun, { runId: added.runId, caseDir: join(projectDir, "cases", added.caseName) });
	}
	let studies = 0;
	const studyDir = join(src, ".thermal", "studies");
	if (existsSync(studyDir)) {
		const destDir = join(projectDir, ".thermal", "studies");
		mkdirSync(destDir, { recursive: true });
		for (const f of readdirSync(studyDir).filter((n) => n.endsWith(".json"))) {
			const study = readJson<Study>(join(studyDir, f));
			if (!study || existsSync(join(destDir, f))) continue;
			for (const v of study.variants) {
				const moved = v.runId ? renamed.get(v.runId) : undefined;
				if (moved) Object.assign(v, moved);
			}
			if (study.state === "running") study.state = "stopped";
			writeFileSync(join(destDir, f), JSON.stringify(study, null, 2));
			studies++;
		}
	}
	return { runs, studies, skipped };
}
