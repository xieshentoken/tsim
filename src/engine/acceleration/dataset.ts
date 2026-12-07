/** Immutable numerical snapshots. Working Cases are never treated as an archive. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { CaseMeta } from "../analysis.ts";
import type { MeshReport, VerificationCheck } from "../types.ts";
import { inspectedSource } from "../cad/inspection-cache.ts";
import { cadNameMatches } from "../cad/plan.ts";
import { ProjectFeatureEvidence } from "../cad/project-feature-evidence.ts";
import { projectStepFile } from "../cad/project-diagnostics.ts";
import { GeometryWorker } from "../cad/worker.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { caseInputsHash } from "../../app/main/simulation-workflow/execution-store.ts";
import { assertId, FIELD_DIMENSIONS, validateParameters, validateSettings, validateSnapshot, type AccelerationSettings, type CaptureSnapshotOptions, type DatasetSnapshot, type FieldName, type InferenceTarget, type SnapshotSummary, type StageCosts, type TrainingExportOptions } from "./contracts.ts";
import { MAX_NATIVE_BYTES, meshFingerprint, nativeText, parseCellField, readRegionGeometry } from "./foam-fields.ts";

export const stableJson = (v: unknown): string => Array.isArray(v) ? `[${v.map(stableJson).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);
export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const valueHash = (v: unknown) => sha256(stableJson(v));
export const accelerationRoot = (projectDir: string) => join(realpathSync(projectDir), ".thermal", "acceleration");

export function writeJsonAtomic(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try { writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 }); renameSync(tmp, path); }
	finally { rmSync(tmp, { force: true }); }
}
export function getAccelerationSettings(projectDir: string): AccelerationSettings {
	const file = join(accelerationRoot(projectDir), "settings.json");
	if (!existsSync(file)) return { schemaVersion: 1, archiveOnVerify: false, reuseMeshes: false, initialization: { kind: "fresh" }, maxArchiveCells: 2_000_000, maxArchiveBytes: 2 * 1024 ** 3 };
	const data: unknown = JSON.parse(readFileSync(file, "utf8")); validateSettings(data); return data;
}
export function setAccelerationSettings(projectDir: string, settings: AccelerationSettings): AccelerationSettings {
	validateSettings(settings); writeJsonAtomic(join(accelerationRoot(projectDir), "settings.json"), settings); return settings;
}
export function readCaseMetadata(caseDir: string): CaseMeta {
	const file = join(caseDir, ".thermal", "case.json");
	if (realpathSync(caseDir) !== caseDir || realpathSync(file) !== file) throw new Error("A linked Case cannot enter the acceleration pipeline.");
	const m = JSON.parse(readFileSync(file, "utf8")) as CaseMeta;
	if (!m.spec || !m.plan?.regions?.length) throw new Error("Missing Case metadata.");
	return m;
}
export async function geometryIdentity(projectDir: string, spec: SimulationSpec, signal?: AbortSignal): Promise<{ geometrySignature: string; sourceSha256?: string }> {
	let sourceSha256: string | undefined;
	if (spec.geometry.kind === "cad") {
		sourceSha256 = (await inspectedSource(projectStepFile(realpathSync(projectDir), spec.geometry.file), signal)).sha256;
	}
	return { geometrySignature: valueHash({ geometry: spec.geometry, fluidDomain: spec.fluidDomain, exteriorAir: spec.exteriorAir, sourceSha256 }), sourceSha256 };
}
/** Archived fields retain the STEP identity that generated their Case, even after a project edit. */
export async function frozenGeometryIdentity(projectDir: string, caseDir: string, spec: SimulationSpec, signal?: AbortSignal) {
	if (spec.geometry.kind !== "cad") return geometryIdentity(projectDir, spec, signal);
	const file = join(caseDir, ".thermal", "cad-source.json");
	if (!existsSync(file)) throw new Error("This CAD Case has no frozen source identity. Prepare a new Case before acceleration archival or initialisation; the old result remains viewable.");
	const frozen = JSON.parse(await nativeText(file, signal)) as { schemaVersion: number; projectFile: string; sha256: string; sizeBytes: number };
	const source = await inspectedSource(projectStepFile(realpathSync(projectDir), spec.geometry.file), signal);
	if (frozen.schemaVersion !== 1 || frozen.projectFile !== spec.geometry.file || frozen.sha256 !== source.sha256 || frozen.sizeBytes !== source.size)
		throw new Error("The CAD source differs from the frozen Case identity; old mesh fields cannot be relabelled as the current geometry.");
	return { geometrySignature: valueHash({ geometry: spec.geometry, fluidDomain: spec.fluidDomain, exteriorAir: spec.exteriorAir, sourceSha256: frozen.sha256 }), sourceSha256: frozen.sha256 };
}
export function physicsIdentity(meta: CaseMeta, semanticWhere?: ReadonlyMap<string, unknown>): string {
	const { spec } = meta;
	const fluid = spec.fluidDomain;
	// Family aliases may cover changing pin geometry, but must never move or resize an inlet/outlet.
	const fluidBoundaries = fluid?.kind === "coverPlate" ? { kind: fluid.kind, material: fluid.material, ports: fluid.ports }
		: fluid?.kind === "internalChannels" ? { kind: fluid.kind, material: fluid.material, hostBody: fluid.hostBody, ports: fluid.ports }
			: fluid;
	return valueHash({ runtime: spec.runtime, materials: spec.materials, regions: meta.plan.regions.map(r => ({ name: r.name, kind: r.kind, material: r.material })),
		physics: { ...spec.physics, initialTemperatureC: undefined, time: { kind: spec.physics.time.kind } }, turbulent: !!meta.turbulent,
		fluidBoundaries, exteriorAir: spec.exteriorAir, interfaces: spec.interfaces, boundaries: spec.boundaries.map(b => ({ id: b.id, where: semanticWhere?.get(b.id) ?? b.where, kind: b.condition.kind, flowKind: b.condition.kind === "inlet" ? b.condition.flow.kind : undefined })),
		heatSources: spec.heatSources.map(h => ({ ...h, powerW: undefined, profile: undefined })) });
}
/** Evidence UUIDs identify artifacts; verified region, area and position identify the boundary. */
export async function physicsIdentityForProject(projectDir: string, meta: CaseMeta, signal?: AbortSignal): Promise<string> {
	const patches = meta.spec.boundaries.filter(b => b.where.kind === "cadPatch");
	if (!patches.length) return physicsIdentity(meta);
	const geometry = meta.spec.geometry;
	if (geometry.kind !== "cad" || geometry.units !== "mm" || !geometry.unitsConfirmedByUser) throw new Error("CAD patch physics requires confirmed millimetre STEP geometry.");
	const source = await inspectedSource(projectStepFile(realpathSync(projectDir), geometry.file), signal);
	// resolvePatch only reads hash-bound evidence. This worker is never executed.
	const resolver = new ProjectFeatureEvidence(projectDir, ".thermal/geometry", new GeometryWorker(""));
	const locations = new Map<string, unknown>();
	for (const boundary of patches) {
		signal?.throwIfAborted(); if (boundary.where.kind !== "cadPatch") continue;
		const patch = resolver.resolvePatch(boundary.where, source);
		const owners = meta.plan.regions.filter(r => r.patches.includes(boundary.id));
		if (owners.length !== 1 || owners[0].kind !== "solid" || boundary.condition.kind !== "surfacePower") throw new Error("A CAD heating patch needs one verified solid region in the generated Case.");
		const owner = owners[0], assignment = geometry.bodies.find(b => b.id === owner.name);
		if (!assignment || assignment.role !== "solid" || assignment.material !== owner.material || !cadNameMatches(assignment.cadName, patch.plate.cadName)) throw new Error("CAD patch ownership differs from the Case body/material assignment.");
		const area = meta.plan.cadPatchAreasM2?.[boundary.id], expectedArea = patch.areaMm2 * 1e-6;
		if (area === undefined || !Number.isFinite(area) || Math.abs(area - expectedArea) > Math.max(1e-14, expectedArea * 1e-9)) throw new Error("CAD patch area differs from the generated Case evidence.");
		locations.set(boundary.id, { kind: "cadPatch", region: owner.name, material: owner.material,
			boundsMm: patch.boundsMm, bottomZMm: patch.plate.bottomZMm, areaMm2: patch.areaMm2 });
	}
	return physicsIdentity(meta, locations);
}
export function accelerationParameters(spec: SimulationSpec): Record<string, number> {
	const out: Record<string, number> = {};
	const visit = (x: unknown, path: string) => { if (typeof x === "number" && Number.isFinite(x)) out[path] = x; else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) visit(v, `${path}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`); };
	visit(spec.heatSources, "/heatSources"); visit(spec.boundaries.map(b => b.condition), "/boundaryConditions");
	// Use actual SimulationSpec pointers for tools and manifest parameter selection.
	for (const key of Object.keys(out)) if (key.startsWith("/boundaryConditions/")) { const actual = key.replace(/^\/boundaryConditions\/(\d+)/, "/boundaries/$1/condition"); out[actual] = out[key]; delete out[key]; }
	return out;
}
export async function inferenceTarget(projectDir: string, caseDir: string, signal?: AbortSignal): Promise<InferenceTarget> {
	const meta = readCaseMetadata(caseDir), settings = getAccelerationSettings(projectDir);
	const report = JSON.parse(readFileSync(join(caseDir, ".thermal", "mesh.json"), "utf8")) as MeshReport;
	if (!report.checkMeshPassed || report.cells > settings.maxArchiveCells) throw new Error("A checked mesh within the acceleration cell budget is required.");
	const names = meta.plan.regions.map(r => r.name), geometry = await frozenGeometryIdentity(projectDir, caseDir, meta.spec, signal);
	const regions = [];
	for (const r of meta.plan.regions) { const cells = report.regions.find(x => x.name === r.name)?.cells; if (!cells) throw new Error(`Missing checked cell count for ${r.name}.`); regions.push(await readRegionGeometry(caseDir, { ...r, cells }, settings.maxArchiveCells, signal)); }
	const contextFile = join(caseDir, ".thermal", "dataset-context.json");
	const context = existsSync(contextFile) ? JSON.parse(await nativeText(contextFile, signal)) as { familyId?: string } : {};
	const familyId = context.familyId ?? `geometry-${geometry.geometrySignature.slice(0, 24)}`; assertId(familyId, "family id");
	return { schemaVersion: 1, meshHash: await meshFingerprint(caseDir, names, signal), physicsSignature: await physicsIdentityForProject(projectDir, meta, signal), geometrySignature: geometry.geometrySignature,
		familyId, parameters: accelerationParameters(meta.spec), regions };
}

async function treeFiles(root: string, path: string): Promise<string[]> {
	const out: string[] = [];
	if (!existsSync(join(root, path))) return out;
	for (const e of await readdir(join(root, path), { withFileTypes: true })) {
		const rel = join(path, e.name);
		if (e.isDirectory()) out.push(...await treeFiles(root, rel));
		else if (e.isFile()) out.push(rel);
		else throw new Error("Linked or special files cannot enter a numerical archive.");
	}
	return out;
}
const nativePathOrder = (a: string, b: string): number => {
	const left = a.split("/"), right = b.split("/");
	for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
	return left.length - right.length;
};
interface Integrity { schemaVersion: 1; snapshotSha256: string; summarySha256: string; sourceFiles: Array<{ path: string; bytes: number; sha256: string }> }
export async function captureSnapshot(projectDir: string, caseDir: string, runId: string, checks: VerificationCheck[], options: CaptureSnapshotOptions = {}, signal?: AbortSignal): Promise<SnapshotSummary> {
	const started = performance.now(), meta = readCaseMetadata(caseDir), settings = getAccelerationSettings(projectDir);
	if (meta.spec.runtime.distribution !== "esi" || meta.spec.runtime.version !== "v2512" || meta.spec.physics.time.kind !== "steady") throw new Error("Numerical archive v1 accepts steady OpenCFD v2512 results only; transient histories require a separate physical-time contract.");
	const runFile = join(caseDir, ".thermal", "run.json"), runBytes = await readNativeMeshFile(runFile, 4 * 1024 ** 2, signal);
	const run = JSON.parse(runBytes.toString("utf8")) as { runId: string; state: string; iterations: number };
	if (run.runId !== runId || !runId.startsWith(`${basename(caseDir)}@`) || !["converged", "stopped", "failed", "diverged"].includes(run.state)) throw new Error("Snapshot source is not the requested completed solver run.");
	const logPath = join(caseDir, "log.solver");
	const log = await nativeText(logPath, signal);
	if (!/OpenFOAM|OpenCFD/.test(log) || !/Time\s*=/.test(log)) throw new Error("A native OpenFOAM solver log is required; model predictions cannot become reference labels.");
	const times = (await readdir(caseDir, { withFileTypes: true })).filter(d => d.isDirectory() && /^\d+(?:\.\d*)?(?:e[+-]?\d+)?$/i.test(d.name) && Number(d.name) > 0).map(d => d.name).sort((a, b) => Number(b) - Number(a));
	const time = times[0];
	if (!time || !meta.plan.regions.every(r => existsSync(join(caseDir, time, r.name, "T")))) throw new Error("The newest solver time is incomplete; archival never falls back to older fields.");
	if (!Number.isFinite(run.iterations) || run.iterations <= 0 || Number(time) !== run.iterations) throw new Error("Final cell fields do not match the completed run's last monitored steady iteration.");
	const target = await inferenceTarget(projectDir, caseDir, signal), geometry = await frozenGeometryIdentity(projectDir, caseDir, meta.spec, signal);
	const inputHash = await caseInputsHash(caseDir, signal);
	const sealPath = ".thermal/run-inputs.json";
	if (!existsSync(join(caseDir, sealPath))) throw new Error("This run has no pre-launch input seal. Historical results remain viewable, but new training archival requires a newly sealed solver run.");
	const sealBytes = await readNativeMeshFile(join(caseDir, sealPath), 4 * 1024 ** 2, signal);
	const seal = JSON.parse(sealBytes.toString("utf8")) as { schemaVersion: number; runId: string; inputsHash: string; sealedAt: string };
	if (seal.schemaVersion !== 1 || seal.runId !== runId || !/^[a-f0-9]{64}$/.test(seal.inputsHash) || !Number.isFinite(Date.parse(seal.sealedAt))) throw new Error("Run input seal does not match the requested solver run.");
	if (seal.inputsHash !== inputHash) throw new Error("Case inputs changed after the solver launch; old fields cannot be paired with changed boundary conditions, geometry or material inputs.");
	const parsedHashes = new Map<string, string>();
	parsedHashes.set(sealPath, sha256(sealBytes));
	const regions = [];
	for (const region of target.regions) {
		const fields: DatasetSnapshot["regions"][number]["fields"] = {};
		for (const name of Object.keys(FIELD_DIMENSIONS) as FieldName[]) { const path = join(time, region.name, name), file = join(caseDir, path); if (existsSync(file)) { const text = await nativeText(file, signal); parsedHashes.set(path, sha256(text)); fields[name] = parseCellField(text, name, region.cellCount); } }
		if (!fields.T || (region.kind === "fluid" && (!fields.U || !fields.p))) throw new Error(`Incomplete physical fields in ${region.name}.`);
		regions.push({ ...region, fields });
	}
	// A topology promotion has stricter physical gates than the ordinary solver view.
	// Its runner writes these before verify(); archival may only append their evidence.
	const topologyQualityPath = ".thermal/topology-quality.json", topologyQualityFile = join(caseDir, topologyQualityPath);
	if (existsSync(topologyQualityFile)) {
		const bytes = await readNativeMeshFile(topologyQualityFile, 4 * 1024 ** 2, signal);
		const extra = JSON.parse(bytes.toString("utf8")) as { schemaVersion: number; runId: string; checks: VerificationCheck[] };
		if (extra.schemaVersion !== 1 || extra.runId !== runId || !Array.isArray(extra.checks) || extra.checks.length > 200 || extra.checks.some(c => !c || typeof c.name !== "string" || typeof c.detail !== "string" || !["pass", "warning", "fail", "notApplicable"].includes(c.status))) throw new Error("Topology quality evidence does not match this solver run.");
		checks = [...checks, ...extra.checks]; parsedHashes.set(topologyQualityPath, sha256(bytes));
	}
	const hasFail = run.state !== "converged" || !checks.length || checks.some(c => c.status === "fail"), hasWarning = checks.some(c => c.status === "warning");
	const physicsPass = ["Converged", "Energy balance", "Mesh quality"].every(name => checks.some(c => c.name === name && (c.status === "pass" || (name === "Energy balance" && c.status === "notApplicable"))));
	const parameters = target.parameters; validateParameters(parameters);
	if (options.parameters !== undefined && stableJson(options.parameters) !== stableJson(parameters)) throw new Error("Snapshot parameters must exactly match the sealed Case physical parameters; annotations cannot relabel solver fields.");
	let context: CaptureSnapshotOptions = {};
	const contextFile = join(caseDir, ".thermal", "dataset-context.json"); if (existsSync(contextFile)) context = JSON.parse(await nativeText(contextFile, signal)) as CaptureSnapshotOptions;
	const familyId = options.familyId ?? context.familyId ?? target.familyId, trajectoryId = options.trajectoryId ?? context.trajectoryId ?? `run-${valueHash(runId).slice(0, 24)}`;
	assertId(familyId, "family id"); assertId(trajectoryId, "trajectory id");
	const id = `snapshot-${valueHash({ runId, runSha256: sha256(runBytes), logSha256: sha256(log), time, meshHash: target.meshHash, inputHash, fields: [...parsedHashes].filter(([path]) => path.startsWith(`${time}/`)).sort(([a], [b]) => a.localeCompare(b)) }).slice(0, 32)}`;
	const destination = join(accelerationRoot(projectDir), "snapshots", id);
	if (existsSync(destination)) {
		const previous = (await loadSnapshot(projectDir, id, signal)).summary;
		if (previous.familyId !== familyId || previous.trajectoryId !== trajectoryId) throw new Error("This native run and fields are already archived with a different family/trajectory; annotations cannot create another training sample.");
		return previous;
	}
	// Pre-existing v1 archives used annotation-dependent IDs. Reuse their native identity too.
	for (const summary of (await listSnapshots(projectDir)).filter(s => s.runId === runId && s.meshHash === target.meshHash)) {
		const existing = (await loadSnapshot(projectDir, summary.id, signal)).snapshot;
		if (valueHash(existing.regions.map(r => ({ name: r.name, fields: r.fields })).sort((a, b) => a.name.localeCompare(b.name))) !== valueHash(regions.map(r => ({ name: r.name, fields: r.fields })).sort((a, b) => a.name.localeCompare(b.name)))) continue;
		if (summary.familyId !== familyId || summary.trajectoryId !== trajectoryId) throw new Error("This native run and fields are already archived with a different family/trajectory; annotations cannot create another training sample.");
		return summary;
	}
	const costs = readStageCosts(caseDir);
	const snapshot: DatasetSnapshot = { schemaVersion: 1, id, createdAt: new Date().toISOString(),
		provenance: { truth: "full-order-openfoam", caseId: basename(caseDir), runId, specHash: valueHash(meta.spec), meshHash: target.meshHash, physicsSignature: target.physicsSignature, geometrySignature: target.geometrySignature,
			familyId, trajectoryId, solverVersion: `${meta.spec.runtime.distribution}/${meta.spec.runtime.version}`, sourceSha256: geometry.sourceSha256, physicalTime: Number(time),
			timeKind: "steady", iteration: Number(time), coordinateSystem: "CAD-world-SI", exchangeVersion: "thermalsim-fields-v1", caseInputsHash: inputHash },
		quality: { state: run.state, eligibleForTraining: run.state === "converged" && !hasFail && !hasWarning && physicsPass, grade: hasFail || !physicsPass ? "rejected" : hasWarning ? "warning" : "reference", checks: structuredClone(checks), reasons: checks.filter(c => c.status === "fail" || c.status === "warning").map(c => `${c.name}: ${c.detail}`).concat(!physicsPass ? ["Required convergence, mesh or energy checks are missing or did not pass."] : [], run.state !== "converged" ? [`Solver state ${run.state} is not converged.`] : []) },
		parameters, regions, costs: { ...costs, iterations: run.iterations } };
	validateSnapshot(snapshot);
	const stage = `${destination}.tmp-${randomUUID()}`; mkdirSync(stage, { recursive: true, mode: 0o700 });
	try {
		const files = [...await treeFiles(caseDir, "constant"), ...await treeFiles(caseDir, "system"), ...await treeFiles(caseDir, "0.orig"), ...await treeFiles(caseDir, "0"), ...await treeFiles(caseDir, time), ".thermal/case.json", ".thermal/mesh.json", ".thermal/run.json", sealPath, "log.solver", ...["initialization.json", "dataset-context.json", "topology-quality.json", "cad-source.json"].filter(n => existsSync(join(caseDir, ".thermal", n))).map(n => `.thermal/${n}`)];
		const sourceFiles: Integrity["sourceFiles"] = []; let total = 0;
		for (const path of [...new Set(files)].sort()) {
			signal?.throwIfAborted(); const bytes = await readNativeMeshFile(join(caseDir, path), MAX_NATIVE_BYTES, signal); total += bytes.length;
			if (parsedHashes.has(path) && parsedHashes.get(path) !== sha256(bytes)) throw new Error("Source fields changed between sampling and archival.");
			if (total > settings.maxArchiveBytes) throw new Error("Numerical archive exceeds its byte budget; no partial snapshot was published.");
			const out = join(stage, "native", path); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, bytes, { flag: "wx", mode: 0o400 });
			sourceFiles.push({ path: path.split(sep).join("/"), bytes: bytes.length, sha256: sha256(bytes) });
		}
		if (sha256(await readNativeMeshFile(runFile, 4 * 1024 ** 2, signal)) !== sha256(runBytes) || sha256(await readNativeMeshFile(join(caseDir, sealPath), 4 * 1024 ** 2, signal)) !== sha256(sealBytes) || await meshFingerprint(caseDir, meta.plan.regions.map(r => r.name), signal) !== target.meshHash || await caseInputsHash(caseDir, signal) !== inputHash || (await frozenGeometryIdentity(projectDir, caseDir, meta.spec, signal)).geometrySignature !== geometry.geometrySignature) throw new Error("The source run, fields or inputs changed during archival.");
		snapshot.costs.archiveMs = performance.now() - started;
		const bytes = JSON.stringify(snapshot), snapshotSha256 = sha256(bytes);
		if (total + Buffer.byteLength(bytes) > settings.maxArchiveBytes) throw new Error("Native fields plus JSON exceed the archive budget.");
		const summary: SnapshotSummary = { id, createdAt: snapshot.createdAt, runId, caseId: basename(caseDir), meshHash: target.meshHash, physicsSignature: target.physicsSignature, familyId, trajectoryId, eligibleForTraining: snapshot.quality.eligibleForTraining, grade: snapshot.quality.grade,
			regions: regions.map(r => ({ name: r.name, kind: r.kind, cells: r.cellCount, fields: Object.keys(r.fields) })), snapshotSha256 };
		const summaryBytes = JSON.stringify(summary);
		writeFileSync(join(stage, "snapshot.json"), bytes, { flag: "wx", mode: 0o400 }); writeFileSync(join(stage, "summary.json"), summaryBytes, { flag: "wx", mode: 0o400 });
		writeFileSync(join(stage, "integrity.json"), JSON.stringify({ schemaVersion: 1, snapshotSha256, summarySha256: sha256(summaryBytes), sourceFiles } satisfies Integrity), { flag: "wx", mode: 0o400 });
		renameSync(stage, destination); writeStageCosts(caseDir, { archiveMs: snapshot.costs.archiveMs }); return summary;
	} catch (e) { rmSync(stage, { recursive: true, force: true }); throw e; }
}

export async function listSnapshots(projectDir: string): Promise<SnapshotSummary[]> {
	const folder = join(accelerationRoot(projectDir), "snapshots"); if (!existsSync(folder)) return [];
	const out: SnapshotSummary[] = [];
	for (const e of await readdir(folder, { withFileTypes: true })) {
		if (!e.isDirectory() || !/^snapshot-[a-f0-9]{32}$/.test(e.name)) continue;
		try {
			const path = join(folder, e.name), bytes = await readNativeMeshFile(join(path, "summary.json"), 1024 ** 2), integrity = JSON.parse(await nativeText(join(path, "integrity.json"))) as Integrity;
			if (integrity.schemaVersion !== 1 || sha256(bytes) !== integrity.summarySha256) continue;
			const summary = JSON.parse(bytes.toString()) as SnapshotSummary; if (summary.id === e.name && summary.snapshotSha256 === integrity.snapshotSha256) out.push(summary);
		} catch { /* Incomplete, damaged or linked snapshots never become candidates. */ }
	}
	return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export async function loadSnapshot(projectDir: string, id: string, signal?: AbortSignal): Promise<{ snapshot: DatasetSnapshot; summary: SnapshotSummary; directory: string }> {
	assertId(id, "snapshot id"); const directory = join(accelerationRoot(projectDir), "snapshots", id);
	const integrity = JSON.parse(await nativeText(join(directory, "integrity.json"), signal)) as Integrity;
	const bytes = await readNativeMeshFile(join(directory, "snapshot.json"), getAccelerationSettings(projectDir).maxArchiveBytes, signal);
	if (integrity.schemaVersion !== 1 || sha256(bytes) !== integrity.snapshotSha256 || !Array.isArray(integrity.sourceFiles) || !integrity.sourceFiles.length) throw new Error("Snapshot integrity check failed.");
	const snapshot: unknown = JSON.parse(bytes.toString()); validateSnapshot(snapshot); if (snapshot.id !== id) throw new Error("Snapshot identity mismatch.");
	if (!integrity.sourceFiles.some(f => f.path === ".thermal/run-inputs.json")) throw new Error("The numerical snapshot lacks its archived pre-launch input seal; it cannot enter training or warm initialisation.");
	for (const f of integrity.sourceFiles) {
		if (typeof f.path !== "string" || isAbsolute(f.path) || f.path.split(/[\\/]/).some(p => p === ".." || !p)) throw new Error("Invalid archive member.");
		const raw = await readNativeMeshFile(join(directory, "native", f.path), MAX_NATIVE_BYTES, signal);
		if (raw.length !== f.bytes || sha256(raw) !== f.sha256) throw new Error(`Archived source changed: ${f.path}.`);
	}
	const seal = JSON.parse(await nativeText(join(directory, "native", ".thermal", "run-inputs.json"), signal)) as { schemaVersion: number; runId: string; inputsHash: string; sealedAt: string };
	if (seal.schemaVersion !== 1 || seal.runId !== snapshot.provenance.runId || seal.inputsHash !== snapshot.provenance.caseInputsHash || !Number.isFinite(Date.parse(seal.sealedAt))) throw new Error("Archived launch seal does not match the snapshot run and input provenance.");
	const native = join(directory, "native"), archived = readCaseMetadata(native);
	if (valueHash(archived.spec) !== snapshot.provenance.specHash || stableJson(accelerationParameters(archived.spec)) !== stableJson(snapshot.parameters)) throw new Error("Snapshot parameters or spec differ from the sealed archived Case.");
	const inputDigest = createHash("sha256");
	for (const folder of ["system", "constant", "0", "0.orig"]) for (const f of integrity.sourceFiles.filter(f => f.path.startsWith(folder + "/")).sort((a, b) => nativePathOrder(a.path, b.path))) inputDigest.update(JSON.stringify([f.path, f.bytes, f.sha256]));
	for (const name of ["case.json", "mesh.json", "initialization.json", "dataset-context.json", "cad-source.json"]) {
		const f = integrity.sourceFiles.find(f => f.path === `.thermal/${name}`);
		if (!f && ["case.json", "mesh.json"].includes(name)) throw new Error("Missing archived Case inputs.");
		if (f) inputDigest.update(JSON.stringify([name, f.sha256]));
	}
	if (inputDigest.digest("hex") !== seal.inputsHash) throw new Error("Archived Case inputs differ from their pre-launch seal.");
	const run = JSON.parse(await nativeText(join(native, ".thermal/run.json"), signal)) as { runId: string; iterations: number; state: string };
	if (run.state !== snapshot.quality.state || run.runId !== snapshot.provenance.runId || run.iterations !== snapshot.provenance.iteration || await meshFingerprint(native, snapshot.regions.map(r => r.name), signal) !== snapshot.provenance.meshHash) throw new Error("Snapshot native run or mesh identity mismatch.");
	const finalTimes = (await readdir(native, { withFileTypes: true })).filter(d => d.isDirectory() && /^\d+(?:\.\d*)?(?:e[+-]?\d+)?$/i.test(d.name) && Number(d.name) === snapshot.provenance.iteration);
	if (finalTimes.length !== 1) throw new Error("Archived final field directory is absent or ambiguous.");
	for (const region of snapshot.regions) {
		const path = join(native, finalTimes[0].name, region.name);
		const names = (await readdir(path)).filter(name => Object.hasOwn(FIELD_DIMENSIONS, name)).sort();
		if (stableJson(names) !== stableJson(Object.keys(region.fields).sort())) throw new Error("Snapshot field contract differs from the archived native fields.");
		for (const [name, field] of Object.entries(region.fields)) {
		const parsed = parseCellField(await nativeText(join(native, finalTimes[0].name, region.name, name), signal), name as FieldName, region.cellCount);
			if (stableJson(parsed) !== stableJson(field)) throw new Error("Snapshot labels differ from the archived native fields.");
		}
	}
	const summaryBytes = await readNativeMeshFile(join(directory, "summary.json"), 1024 ** 2, signal);
	if (sha256(summaryBytes) !== integrity.summarySha256) throw new Error("Snapshot summary changed.");
	return { snapshot, summary: JSON.parse(summaryBytes.toString()) as SnapshotSummary, directory };
}
export async function exportTrainingDataset(projectDir: string, options: TrainingExportOptions) {
	if (!options.snapshotIds.length || new Set(options.snapshotIds).size !== options.snapshotIds.length || !options.validationTrajectoryIds.length) throw new Error("Choose unique snapshots and entire validation trajectories.");
	const root = realpathSync(projectDir), destination = options.destination ? resolve(root, options.destination) : join(accelerationRoot(root), "exports", `export-${randomUUID()}`);
	if (!destination.startsWith(root + sep) || existsSync(destination)) throw new Error("Dataset export needs a new directory inside this project.");
	const loaded: Array<Awaited<ReturnType<typeof loadSnapshot>>> = []; for (const id of options.snapshotIds) loaded.push(await loadSnapshot(root, id));
	if (loaded.some(r => !r.snapshot.quality.eligibleForTraining)) throw new Error("Only verified reference full-order samples may enter a training dataset; review warnings first.");
	const modelId = options.modelId ?? "thermal-model"; assertId(modelId, "model id");
	const parameterNames = options.parameterNames ?? Object.keys(loaded[0].snapshot.parameters).filter(k => loaded.every(r => Object.hasOwn(r.snapshot.parameters, k)));
	if (parameterNames.some(k => loaded.some(r => !Object.hasOwn(r.snapshot.parameters, k)))) throw new Error("A selected parameter is absent from a sample.");
	const seenRuns = new Set<string>(), seenFields = new Set<string>();
	for (const { snapshot } of loaded) {
		const run = snapshot.provenance.runId, fields = valueHash({ meshHash: snapshot.provenance.meshHash, regions: snapshot.regions.map(r => ({ name: r.name, fields: r.fields })).sort((a, b) => a.name.localeCompare(b.name)) });
		if (seenRuns.has(run) || seenFields.has(fields)) throw new Error("Duplicate native run or field data cannot be independent training/validation samples, regardless of family or trajectory annotations.");
		seenRuns.add(run); seenFields.add(fields);
	}
	const rows = loaded.map(r => ({ nativePath: `sources/${r.snapshot.id}`, path: `samples/${r.snapshot.id}.json`, split: options.validationTrajectoryIds.includes(r.snapshot.provenance.trajectoryId) ? "validation" as const : "train" as const, familyId: r.snapshot.provenance.familyId, trajectoryId: r.snapshot.provenance.trajectoryId, sha256: r.summary.snapshotSha256 }));
	if (!rows.some(r => r.split === "train") || !rows.some(r => r.split === "validation")) throw new Error("At least one complete training and validation trajectory is required.");
	if (options.validationTrajectoryIds.some(id => !rows.some(r => r.trajectoryId === id))) throw new Error("Unknown validation trajectory.");
	const manifest = { schemaVersion: 1, modelId, kind: options.kind ?? "pod", groupBy: "trajectoryId", fieldNames: options.fieldNames ?? ["T"], parameterNames, samples: rows, options: {} };
	const datasetHash = valueHash(manifest); const stage = `${destination}.tmp-${randomUUID()}`; mkdirSync(join(stage, "samples"), { recursive: true });
	try {
		for (let i = 0; i < loaded.length; i++) {
			writeFileSync(join(stage, rows[i].path), readFileSync(join(loaded[i].directory, "snapshot.json")), { flag: "wx", mode: 0o400 });
			// Preserve sealed source evidence in portable exports, including legacy snapshots.
			const integrity = JSON.parse(readFileSync(join(loaded[i].directory, "integrity.json"), "utf8")) as Integrity;
			for (const folder of ["system", "constant", "0", "0.orig"]) mkdirSync(join(stage, rows[i].nativePath, folder), { recursive: true });
			for (const f of integrity.sourceFiles) {
				const output = join(stage, rows[i].nativePath, f.path); mkdirSync(dirname(output), { recursive: true });
				writeFileSync(output, readFileSync(join(loaded[i].directory, "native", f.path)), { flag: "wx", mode: 0o400 });
			}
		}
		writeFileSync(join(stage, "manifest.json"), JSON.stringify({ ...manifest, datasetHash }, null, 2), { flag: "wx" }); mkdirSync(dirname(destination), { recursive: true }); renameSync(stage, destination);
	} catch (e) { rmSync(stage, { recursive: true, force: true }); throw e; }
	return { manifestPath: join(destination, "manifest.json"), datasetHash, samples: rows.length, train: rows.filter(r => r.split === "train").length, validation: rows.filter(r => r.split === "validation").length };
}
export function readStageCosts(caseDir: string): StageCosts { try { return JSON.parse(readFileSync(join(caseDir, ".thermal", "acceleration-costs.json"), "utf8")) as StageCosts; } catch { return {}; } }
export function writeStageCosts(caseDir: string, costs: StageCosts): void { writeJsonAtomic(join(caseDir, ".thermal", "acceleration-costs.json"), { ...readStageCosts(caseDir), ...costs }); }
