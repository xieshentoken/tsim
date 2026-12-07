/** Independent full-order verification of manufactured topology candidates.
 * No 2D prediction is accepted as a 3D result. Each case gets its own UUID.
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Value } from "typebox/value";
import { SimulationSpec } from "../../spec/schema.ts";
import { fluidProps } from "../templates/materials.ts";
import { patchCondition } from "../templates/patches.ts";
import { STEADY_CHT_ENTHALPY_PROFILE, STEADY_CHT_ENTHALPY_DESCRIPTION } from "../steady-cht-profile.ts";
import type { CaseMeta } from "../analysis.ts";
import { latest, latestHeatFlows, readDat } from "../results.ts";
import type { MeshReport, SimulationEngine } from "../types.ts";
import { prepareTopologyInput, topologyProjectFile } from "./case-input.ts";
import { getTopologyStudy, type TopologyStudyInput } from "./study-runner.ts";
import { measureTopologyProtection, remapTopologyValidationSpec, saveValidationPatch, type NativeProtection, type TopologyPreparationOptions } from "./validation-geometry.ts";
import type { PreparedTopologyValidation, TopologyAcceptance, TopologyCalibrationReference, TopologyValidationCase, TopologyValidationRecord, TopologyValidationRequest, TopologyValidationResult } from "./validation-contracts.ts";
export type * from "./validation-contracts.ts";
export { remapTopologyValidationSpec } from "./validation-geometry.ts";

const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
function canonical(value: any): string {
	if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Validation evidence requires finite numbers.");
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
	return JSON.stringify(value);
}
const digest = (value: unknown) => hash(canonical(value));
const rel = (root: string, path: string) => relative(root, path).split(sep).join("/");
function pathIn(root: string, path: string): string {
	if (isAbsolute(path) || !path || /[\\\x00-\x1f]/.test(path) || path.split("/").some(p => !p || p === "." || p === "..")) throw new Error("Invalid validation project path.");
	let current = root;
	for (const part of path.split("/")) {
		current = join(current, part);
		if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Validation evidence paths cannot contain symbolic links.");
	}
	return current;
}
function directory(root: string, id: string): string {
	if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid topology validation identifier.");
	return pathIn(root, `.thermal/topology-validations/${id}`);
}
function json(root: string, path: string, max = 8 * 1024 * 1024): any { return JSON.parse(topologyProjectFile(root, rel(root, path), max).text); }
function atomic(file: string, value: unknown): void {
	const temp = `${file}.${randomUUID()}.tmp`;
	writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); renameSync(temp, file);
}
function preparedHash(value: PreparedTopologyValidation): string { const { digest: _digest, ...body } = value; return digest(body); }
export function topologyAcceptance(pressureCap: number, given: Partial<TopologyAcceptance> = {}): TopologyAcceptance {
	const a: TopologyAcceptance = { minimumImprovementK: 0.5, comparisonUncertaintyK: null, maxPressureDropPa: pressureCap,
		maxMassImbalancePercent: 0.1, maxEnergyImbalancePercent: 1, maxResidual: 1e-4, allowedWarnings: [], ...given };
	for (const [key, low, high] of [["minimumImprovementK", 0, 100], ["maxPressureDropPa", 1e-8, pressureCap], ["maxMassImbalancePercent", 0, 1], ["maxEnergyImbalancePercent", 0, 1], ["maxResidual", 1e-12, 1e-3]] as const) {
		if (!Number.isFinite(a[key]) || a[key] < low || a[key] > high) throw new Error(`Invalid validation acceptance ${key} (${low}–${high}).`);
	}
	if (a.comparisonUncertaintyK !== null && (!Number.isFinite(a.comparisonUncertaintyK) || a.comparisonUncertaintyK < 0 || a.comparisonUncertaintyK > 100)) throw new Error("Comparison uncertainty must be a finite nonnegative number or null when unknown.");
	if (!Array.isArray(a.allowedWarnings) || a.allowedWarnings.some(v => typeof v !== "string" || !v || v.length > 200)) throw new Error("Warning exceptions must be explicitly named checks.");
	return a;
}

/** Resolve original physics, freeze candidate STEP files, and remeasure exact protection/heat patches. No CFD is launched. */
export async function prepareTopologyValidation(_engine: SimulationEngine, projectRoot: string, request: TopologyValidationRequest, options: TopologyPreparationOptions = {}): Promise<PreparedTopologyValidation> {
	const root = realpathSync(projectRoot), study = getTopologyStudy(root, request.topologyRunId);
	if (study.taskId !== request.taskId || study.status !== "completed" || !study.candidate) throw new Error("This task needs a completed, intact topology study with eligible exported geometry.");
	const studyDir = pathIn(root, `.thermal/topology-studies/${study.runId}`);
	const input = json(root, join(studyDir, "request.json")).input as TopologyStudyInput;
	let source: SimulationSpec;
	if (input.sourceCaseId) {
		const sourceInput = await prepareTopologyInput(root, `case:${input.sourceCaseId}`, { resourceRoot: options.sourceRoot });
		if (sourceInput.bindingSha256 !== input.sourceBindingSha256 || sourceInput.sourceStepSha256 !== input.sourceStepSha256) throw new Error("Saved source physics/STEP/evidence changed after the study. Create a new study for those inputs.");
		source = json(root, pathIn(root, `cases/${input.sourceCaseId}/.thermal/case.json`)).spec;
	} else {
		// A demonstration has no saved 3D source. A caller cannot invent equivalence from its temperatures alone.
		throw new Error("Save a physical STEP coverPlate Case and start its topology study before 3D validation. A standalone demonstration has no source-bound 3D specification.");
	}
	if (!Value.Check(SimulationSpec, source)) throw new Error("Source Case no longer contains a valid SimulationSpec.");
	const dom = json(root, join(studyDir, "output/domain.json"));
	const available = study.candidates ?? [{ ...study.candidate, selected: true, values: study.selected! }];
	const ids = request.candidateIds ?? [study.candidate.geometryId];
	if (!ids.length || ids.length > 5 || new Set(ids).size !== ids.length || ids.some(id => !available.some(c => c.geometryId === id))) throw new Error("Choose one to five distinct exported candidate geometry IDs from this study.");
	const id = randomUUID().replaceAll("-", ""), dir = directory(root, id);
	mkdirSync(dir, { recursive: true }); mkdirSync(join(dir, "cad"));
	const sourceFile = join(dir, "cad/source.step"); copyFileSync(join(studyDir, "source.step"), sourceFile);
	if (hash(readFileSync(sourceFile)) !== study.sourceStepSha256) throw new Error("Frozen source STEP changed.");
	const heat: any[] = [], lineage = new Map<string, string>();
	const bottom = source.boundaries.filter(b => b.where.kind === "bodyFace" && b.where.side === "zMin" && b.condition.kind !== "adiabatic");
	if (bottom.length > 1) throw new Error("Multiple partial body-bottom loads need explicit source CAD rectangles before the solids can be fused.");
	for (const b of source.boundaries) {
		if (b.where.kind === "cadPatch") {
			const text = topologyProjectFile(root, `.thermal/geometry/feature-evidence/${b.where.evidenceId}.json`, 256 * 1024).text;
			if (hash(text) !== b.where.evidenceSha256) throw new Error("Original heating patch digest changed.");
			const p = JSON.parse(text);
			if (p.source.sha256 !== study.sourceStepSha256 || b.condition.kind !== "surfacePower") throw new Error("Heating patch no longer belongs to the original source STEP.");
			lineage.set(b.id, p.envelopeEvidenceId);
			heat.push({ id: b.id, kind: "rectangle", boundsMm: p.boundsMm, sourcePlate: p.plate });
		} else if (bottom.includes(b)) {
			const area = dom.heat.filter((h: any) => h.kind === "polygon").reduce((sum: number, h: any) => sum + h.sourceAreaMm2, 0);
			if (!(area > 0) || !Number.isFinite(area)) throw new Error("Native source-bottom heating area is missing.");
			heat.push({ id: b.id, kind: "wholeBottom", sourceAreaMm2: area });
		}
	}
	if (!heat.length) throw new Error("No original heated surface could be mapped.");
	const cases: TopologyValidationCase[] = [];
	for (const geometryId of ids) {
		options.signal?.throwIfAborted();
		const c = available.find(c => c.geometryId === geometryId)!;
		const step = join(dir, "cad", `${geometryId}.step`); copyFileSync(pathIn(root, c.relativePath), step);
		if (hash(readFileSync(step)) !== c.sha256) throw new Error("Candidate STEP changed while freezing validation.");
		const proofDir = join(dir, "protection", geometryId);
		const proof = await measureTopologyProtection({ source: sourceFile, candidate: step, domain: dom, heat }, proofDir, options);
		if (proof.source.sha256 !== study.sourceStepSha256 || proof.candidate.sha256 !== c.sha256) throw new Error("Native preservation evidence identifies a different STEP.");
		const evidenceFile = rel(root, join(proofDir, "native-protection.json"));
		const protection = { passed: true as const, evidenceFile, sha256: hash(readFileSync(join(root, evidenceFile))) };
		const targets = (kind: "baseline" | "candidate", file: string) => Object.fromEntries(proof.heat.filter(h => h.kind === "rectangle").map(h => [h.id, saveValidationPatch(root, file, (h as Extract<NativeProtection["heat"][number], { kind: "rectangle" }>)[kind], lineage.get(h.id)!)]));
		if (!cases.length) {
			const file = rel(root, sourceFile), spec = remapTopologyValidationSpec(source, { file, candidate: false, cavity: dom.cavity, patchTargets: targets("baseline", file) });
			cases.push({ id: "baseline", kind: "baseline", stepFile: file, stepSha256: study.sourceStepSha256, spec, specSha256: digest(spec), protection });
		}
		const file = rel(root, step), spec = remapTopologyValidationSpec(source, { file, candidate: true, cavity: dom.cavity, patchTargets: targets("candidate", file) });
		cases.push({ id: geometryId, kind: "candidate", stepFile: file, stepSha256: c.sha256, spec, specSha256: digest(spec), protection });
	}
	for (const c of cases) if (!Value.Check(SimulationSpec, c.spec)) throw new Error("Remapped candidate specification failed schema validation.");
	const prepared: PreparedTopologyValidation = { schemaVersion: 1, numericalProfile: STEADY_CHT_ENTHALPY_PROFILE, id, projectRoot: root, taskId: request.taskId, topologyRunId: study.runId,
		sourceBindingSha256: input.sourceBindingSha256, sourceStepSha256: study.sourceStepSha256, createdAt: new Date().toISOString(),
		acceptance: topologyAcceptance(input.settings.pressureDropLimitPa, request.acceptance), cases, digest: "",
		notes: ["Source plate materials, heating, ports, temperature-dependent properties, and mesh settings retain the original setup. The automatic outline is frozen to the original cavity.", `The source plate and candidates use the same numerical profile ${STEADY_CHT_ENTHALPY_PROFILE}: ${STEADY_CHT_ENTHALPY_DESCRIPTION}`, "All candidates preserve the base plate and outer cavity geometry. The source heat area was independently measured by OCP intersection.", "2D rankings are used only to select candidates. 3D results are checked independently; failed results cannot support performance conclusions."] };
	prepared.digest = preparedHash(prepared);
	atomic(join(dir, "prepared.json"), prepared);
	atomic(join(dir, "status.json"), initialRecord(prepared));
	return prepared;
}

function initialRecord(p: PreparedTopologyValidation): TopologyValidationRecord {
	return { schemaVersion: 1, id: p.id, taskId: p.taskId, topologyRunId: p.topologyRunId, preparedDigest: p.digest, createdAt: p.createdAt, updatedAt: p.createdAt,
		status: "prepared", progress: "Geometry, preserved heat patches and independent specifications prepared for review.", problems: [],
		results: p.cases.map(c => ({ id: c.id, kind: c.kind, stepSha256: c.stepSha256, specSha256: c.specSha256, state: "queued", problems: [], timingsSeconds: {} })) };
}
function checkPrepared(root: string, p: PreparedTopologyValidation, confirmed?: string): void {
	if (p.schemaVersion !== 1 || p.projectRoot !== root || preparedHash(p) !== p.digest || (confirmed !== undefined && p.digest !== confirmed)) throw new Error("Validation inputs differ from the reviewed confirmation.");
	const saved = json(root, join(directory(root, p.id), "prepared.json"));
	if (canonical(saved) !== canonical(p)) throw new Error("Prepared validation manifest changed.");
	if (p.cases[0]?.kind !== "baseline" || p.cases.length < 2 || p.cases.length > 6 || new Set(p.cases.map(c => c.id)).size !== p.cases.length) throw new Error("Invalid independent validation case inventory.");
	for (const c of p.cases) {
		if (digest(c.spec) !== c.specSha256 || c.spec.geometry.kind !== "cad" || c.spec.geometry.file !== c.stepFile || hash(readFileSync(pathIn(root, c.stepFile))) !== c.stepSha256 || hash(readFileSync(pathIn(root, c.protection.evidenceFile))) !== c.protection.sha256) throw new Error("A frozen STEP, specification or protection receipt changed after review.");
		for (const b of c.spec.boundaries) if (b.where.kind === "cadPatch") {
			const text = topologyProjectFile(root, `.thermal/geometry/feature-evidence/${b.where.evidenceId}.json`, 256 * 1024).text;
			if (hash(text) !== b.where.evidenceSha256) throw new Error("Remapped heat-patch evidence changed after review.");
		}
	}
}

export function strictTopologyMeshProblems(mesh: MeshReport): string[] {
	const problems: string[] = [...mesh.problems];
	const expected = mesh.regions.map(r => r.name), q = mesh.quality;
	if (!mesh.checkMeshPassed || mesh.problems.length || !Number.isSafeInteger(mesh.cells) || mesh.cells <= 0) problems.push("Native mesh check failed or produced no cells.");
	if (!mesh.regions.some(r => r.kind === "solid" && r.cells > 0) || !mesh.regions.some(r => r.kind === "fluid" && r.cells > 0)) problems.push("Conjugate validation requires positive-cell solid and fluid regions.");
	if (!q || q.mode !== "strict" || !q.passed || q.exitCode !== 0 || q.problems.length || q.regions.length !== expected.length || new Set(q.regions.map(r => r.name)).size !== expected.length || q.regions.some(r => !expected.includes(r.name) || r.status !== "passed" || !(r.cells! > 0))) problems.push("Every region must pass complete extended topology and geometry checks.");
	if (!mesh.conformalInterfaces?.some(i => i.faces > 0 && i.regions.some(n => mesh.regions.find(r => r.name === n)?.kind === "fluid") && i.regions.some(n => mesh.regions.find(r => r.name === n)?.kind === "solid"))) problems.push("A measured conformal solid-fluid interface is required.");
	if (mesh.coverPorts?.length !== 2 || mesh.coverPorts.some(p => !(p.areaM2 > 0) || p.comparison?.passed !== true)) problems.push("Both source port openings need verified complete patch areas.");
	return problems;
}

function treeHash(caseDir: string, parts: string[]): string {
	const h = createHash("sha256"); let count = 0;
	function add(path: string) {
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info) return;
		if (info.isSymbolicLink()) throw new Error("Case provenance cannot contain symlinks.");
		if (info.isDirectory()) for (const name of readdirSync(path).sort()) add(join(path, name));
		else if (info.isFile()) { h.update(rel(caseDir, path)); h.update("\0"); h.update(readFileSync(path)); h.update("\0"); count++; }
	}
	for (const part of parts) add(join(caseDir, part));
	if (!count) throw new Error("Cannot seal an empty solver input or mesh.");
	return h.digest("hex");
}

/** Read the actual converged monitors, including integrated mass/enthalpy fluxes. */
export function topologyMonitorValues(caseDir: string, meta: CaseMeta): NonNullable<TopologyValidationResult["values"]> {
	const extremes = meta.monitors.patchExtremes ?? [];
	if (!extremes.length || meta.monitors.bulk.length !== 2) throw new Error("Missing source heated-surface or two-port monitors.");
	const heated = meta.plan.regions.flatMap(r => r.patches.filter(patch => {
		const condition = patchCondition(meta.spec, patch);
		return condition?.kind === "heatFlux" && condition.wPerM2 > 0 || condition?.kind === "surfacePower" && condition.powerW > 0;
	}).map(patch => ({ region: r.name, patch })));
	if (!heated.length || heated.some(h => extremes.filter(m => m.region === h.region && m.patch === h.patch).length !== 1)) throw new Error("Every applied heated patch needs its own measured surface maximum.");
	for (const boundary of meta.spec.boundaries.filter(b => b.condition.kind === "inlet" || b.condition.kind === "outlet")) {
		if (meta.monitors.bulk.filter(m => m.patch === boundary.id && meta.plan.regions.some(r => r.kind === "fluid" && r.name === m.region && r.patches.includes(m.patch))).length !== 1) throw new Error("Every preserved flow boundary needs its own measured bulk flux.");
	}
	const max = extremes.map(m => latest(readDat(caseDir, m.region, `${m.name}_max`)));
	if (max.some(v => v === undefined || !Number.isFinite(v))) throw new Error("Missing or nonfinite heated-surface maximum.");
	const averages = extremes.map(m => ({ t: latest(readDat(caseDir, m.region, `T_${m.region}_${m.patch}`)), area: Number(readDat(caseDir, m.region, `T_${m.region}_${m.patch}`)?.header.Area) }));
	const average = averages.every(v => Number.isFinite(v.t) && Number.isFinite(v.area) && v.area > 0) ? averages.reduce((s, v) => s + v.t! * v.area, 0) / averages.reduce((s, v) => s + v.area, 0) - 273.15 : undefined;
	let massIn = 0, massOut = 0, inletP: number | undefined, outletP: number | undefined, energyIn = meta.spec.heatSources.reduce((s, h) => s + h.powerW, 0), energyOut = 0;
	for (const r of meta.plan.regions) {
		const flows = latestHeatFlows(readDat(caseDir, r.name, `heatFlux_${r.name}`));
		if (heated.some(h => h.region === r.name && !Number.isFinite(flows[h.patch]))) throw new Error("Missing integrated heat flow on an applied heated patch.");
		for (const patch of r.patches) { const q = flows[patch]; if (q === undefined) continue; if (!Number.isFinite(q)) throw new Error("Invalid wall heat flux."); if (q > 0) energyIn += q; else energyOut -= q; }
		if (r.kind !== "fluid") continue;
		const material = meta.spec.materials[r.material];
		if (material.kind !== "fluid") throw new Error("Fluid monitor has no coolant material.");
		let net = 0;
		for (const m of meta.monitors.bulk.filter(m => m.region === r.name)) {
			const mdot = latest(readDat(caseDir, r.name, `${m.name}_mdot`)), temperature = latest(readDat(caseDir, r.name, `${m.name}_T`)), u2 = latest(readDat(caseDir, r.name, `${m.name}_K`));
			const hFlux = latest(readDat(caseDir, r.name, `${m.name}_hFlux`));
			if (![mdot, temperature, u2].every(v => v !== undefined && Number.isFinite(v)) || (material.temperatureDependent && !Number.isFinite(hFlux))) throw new Error("Missing mass/enthalpy/kinetic-energy monitor; conservation is unproved.");
			const pressure = latest(readDat(caseDir, r.name, `p_${r.name}_${m.patch}`));
			const condition = patchCondition(meta.spec, m.patch);
			if (condition?.kind === "inlet" && !(mdot! < 0) || condition?.kind === "outlet" && !(mdot! > 0) || !["inlet", "outlet"].includes(condition?.kind ?? "")) throw new Error("Measured port flux direction differs from the preserved inlet/outlet conditions.");
			if (mdot! < 0) { massIn -= mdot!; inletP = pressure; } else { massOut += mdot!; outletP = pressure; }
			net += (hFlux ?? mdot! * fluidProps(material).cp * temperature!) + mdot! * u2! / 2;
		}
		if (net > 0) energyOut += net; else energyIn -= net;
	}
	if (!(massIn > 0 && massOut > 0) || !Number.isFinite(inletP) || !Number.isFinite(outletP)) throw new Error("Ports need measured opposite mass-flow signs and finite pressures.");
	const values = { maxSurfaceC: Math.max(...max as number[]) - 273.15, ...(average !== undefined ? { avgSurfaceC: average } : {}), pressureDropPa: inletP! - outletP!,
		massImbalancePercent: 100 * Math.abs(massIn - massOut) / Math.max(massIn, massOut), energyImbalancePercent: 100 * Math.abs(energyIn - energyOut) / Math.max(Math.abs(energyIn), Math.abs(energyOut), 1e-12) };
	if (!Object.values(values).every(Number.isFinite) || values.pressureDropPa < 0 || !(energyIn > 0)) throw new Error("Invalid converged performance or heat throughput.");
	return values;
}

export function judgeTopologyResult(result: TopologyValidationResult, acceptance: TopologyAcceptance, baseline?: TopologyValidationResult): TopologyValidationResult {
	const problems = [...result.problems];
	for (const name of ["Converged", "Mesh quality", "Energy balance", "Temperatures physically possible"]) if (!result.checks?.some(c => c.name === name && c.status === "pass")) problems.push(`Required check '${name}' did not pass.`);
	for (const check of result.checks ?? []) if (check.status === "fail" || check.status === "warning" && !acceptance.allowedWarnings.includes(check.name)) problems.push(`${check.name}: ${check.detail}`);
	const residuals = Object.values(result.run?.residuals ?? {});
	if (result.run?.state !== "converged" || !residuals.length || residuals.some(v => !Number.isFinite(v) || v < 0 || v > acceptance.maxResidual)) problems.push("The run has not reached the stated residual tolerance in every reported field.");
	const values = result.values;
	if (!values || !Object.values(values).every(Number.isFinite)) problems.push("Complete finite measured performance is required.");
	else {
		if (values.massImbalancePercent > acceptance.maxMassImbalancePercent) problems.push("Mass conservation exceeds the agreed tolerance.");
		if (values.energyImbalancePercent > acceptance.maxEnergyImbalancePercent) problems.push("Energy conservation exceeds the agreed tolerance.");
	}
	const verified = problems.length === 0;
	const pressureOkay = values !== undefined && values.pressureDropPa >= 0 && values.pressureDropPa <= acceptance.maxPressureDropPa;
	let verdict: TopologyValidationResult["verdict"];
	let temperatureReductionK: number | undefined;
	if (result.kind === "candidate") {
		if (!verified || !pressureOkay) { verdict = "constraints_failed"; if (!pressureOkay) problems.push("Candidate exceeds the confirmed pressure-drop cap."); }
		else if (!baseline?.verificationPassed || !baseline.values) verdict = "inconclusive";
		else {
			temperatureReductionK = baseline.values.maxSurfaceC - values!.maxSurfaceC;
			verdict = acceptance.comparisonUncertaintyK === null ? "inconclusive" : temperatureReductionK > acceptance.minimumImprovementK + acceptance.comparisonUncertaintyK ? "improved" : "not_improved";
		}
	}
	return { ...result, verificationPassed: verified, state: verified ? "verified" : "rejected", problems, ...(verdict ? { verdict } : {}), ...(temperatureReductionK !== undefined ? { temperatureReductionK } : {}) };
}

type Active = { controller: AbortController; promise: Promise<TopologyValidationRecord>; runId?: string };
const active = new Map<string, Active>();
export class TopologyValidationRunner {
	private readonly engine: SimulationEngine;
	private readonly root: string;
	constructor(engine: SimulationEngine, projectRoot: string) { this.engine = engine; this.root = realpathSync(projectRoot); }
	get(id: string): TopologyValidationRecord {
		const record = json(this.root, join(directory(this.root, id), "status.json")) as TopologyValidationRecord;
		if (record.schemaVersion !== 1 || record.id !== id || !Array.isArray(record.results)) throw new Error("Malformed validation status.");
		if (record.status === "running" && !active.has(`${this.root}/${id}`) && Date.now() - Date.parse(record.updatedAt) > 30_000) return { ...record, status: "interrupted", progress: "Application execution stopped; existing solver/case evidence is retained. Cancel any remaining solver before starting a new validation." };
		return record;
	}
	list(taskId?: string): TopologyValidationRecord[] {
		const base = pathIn(this.root, ".thermal/topology-validations");
		if (!existsSync(base)) return [];
		return readdirSync(base).flatMap(id => { try { const r = this.get(id); return taskId === undefined || r.taskId === taskId ? [r] : []; } catch { return []; } }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}
	start(prepared: PreparedTopologyValidation, confirmationDigest = prepared.digest): TopologyValidationRecord {
		checkPrepared(this.root, prepared, confirmationDigest);
		const dir = directory(this.root, prepared.id), record = this.get(prepared.id);
		if (record.status !== "prepared") return record;
		// One confirmed preparation starts once, even when two renderer sessions race.
		writeFileSync(join(dir, "STARTED"), new Date().toISOString(), { flag: "wx" });
		const controller = new AbortController(), slot: Active = { controller, promise: Promise.resolve(record) };
		active.set(`${this.root}/${record.id}`, slot);
		record.status = "running"; record.progress = "Preparing independent baseline case.";
		this.save(record);
		slot.promise = this.execute(prepared, record, slot).finally(() => active.delete(`${this.root}/${record.id}`));
		return structuredClone(record);
	}
	async cancel(id: string): Promise<TopologyValidationRecord> {
		const record = this.get(id), dir = directory(this.root, id);
		if (["completed", "failed", "cancelled"].includes(record.status)) return record;
		writeFileSync(join(dir, "CANCEL"), "Cancellation requested\n");
		const slot = active.get(`${this.root}/${id}`); slot?.controller.abort();
		const runId = slot?.runId ?? record.results.find(r => r.state === "running")?.runId;
		if (runId) await this.engine.stopRun(runId);
		if (!slot) {
			if (runId) { const result = record.results.find(r => r.runId === runId); if (result) result.run = await this.engine.runStatus(runId); }
			for (const result of record.results) if (["queued", "preparing", "meshing", "running"].includes(result.state)) result.state = "cancelled";
			record.status = "cancelled"; record.progress = "Cancelled; completed case evidence retained."; this.save(record);
		}
		return slot ? await slot.promise : record;
	}
	async wait(id: string): Promise<TopologyValidationRecord> { return await (active.get(`${this.root}/${id}`)?.promise ?? Promise.resolve(this.get(id))); }
	private save(record: TopologyValidationRecord) { record.updatedAt = new Date().toISOString(); atomic(join(directory(this.root, record.id), "status.json"), record); }
	private async execute(p: PreparedTopologyValidation, record: TopologyValidationRecord, slot: Active): Promise<TopologyValidationRecord> {
		const dir = directory(this.root, p.id), signal = slot.controller.signal;
		const checkCancel = () => { if (existsSync(join(dir, "CANCEL"))) slot.controller.abort(); signal.throwIfAborted(); };
		const heartbeat = setInterval(() => this.save(record), 5000);
		try {
			for (let index = 0; index < p.cases.length; index++) {
				checkCancel(); checkPrepared(this.root, p);
				const item = p.cases[index]; let result = record.results[index];
				// Each reviewed geometry receives independent evidence even when the baseline fails.
				// judgeTopologyResult keeps any comparison to an unverified baseline inconclusive.
				const caseStarted = performance.now(); let solveStarted: number | undefined;
				try {
					let start = performance.now(); result.state = "preparing"; record.progress = `Generating ${item.kind} ${item.id}`; this.save(record);
					const generated = await this.engine.generateCase(item.spec, { caseKey: randomUUID(), strictMesh: true, skipCalibration: true, signal, numericalProfile: p.numericalProfile });
					result.caseDir = generated.caseDir; result.timingsSeconds.generate = (performance.now() - start) / 1000;
					const caseRel = rel(this.root, realpathSync(generated.caseDir)); pathIn(this.root, caseRel);
					checkCancel(); result.state = "meshing"; record.progress = `Strict mesh checks for ${item.id}`; this.save(record); start = performance.now();
					result.mesh = await this.engine.mesh(generated.caseDir, signal, undefined, { strictMesh: true });
					result.timingsSeconds.mesh = (performance.now() - start) / 1000;
					result.problems.push(...strictTopologyMeshProblems(result.mesh));
					if (result.problems.length) { result.state = "rejected"; result.verificationPassed = false; if (index) result.verdict = "constraints_failed"; this.save(record); continue; }
					const meshParts = result.mesh.regions.map(r => `constant/${r.name}/polyMesh`);
					result.meshHash = treeHash(generated.caseDir, meshParts);
					atomic(join(generated.caseDir, ".thermal/dataset-context.json"), { trajectoryId: `topology-${p.topologyRunId}` });
					if (this.engine.prepareInitialization) {
						checkCancel(); start = performance.now();
						result.initialization = await this.engine.prepareInitialization(generated.caseDir, undefined, signal);
						result.timingsSeconds.initialization = (performance.now() - start) / 1000;
					}
					result.inputsHash = treeHash(generated.caseDir, ["system", "constant", "0", "0.orig", ".thermal/case.json", ".thermal/mesh.json"]);
					checkCancel(); checkPrepared(this.root, p); start = performance.now(); solveStarted = start;
					result.runId = await this.engine.startRun(generated.caseDir, signal, { maxFieldResidual: p.acceptance.maxResidual }); slot.runId = result.runId; result.state = "running"; this.save(record);
					for (;;) { checkCancel(); result.run = await this.engine.runStatus(result.runId); record.progress = `${item.kind} ${item.id}: ${result.run.state}, iteration ${result.run.iteration}`; this.save(record); if (!["queued", "meshing", "running"].includes(result.run.state)) break; await delay(1000, undefined, { signal }); }
					result.timingsSeconds.solve = (performance.now() - start) / 1000; slot.runId = undefined;
					if (treeHash(generated.caseDir, meshParts) !== result.meshHash) throw new Error("Solver mesh changed during validation.");
					if (treeHash(generated.caseDir, ["system", "constant", "0", "0.orig", ".thermal/case.json", ".thermal/mesh.json"]) !== result.inputsHash) throw new Error("Solver input dictionaries or initial fields changed during validation.");
					start = performance.now();
					const meta = json(this.root, join(generated.caseDir, ".thermal/case.json")) as CaseMeta;
					result.values = topologyMonitorValues(generated.caseDir, meta);
					result.monitorHash = treeHash(generated.caseDir, ["postProcessing"]);
					const residuals = Object.values(result.run.residuals);
					const additionalChecks = [
						{ name: "Topology mass conservation", status: result.values.massImbalancePercent <= p.acceptance.maxMassImbalancePercent ? "pass" : "fail", detail: `${result.values.massImbalancePercent}% (limit ${p.acceptance.maxMassImbalancePercent}%).` },
						{ name: "Topology energy conservation", status: result.values.energyImbalancePercent <= p.acceptance.maxEnergyImbalancePercent ? "pass" : "fail", detail: `${result.values.energyImbalancePercent}% (limit ${p.acceptance.maxEnergyImbalancePercent}%).` },
						{ name: "Topology residual tolerance", status: residuals.length && residuals.every(v => Number.isFinite(v) && v >= 0 && v <= p.acceptance.maxResidual) ? "pass" : "fail", detail: `Every reported field must have residual ≤ ${p.acceptance.maxResidual}.` },
					] satisfies import("../types.ts").VerificationCheck[];
					atomic(join(generated.caseDir, ".thermal/topology-quality.json"), { schemaVersion: 1, runId: result.runId, checks: additionalChecks });
					result.checks = [...await this.engine.verify(result.runId), ...additionalChecks];
					result.metrics = await this.engine.metrics(result.runId, ["heatedSurfaceTemperature", "pressureDrop"]);
					result = judgeTopologyResult(result, p.acceptance, index ? record.results[0] : undefined); record.results[index] = result;
					result.timingsSeconds.verification = (performance.now() - start) / 1000;
				} catch (error) {
					if (signal.aborted) throw error;
					if (slot.runId) { try { await this.engine.stopRun(slot.runId); result.run = await this.engine.runStatus(slot.runId); } catch (stopError) { result.problems.push(`Solver stop could not be confirmed: ${stopError}`); } slot.runId = undefined; }
					result.state = "failed"; result.verificationPassed = false; result.problems.push(error instanceof Error ? error.message : String(error)); if (index) result.verdict = "constraints_failed";
				} finally {
					if (solveStarted !== undefined && result.timingsSeconds.solve === undefined) result.timingsSeconds.solve = (performance.now() - solveStarted) / 1000;
					result.timingsSeconds.total = (performance.now() - caseStarted) / 1000;
				}
				this.save(record);
			}
			record.bestCandidateId = record.results.filter(r => r.verdict === "improved").sort((a, b) => a.values!.maxSurfaceC - b.values!.maxSurfaceC)[0]?.id;
			record.status = record.results[0].verificationPassed ? "completed" : "failed";
			record.progress = record.status === "failed" ? `Source baseline rejected: ${record.results[0].problems.join(" ")}` : record.bestCandidateId ? "Independent 3D verification found an improved candidate within the stated tolerances." : "Verification finished. Review per-candidate evidence; no candidate has a confirmed engineering improvement.";
		} catch (error) {
			record.status = signal.aborted ? "cancelled" : "failed"; record.progress = error instanceof Error ? error.message : String(error);
			if (slot.runId) {
				try { await this.engine.stopRun(slot.runId); const result = record.results.find(r => r.runId === slot.runId); if (result) result.run = await this.engine.runStatus(slot.runId); }
				catch (stopError) { record.problems.push(`Could not confirm solver stop: ${stopError}`); }
			}
			for (const r of record.results) if (["queued", "preparing", "meshing", "running"].includes(r.state)) r.state = signal.aborted ? "cancelled" : "failed";
		} finally { clearInterval(heartbeat); this.save(record); }
		return structuredClone(record);
	}
}

/** Only measured, verified full-order baseline data can become a 2D calibration reference. */
export function topologyCalibrationFromValidation(projectRoot: string, id: string): TopologyCalibrationReference {
	const root = realpathSync(projectRoot), dir = directory(root, id);
	const p = json(root, join(dir, "prepared.json")) as PreparedTopologyValidation;
	checkPrepared(root, p);
	const record = json(root, join(dir, "status.json")) as TopologyValidationRecord;
	const base = record.results[0];
	if (record.preparedDigest !== p.digest || !base?.verificationPassed || base.kind !== "baseline" || !base.values || !base.runId || !base.inputsHash || base.state !== "verified" || !base.caseDir) throw new Error("A real independently verified 3D baseline is required for calibration.");
	const meshParts = base.mesh!.regions.map(r => `constant/${r.name}/polyMesh`);
	if (treeHash(base.caseDir, meshParts) !== base.meshHash) throw new Error("The reference baseline mesh changed.");
	if (!base.monitorHash || treeHash(base.caseDir, ["postProcessing"]) !== base.monitorHash || treeHash(base.caseDir, ["system", "constant", "0", "0.orig", ".thermal/case.json", ".thermal/mesh.json"]) !== base.inputsHash) throw new Error("Reference baseline input or measured monitor evidence changed.");
	const measured = topologyMonitorValues(base.caseDir, json(root, join(base.caseDir, ".thermal/case.json")) as CaseMeta);
	if (measured.maxSurfaceC !== base.values.maxSurfaceC || measured.pressureDropPa !== base.values.pressureDropPa) throw new Error("Stored calibration summary differs from the sealed measured monitors.");
	const reference: TopologyCalibrationReference = { schemaVersion: 1, sourceStepSha256: p.sourceStepSha256, sourceBindingSha256: p.sourceBindingSha256,
		validationId: id, runId: base.runId, inputsSha256: base.inputsHash, specSha256: base.specSha256,
		maxSurfaceC: measured.maxSurfaceC, pressureDropPa: measured.pressureDropPa };
	atomic(join(dir, "calibration-reference.json"), reference);
	return reference;
}
