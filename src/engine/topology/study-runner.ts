/** Project-scoped, explicitly confirmed CNC studies; never adopts CAD or starts a 3D solver. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { appCadEnvironment } from "../cad/runtime.ts";
import { childEnv, homeLayout, resolveHomeRoot } from "../../platform/home.ts";
import { appNumericEnvironment } from "./runtime.ts";
import type { TopologyCalibrationReference } from "./validation-contracts.ts";

export interface TopologyStudySettings {
	toolMm: number; ribMm: number; pressureDropLimitPa: number;
	cellMm?: number; maxIterations?: number; edgeClearanceMm?: number; meshSizeMm?: number;
	/** Number of independently exported, manufactured finalists (1–5). */
	exportCount?: number;
	/** Persist full 2D states every N iterations; 0 disables samples. */
	sampleEvery?: number;
	checkpointEvery?: number;
	calibration?: TopologyCalibrationReference;
}
export interface TopologyStudyInput {
	taskId: string; sourceCaseId?: string; sourceStepPath: string; sourceStepSha256: string;
	sourceBindingSha256: string; domainJob: { file: string }; settings: TopologyStudySettings;
}
export interface TopologyStudy {
	schemaVersion: 1; runId: string; requestId: string; taskId: string; projectRoot: string;
	sourceCaseId?: string;
	inputDigest: string; sourceStepSha256: string; sourceBindingSha256: string;
	status: "queued" | "running" | "completed" | "failed" | "cancelled" | "no_eligible";
	progress: string; createdAt: string; updatedAt: string; pid?: number; elapsedSeconds?: number; reportSha256?: string;
	executionAttempts?: number;
	outputRelativePath: string; candidate?: { relativePath: string; sha256: string; geometryId: string };
	candidates?: Array<{ relativePath: string; sha256: string; geometryId: string; selected: boolean; values: Record<string, number> }>;
	baseline?: Record<string, number>; selected?: Record<string, number>; problems?: string[];
	verification3d: "unverified";
}
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const digestPattern = /^[a-f0-9]{64}$/;
export const TOPOLOGY_SETTINGS_BOUNDS = { toolMm: [0.25, 20], ribMm: [0.25, 20], pressureDropLimitPa: [0.001, 1e7] } as const;
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
function canonical(v: unknown): string {
	if (typeof v === "number" && !Number.isFinite(v)) throw new Error("Study inputs require finite numbers.");
	if (v === undefined || typeof v === "function") throw new Error("Study inputs must be JSON values.");
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (obj(v)) return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
	return JSON.stringify(v);
}
export function validateTopologyStudySettings(settings: TopologyStudySettings): Required<Omit<TopologyStudySettings, "calibration">> & Pick<TopologyStudySettings, "calibration"> {
	if (!obj(settings) || Object.keys(settings).some(k => !["toolMm", "ribMm", "pressureDropLimitPa", "cellMm", "maxIterations", "edgeClearanceMm", "meshSizeMm", "exportCount", "sampleEvery", "checkpointEvery", "calibration"].includes(k))) throw new Error("Unsupported CNC study setting.");
	const s = { toolMm: settings.toolMm, ribMm: settings.ribMm, pressureDropLimitPa: settings.pressureDropLimitPa,
		cellMm: settings.cellMm ?? 0.5, maxIterations: settings.maxIterations ?? 400,
		edgeClearanceMm: settings.edgeClearanceMm ?? Math.max(2.5, settings.toolMm), meshSizeMm: settings.meshSizeMm ?? 1,
		exportCount: settings.exportCount ?? 1, sampleEvery: settings.sampleEvery ?? 10, checkpointEvery: settings.checkpointEvery ?? 10,
		...(settings.calibration ? { calibration: settings.calibration } : {}) };
	for (const [key, min, max] of [["toolMm", ...TOPOLOGY_SETTINGS_BOUNDS.toolMm], ["ribMm", ...TOPOLOGY_SETTINGS_BOUNDS.ribMm], ["pressureDropLimitPa", ...TOPOLOGY_SETTINGS_BOUNDS.pressureDropLimitPa],
		["cellMm", 0.25, 5], ["maxIterations", 20, 400], ["edgeClearanceMm", 0.25, 30], ["meshSizeMm", 0.25, 5], ["exportCount", 1, 5], ["sampleEvery", 0, 100], ["checkpointEvery", 1, 100]] as const) {
		if (!Number.isFinite(s[key]) || s[key] < min || s[key] > max) throw new Error(`${key} must be finite and between ${min} and ${max}.`);
	}
	if (![s.maxIterations, s.exportCount, s.sampleEvery, s.checkpointEvery].every(Number.isInteger) || s.edgeClearanceMm < s.toolMm) throw new Error("Iterations/sample/checkpoint intervals/export count must be integral and edge clearance must cover the cutter diameter.");
	if (s.calibration) {
		const c = s.calibration;
		if (c.schemaVersion !== 1 || ![c.sourceStepSha256, c.sourceBindingSha256, c.inputsSha256, c.specSha256].every(h => digestPattern.test(h)) ||
			!Number.isFinite(c.maxSurfaceC) || !(c.pressureDropPa > 0) || !Number.isFinite(c.pressureDropPa) ||
			!/^[a-f0-9]{32}$/.test(c.validationId) || !c.runId) throw new Error("Invalid versioned 3D baseline calibration reference.");
	}
	return s;
}
export function topologyStudyInputDigest(input: TopologyStudyInput): string {
	return sha(canonical({ ...input, settings: validateTopologyStudySettings(input.settings) }));
}
function numericalSettings(settings: TopologyStudySettings) {
	const { pressureDropLimitPa, ...numeric } = validateTopologyStudySettings(settings);
	return { ...numeric, objective: "maxSurfaceC", limits: [{ quantity: "pressureDropPa", max: pressureDropLimitPa }] };
}
/** Legacy studies used the same version-1 receipt but seven numerical settings.
 * Read their exact frozen identity without silently rewriting historical inputs.
 */
function frozenSettings(input: TopologyStudyInput, confirmedDigest: string): ReturnType<typeof numericalSettings> | Record<string, unknown> {
	if (topologyStudyInputDigest(input) === confirmedDigest) return numericalSettings(input.settings);
	if (["exportCount", "sampleEvery", "checkpointEvery", "calibration"].some(k => Object.hasOwn(input.settings, k))) throw new Error("Confirmed study request changed.");
	const { exportCount: _count, sampleEvery: _sample, checkpointEvery: _checkpoint, calibration: _calibration, ...legacy } = validateTopologyStudySettings(input.settings);
	if (sha(canonical({ ...input, settings: legacy })) !== confirmedDigest) throw new Error("Confirmed study request changed.");
	const { pressureDropLimitPa, ...numeric } = legacy;
	return { ...numeric, objective: "maxSurfaceC", limits: [{ quantity: "pressureDropPa", max: pressureDropLimitPa }] };
}
function under(root: string, rel: string): string {
	if (isAbsolute(rel) || rel.includes("\\") || rel.split("/").some(p => p === ".." || p === ".") || rel.includes("\0")) throw new Error("Invalid project study path.");
	const dest = resolve(root, rel);
	let parent = dest;
	while (!existsSync(parent)) parent = dirname(parent);
	const actual = realpathSync(parent), r = relative(root, actual);
	if (isAbsolute(r) || r === ".." || r.startsWith(`..${sep}`)) throw new Error("Study output escapes the project through a symlink.");
	return dest;
}
function studyDir(projectRoot: string, runId: string): { root: string; dir: string } {
	if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid topology study identifier.");
	const root = realpathSync(projectRoot);
	return { root, dir: under(root, `.thermal/topology-studies/${runId}`) };
}
function readJson(path: string, limit = 4 * 1024 * 1024): any {
	if (statSync(path).size > limit) throw new Error("Study evidence exceeds its size budget.");
	return JSON.parse(readFileSync(path, "utf8"));
}
function emptyProblems(value: unknown): boolean { return Array.isArray(value) && value.length === 0; }
function finiteStats(values: unknown): Record<string, number> {
	if (!obj(values)) throw new Error("Missing study performance values.");
	const stats: Record<string, number> = {};
	for (const key of ["maxSurfaceC", "avgSurfaceC", "pressureDropPa"]) {
		if (typeof values[key] !== "number" || !Number.isFinite(values[key]) || (key === "pressureDropPa" && values[key] < 0)) throw new Error(`Invalid study result ${key}.`);
		stats[key] = values[key];
	}
	return stats;
}
/** Evidence is checked again on every retrieval; edited files cannot remain an accepted candidate. */
export function getTopologyStudy(projectRoot: string, runId: string): TopologyStudy {
	const { root, dir } = studyDir(projectRoot, runId);
	const receipt = readJson(under(root, relative(root, join(dir, "receipt.json"))), 32 * 1024) as TopologyStudy;
	if (receipt.schemaVersion !== 1 || receipt.runId !== runId || receipt.projectRoot !== root ||
		!["queued", "running", "completed", "failed", "cancelled", "no_eligible"].includes(receipt.status) ||
		!digestPattern.test(receipt.inputDigest) || !digestPattern.test(receipt.sourceStepSha256) || !digestPattern.test(receipt.sourceBindingSha256) ||
		!Number.isFinite(Date.parse(receipt.updatedAt)) || receipt.outputRelativePath !== relative(root, join(dir, "output")).split(sep).join("/")) throw new Error("Foreign or malformed topology study receipt.");
	delete receipt.candidate; delete receipt.candidates; delete receipt.baseline; delete receipt.selected;
	receipt.verification3d = "unverified";
	if (["queued", "running"].includes(receipt.status) && Date.now() - Date.parse(receipt.updatedAt) > 30_000) {
		return { ...receipt, status: "failed", progress: "Study supervisor stopped responding; retained files were not restarted.", verification3d: "unverified" };
	}
	if (!["completed", "no_eligible"].includes(receipt.status)) return receipt;
	try {
		const request = readJson(under(root, relative(root, join(dir, "request.json"))));
		const expectedSettings = frozenSettings(request.input, receipt.inputDigest);
		if (request.input.taskId !== receipt.taskId ||
			request.input.sourceStepSha256 !== receipt.sourceStepSha256 || request.input.sourceBindingSha256 !== receipt.sourceBindingSha256) throw new Error("Confirmed study request changed.");
		receipt.sourceCaseId = request.input.sourceCaseId;
		validateCalibrationEvidence(root, request.input);
		if (canonical(readJson(under(root, relative(root, join(dir, "domain-job.json"))))) !== canonical({ ...request.input.domainJob, file: join(dir, "source.step") }) ||
			canonical(readJson(under(root, relative(root, join(dir, "settings.json"))))) !== canonical(expectedSettings) ||
			sha(readFileSync(under(root, relative(root, join(dir, "source.step"))))) !== receipt.sourceStepSha256) throw new Error("Frozen study inputs changed.");
		const reportPath = under(root, relative(root, join(dir, "output/loop-report.json")));
		if (sha(readFileSync(reportPath)) !== receipt.reportSha256) throw new Error("Study report digest changed.");
		const rep = readJson(reportPath);
		receipt.problems = rep.problems ?? [];
		if (rep.baseline) receipt.baseline = finiteStats(rep.baseline);
		if (receipt.status === "no_eligible") {
			if (rep.selected != null || !Array.isArray(rep.problems) || !rep.problems.length) throw new Error("Unattributable no-eligible result.");
			return receipt;
		}
		const st = rep.stages, selected = rep.selected, row = rep.finalists?.find((f: any) => f.id === selected?.id);
		if (!obj(st) || !obj(selected) || !obj(row) || !digestPattern.test(selected.id) ||
			rep.sameCandidate !== true || selected.check?.manufacturable !== true || row.eligible !== true || row.limitsOk !== true ||
			!emptyProblems(selected.check.problems) || selected.check.toolMm !== request.input.settings.toolMm || selected.check.ribMm !== request.input.settings.ribMm || !emptyProblems(rep.problems ?? []) ||
			st.export?.ok !== true || st.export.valid !== true || st.export.solids !== 1 || !emptyProblems(st.export.problems) ||
			st.readback?.same !== true || st.readback.sameLayout !== true || st.readback.id !== selected.id ||
			st.readback.recheckManufacturable !== true || !emptyProblems(st.readback.problems) || !emptyProblems(st.readback.recheckProblems) ||
			!emptyProblems(st.layer?.problems) || st.layer.pins !== selected.islands || !(st.mesh?.bytes > 0)) throw new Error("Candidate geometry or CNC verification failed.");
		const volume = st.export.volumeMm3, expected = st.export.expectedVolumeMm3;
		if (![volume, expected].every(v => typeof v === "number" && Number.isFinite(v) && v > 0) || Math.abs(volume - expected) > Math.max(expected, 1) * 1e-6) throw new Error("Candidate STEP volume verification failed.");
		receipt.selected = finiteStats(selected.values);
		const cap = validateTopologyStudySettings(request.input.settings).pressureDropLimitPa;
		if (receipt.selected.pressureDropPa > cap * (1 + 1e-9) || !Array.isArray(selected.limits) || selected.limits.length !== 1 ||
			selected.limits[0].quantity !== "pressureDropPa" || selected.limits[0].max !== cap || selected.limits[0].ok !== true || selected.limits[0].value !== receipt.selected.pressureDropPa) throw new Error("Candidate exceeds the confirmed pressure-drop limit.");
		const candidatePath = under(root, relative(root, join(dir, "output/source-topology-1.step")));
		if (rep.candidateFile !== candidatePath || !statSync(candidatePath).isFile() || statSync(candidatePath).size > 100 * 1024 * 1024) throw new Error("Candidate STEP location or size is invalid.");
		const hash = sha(readFileSync(candidatePath));
		if (hash !== st.export.sha256) throw new Error("Candidate STEP digest changed after verification.");
		receipt.candidate = { relativePath: relative(root, candidatePath).split(sep).join("/"), sha256: hash, geometryId: selected.id };
		receipt.candidates = [{ ...receipt.candidate, selected: true, values: receipt.selected }];
		if (rep.schemaVersion === 2) {
			if (!Array.isArray(rep.candidates) || rep.candidates.length < 1 || rep.candidates.length > validateTopologyStudySettings(request.input.settings).exportCount ||
				new Set(rep.candidates.map((c: any) => c.id)).size !== rep.candidates.length) throw new Error("Invalid exported candidate inventory.");
			receipt.candidates = rep.candidates.map((c: any) => {
				const row = rep.finalists.find((f: any) => f.id === c.id), st = c.stages;
				if (!digestPattern.test(c.id) || !obj(st) || !row?.eligible || c.sameCandidate !== true || c.check?.manufacturable !== true ||
					!emptyProblems(c.check.problems) || st.export?.ok !== true || st.export.valid !== true || st.export.solids !== 1 || !emptyProblems(st.export.problems) ||
					st.readback?.same !== true || st.readback.sameLayout !== true || st.readback.id !== c.id || st.readback.recheckManufacturable !== true ||
					!emptyProblems(st.readback.problems) || !emptyProblems(st.readback.recheckProblems) || !emptyProblems(st.layer?.problems) || st.layer.pins !== c.islands || !(st.mesh?.bytes > 0)) throw new Error("A finalist has incomplete manufacturing/readback evidence.");
				const values = finiteStats(c.values), limit = c.limits?.[0];
				if (values.pressureDropPa > cap * (1 + 1e-9) || c.limits?.length !== 1 || limit.quantity !== "pressureDropPa" || limit.max !== cap || !limit.ok || limit.value !== values.pressureDropPa) throw new Error("A finalist exceeds the frozen pressure constraint.");
				const expectedPath = join(dir, "output", c.selected ? "source-topology-1.step" : `candidate-${c.id}.step`);
				const file = under(root, relative(root, expectedPath));
				if (c.file !== file || !statSync(file).isFile() || statSync(file).size > 100 * 1024 * 1024 || sha(readFileSync(file)) !== c.sha256 || c.sha256 !== st.export.sha256) throw new Error("A finalist STEP identity changed.");
				if (![st.export.volumeMm3, st.export.expectedVolumeMm3].every(v => Number.isFinite(v) && v > 0) || Math.abs(st.export.volumeMm3 - st.export.expectedVolumeMm3) > Math.max(st.export.expectedVolumeMm3, 1) * 1e-6) throw new Error("A finalist STEP volume failed readback.");
				return { relativePath: relative(root, file).split(sep).join("/"), sha256: c.sha256, geometryId: c.id, selected: c.selected === true, values };
			});
			if (receipt.candidates!.filter(c => c.selected).length !== 1 || !receipt.candidates!.some(c => c.selected && c.geometryId === selected.id)) throw new Error("Selected finalist identity changed.");
		}
		return receipt;
	} catch (error) {
		return { ...receipt, status: "failed", candidate: undefined, candidates: undefined, progress: `Study evidence rejected: ${error instanceof Error ? error.message : String(error)}` };
	}
}

export function listTopologyStudies(projectRoot: string, taskId?: string): TopologyStudy[] {
	const root = realpathSync(projectRoot), base = under(root, ".thermal/topology-studies");
	if (!existsSync(base)) return [];
	const studies: TopologyStudy[] = [];
	for (const id of readdirSync(base)) {
		if (!/^[a-f0-9]{32}$/.test(id)) continue;
		try {
			// A task's poll must not hash another task's potentially large frozen STEP.
			const receipt = readJson(under(root, relative(root, join(base, id, "receipt.json"))), 32 * 1024);
			if (taskId !== undefined && receipt?.taskId !== taskId) continue;
			studies.push(getTopologyStudy(root, id));
		} catch {
			// One damaged or half-created run cannot disable unrelated completion notices.
			// Explicit getTopologyStudy(runId) retains the full, user-visible error.
			continue;
		}
	}
	return studies.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function cancelTopologyStudy(projectRoot: string, runId: string): TopologyStudy {
	const receipt = getTopologyStudy(projectRoot, runId), { dir } = studyDir(projectRoot, runId);
	if (receipt.status === "queued" || receipt.status === "running") writeFileSync(join(dir, "CANCEL"), "cancel requested\n", { flag: "a" });
	return receipt;
}

export function startTopologyStudy(args: { projectRoot: string; requestId: string; confirmationDigest: string; input: TopologyStudyInput; homeRoot?: string; sourceRoot?: string }): TopologyStudy {
	const { input } = args, settings = validateTopologyStudySettings(input.settings);
	if (!input.taskId || input.taskId.length > 200 || !args.requestId || args.requestId.length > 200 || !digestPattern.test(input.sourceStepSha256) || !digestPattern.test(input.sourceBindingSha256)) throw new Error("Missing study provenance.");
	const digest = topologyStudyInputDigest(input);
	if (args.confirmationDigest !== digest) throw new Error("The study inputs differ from the confirmed preview.");
	if (canonical(input.domainJob).length > 128 * 1024 || input.domainJob.file !== input.sourceStepPath) throw new Error("Invalid source-bound domain job.");
	const root = realpathSync(args.projectRoot), runId = sha(`${root}\0${input.taskId}\0${args.requestId}`).slice(0, 32);
	validateCalibrationEvidence(root, input);
	const { dir } = studyDir(root, runId);
	if (existsSync(dir)) {
		const previous = getTopologyStudy(root, runId);
		if (previous.inputDigest !== digest) throw new Error("This confirmation was already used for different study inputs.");
		return previous;
	}
	const source = realpathSync(input.sourceStepPath);
	if (!statSync(source).isFile() || statSync(source).size > 100 * 1024 * 1024 || sha(readFileSync(source)) !== input.sourceStepSha256) throw new Error("Source STEP changed or exceeds its 100 MiB study budget.");
	const sourceRoot = resolve(args.sourceRoot ?? join(import.meta.dirname, "../../.."));
	const supervisor = join(sourceRoot, "scripts/topology_study_worker.py"), loop = join(sourceRoot, "scripts/topology_loop.py");
	if (!existsSync(supervisor) || !existsSync(loop)) throw new Error("The application CNC study scripts are unavailable.");
	const home = homeLayout(args.homeRoot ?? resolveHomeRoot({ repoRoot: sourceRoot }));
	let env = appNumericEnvironment(home, appCadEnvironment(home, childEnv(home)));
	env = { ...env, GMSH_PYTHON_DIR: env.GMSH_PYTHON_DIR ?? join(home.runtime, "gmsh/python"), OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1" };
	const python = join(home.runtime, "python/bin/python3");
	if (!existsSync(python) || !env.THERMAL_NUMERIC_PYTHON_DIR || !env.THERMAL_OCP_PYTHON_DIR || !existsSync(join(env.GMSH_PYTHON_DIR!, "gmsh.py"))) throw new Error(env.THERMAL_NUMERIC_RUNTIME_ERROR ?? env.THERMAL_OCP_RUNTIME_ERROR ?? "Install the app-owned Python 3.12, numeric, OCP and Gmsh runtimes before running a CNC study.");
	mkdirSync(under(root, ".thermal/topology-studies"), { recursive: true });
	// mkdir without recursive is the cross-session atomic one-time execution claim.
	try { mkdirSync(dir); } catch (error) {
		if (existsSync(join(dir, "receipt.json"))) {
			const existing = getTopologyStudy(root, runId);
			if (existing.inputDigest !== digest) throw new Error("This confirmation was already used for different study inputs.");
			return existing;
		}
		throw error;
	}
	const now = new Date().toISOString();
	const receipt: TopologyStudy = { schemaVersion: 1, runId, requestId: args.requestId, taskId: input.taskId, projectRoot: root,
		...(input.sourceCaseId ? { sourceCaseId: input.sourceCaseId } : {}),
		inputDigest: digest, sourceStepSha256: input.sourceStepSha256, sourceBindingSha256: input.sourceBindingSha256,
		status: "queued", progress: "Starting bounded 2D CNC study", createdAt: now, updatedAt: now,
		outputRelativePath: relative(root, join(dir, "output")).split(sep).join("/"), verification3d: "unverified" };
	writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt, null, 2));
	try {
		copyFileSync(source, join(dir, "source.step"));
		if (sha(readFileSync(join(dir, "source.step"))) !== input.sourceStepSha256) throw new Error("Source STEP changed while freezing study inputs.");
		writeFileSync(join(dir, "request.json"), canonical({ schemaVersion: 2, input }));
		writeFileSync(join(dir, "domain-job.json"), canonical({ ...input.domainJob, file: join(dir, "source.step") }));
		writeFileSync(join(dir, "settings.json"), canonical(numericalSettings(settings)));
		const log = openSync(join(dir, "supervisor.log"), "a");
		const child = spawn(python, ["-I", "-B", supervisor, dir, loop], { detached: true, stdio: ["ignore", log, log], env, cwd: dir });
		child.on("error", error => { const failed = { ...receipt, status: "failed", progress: `Could not launch study: ${error.message}` }; writeFileSync(join(dir, "receipt.json"), JSON.stringify(failed)); });
		child.unref(); closeSync(log);
		return receipt;
	} catch (error) {
		receipt.status = "failed"; receipt.progress = error instanceof Error ? error.message : String(error);
		writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt));
		return receipt;
	}
}

function validateCalibrationEvidence(root: string, input: TopologyStudyInput): void {
	const c = input.settings.calibration;
	if (!c) return;
	if (c.sourceStepSha256 !== input.sourceStepSha256 || c.sourceBindingSha256 !== input.sourceBindingSha256) throw new Error("The calibration belongs to a different source geometry or operating point.");
	const base = under(root, `.thermal/topology-validations/${c.validationId}`);
	const saved = readJson(join(base, "calibration-reference.json"), 32 * 1024), status = readJson(join(base, "status.json"));
	const baseline = status.results?.[0];
	if (canonical(saved) !== canonical(c) || !baseline?.verificationPassed || baseline.state !== "verified" || baseline.kind !== "baseline" ||
		baseline.runId !== c.runId || baseline.inputsHash !== c.inputsSha256 || baseline.specSha256 !== c.specSha256 ||
		baseline.values?.maxSurfaceC !== c.maxSurfaceC || baseline.values?.pressureDropPa !== c.pressureDropPa) throw new Error("Calibration requires the recorded, verified full-order baseline reference.");
}

/** Explicitly resume only the exact frozen input and optimizer checkpoint. It never silently restarts. */
export function resumeTopologyStudy(projectRoot: string, runId: string, options: { homeRoot?: string; sourceRoot?: string } = {}): TopologyStudy {
	const receipt = getTopologyStudy(projectRoot, runId), { root, dir } = studyDir(projectRoot, runId);
	if (!["cancelled", "failed"].includes(receipt.status)) throw new Error("Only a cancelled or interrupted/failed study can be explicitly resumed.");
	const request = readJson(join(dir, "request.json"));
	const expectedSettings = frozenSettings(request.input, receipt.inputDigest);
	if (sha(readFileSync(join(dir, "source.step"))) !== receipt.sourceStepSha256 ||
		canonical(readJson(join(dir, "settings.json"))) !== canonical(expectedSettings) ||
		canonical(readJson(join(dir, "domain-job.json"))) !== canonical({ ...request.input.domainJob, file: join(dir, "source.step") })) throw new Error("Checkpoint input identity changed; create a new study instead.");
	validateCalibrationEvidence(root, request.input);
	const checkpoint = under(root, relSlash(root, join(dir, "output/optimisation/checkpoint.npz")));
	if (!existsSync(checkpoint) || !statSync(checkpoint).isFile() || statSync(checkpoint).size < 100 || statSync(checkpoint).size > 256 * 1024 * 1024) throw new Error("No complete bounded optimizer checkpoint is available for this study.");
	if (receipt.pid) { try { process.kill(receipt.pid, 0); throw new Error("The previous supervisor is still alive; wait for cancellation to finish."); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } }
	const sourceRoot = resolve(options.sourceRoot ?? join(import.meta.dirname, "../../.."));
	const home = homeLayout(options.homeRoot ?? resolveHomeRoot({ repoRoot: sourceRoot }));
	const env = appNumericEnvironment(home, appCadEnvironment(home, childEnv(home)));
	env.GMSH_PYTHON_DIR ??= join(home.runtime, "gmsh/python"); env.OMP_NUM_THREADS = "1"; env.OPENBLAS_NUM_THREADS = "1";
	const python = join(home.runtime, "python/bin/python3");
	if (!existsSync(python) || !env.THERMAL_NUMERIC_PYTHON_DIR || !env.THERMAL_OCP_PYTHON_DIR || !existsSync(join(env.GMSH_PYTHON_DIR, "gmsh.py"))) throw new Error("Application numerical/CAD/Gmsh runtime is unavailable for checkpoint resume.");
	// Exclusive claim avoids duplicate supervisors when two sessions request resume together.
	const lock = join(dir, "RESUMING"); writeFileSync(lock, new Date().toISOString(), { flag: "wx" });
	try {
		rmSync(join(dir, "CANCEL"), { force: true }); rmSync(join(dir, "output/optimisation/STOP"), { force: true });
		writeFileSync(join(dir, "RESUME"), JSON.stringify({ checkpointSha256: sha(readFileSync(checkpoint)), inputDigest: receipt.inputDigest }));
		receipt.status = "queued"; receipt.updatedAt = new Date().toISOString(); receipt.progress = "Explicitly resuming the exact frozen optimizer checkpoint."; delete receipt.pid;
		writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt, null, 2));
		const log = openSync(join(dir, "supervisor.log"), "a");
		const child = spawn(python, ["-I", "-B", join(sourceRoot, "scripts/topology_study_worker.py"), dir, join(sourceRoot, "scripts/topology_loop.py")], { detached: true, stdio: ["ignore", log, log], env, cwd: dir });
		child.on("error", error => { writeFileSync(join(dir, "receipt.json"), JSON.stringify({ ...receipt, status: "failed", progress: error.message })); });
		child.unref(); closeSync(log); return receipt;
	} finally { rmSync(lock, { force: true }); }
}
function relSlash(root: string, file: string) { return relative(root, file).split(sep).join("/"); }
