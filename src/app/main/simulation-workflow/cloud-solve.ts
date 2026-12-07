import { bindRunPlan, type AnalysisPlan } from "../../../workflow/analysis-plan.ts";
import { cloudResourceUsage } from "../../../engine/cloud-handoff/resource-usage.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import type { CaseMeta } from "../../../engine/analysis.ts";
import type { MeshReport } from "../../../engine/types.ts";
import type { CloudInputManifest, CloudResultManifest } from "../../../engine/cloud-handoff/contract.ts";
import { exportCheckedMeshPackage, requireCloudSolveCase, stageCloudJobPackage } from "../../../engine/cloud-handoff/export.ts";
import { stable } from "../../../engine/export/snapshot.ts";
import { caseInputsHash, digestPattern, jsonHash, readNativeJson, sha256, SimulationExecutionStore, writeWorkflowRecord, type ExecutionRecord } from "./execution-store.ts";
import { cloudDigest, cloudRelative, cloudTree, copyCloudFile, type CloudFileDigest } from "./cloud-files.ts";
import { validateCloudField, verifyCloudResult } from "./cloud-result.ts";
import { checkedResidentResultMesh, copyResidentResultMesh } from "./cloud-resident-result.ts";
import { persistCloudSolveReturn } from "./cloud-return-storage.ts";
import { acceptedMpiMesh, CloudMpiUnsupported } from "./cloud-mpi.ts";
import type { ResidentCloudSource } from "./cloud-mesh.ts";

interface ExportRecord { version: 1; manifest: CloudInputManifest; source: ExecutionRecord; purpose?: "mpi-trial" }
interface ImportRecord { version: 1; exportId: string; resultHash: string; attemptId: string; caseName: string }
interface ImportProvenance { version: 1; exportId: string; resultHash: string; sourceAttemptId: string; taskId: string; runId: string; inputsHash: string; resourceUsage?: CloudResultManifest["resourceUsage"]; environment?: CloudResultManifest["environment"]; remoteRunId?: string; files: CloudFileDigest[] }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export interface ManagedCloudPackage {
	directory: string;
	exportId: string;
	inputFingerprint: string;
	bytes: number;
	cells: number;
}

export interface ExpectedCloudResult { exportId: string; inputFingerprint: string; cores: number; analysisPlan?: AnalysisPlan | null }
interface ResidentImport {
	source: ResidentCloudSource;
	checkMesh(stage: string, signal: AbortSignal): Promise<MeshReport>;
}

/** The only authority for imported results is a locally registered export of this task. */
export class TaskCloudSolve {
	private readonly folder: string;
	private readonly store: SimulationExecutionStore;
	private readonly taskId: string;
	constructor(store: SimulationExecutionStore, taskId: string) {
		this.store = store; this.taskId = taskId;
		this.folder = `.thermal/simulation-workflow/${taskId}/cloud`;
	}
	private directory(suffix = "") { return projectGeometryDirectory(this.store.projectDir, `${this.folder}${suffix ? "/" + suffix : ""}`); }
	private projectId() {
		const project = readNativeJson(join(this.store.projectDir, ".thermal/cloud-project.json")).value as { version: number; id: string };
		if (project.version !== 1 || !uuid.test(project.id)) throw new Error("The local cloud project identity is invalid.");
		return project.id;
	}
	private ensureProjectId() {
		const path = join(projectGeometryDirectory(this.store.projectDir, ".thermal"), "cloud-project.json");
		if (!existsSync(path)) writeWorkflowRecord(path, { version: 1, id: randomUUID() });
		return this.projectId();
	}
	private current(fingerprint: string, attemptId?: string): ExecutionRecord {
		const record = this.store.read();
		if (!record || record.fingerprint !== fingerprint || (attemptId !== undefined && record.attemptId !== attemptId) ||
			record.stage !== "mesh_ready" || record.runId || this.store.hasClaim(record))
			throw new Error("Cloud export requires this task's current checked mesh awaiting solver approval.");
		return record;
	}
	private async checked(record: ExecutionRecord, fingerprint: string, signal?: AbortSignal) {
		if (record.fingerprint !== fingerprint || !record.inputsHash || !record.caseHash || !record.meshHash)
			throw new Error("The current mesh receipt lacks frozen input identities.");
		const caseDir = this.store.caseDir(record), meta = readNativeJson(join(caseDir, ".thermal/case.json"));
		const mesh = readNativeJson(join(caseDir, ".thermal/mesh.json"));
		const report = mesh.value as MeshReport;
		if (meta.hash !== record.caseHash || mesh.hash !== record.meshHash || jsonHash((meta.value as CaseMeta).spec) !== record.specHash ||
			report.checkMeshPassed !== true || report.problems.length || report.quality?.mode !== "strict" || !report.quality.passed ||
			report.quality.regions.some(region => region.status !== "passed") || await caseInputsHash(caseDir, signal) !== record.inputsHash)
			throw new Error("The accepted Case inputs or strict mesh receipt changed.");
		return { caseDir, meta: meta.value as CaseMeta, mesh: report };
	}
	async export(destination: string, fingerprint: string, validate?: () => Promise<unknown>): Promise<{ exportId: string; caseId: string }> {
		const record = this.current(fingerprint);
		const manifest = await this.saveExport(destination, record, validate);
		return { exportId: manifest.handoffId, caseId: record.caseName };
	}
	private async saveExport(destination: string, record: ExecutionRecord, validate?: () => Promise<unknown>, managed = false, signal?: AbortSignal, purpose?: ExportRecord["purpose"]) {
		const { fingerprint } = record;
		const { caseDir } = await this.checked(record, fingerprint, signal);
		const exporter = managed ? stageCloudJobPackage : exportCheckedMeshPackage;
		const manifest = await exporter({ projectDir: this.store.projectDir, caseDir, destination, signal,
			identity: { project: this.ensureProjectId(), task: this.taskId, attempt: record.attemptId, fingerprint, specHash: record.specHash,
				inputsHash: record.inputsHash!, caseHash: record.caseHash!, meshHash: record.meshHash! } });
		await validate?.();
		await this.checked(this.current(fingerprint, record.attemptId), fingerprint, signal);
		writeWorkflowRecord(join(this.directory("exports"), manifest.handoffId + ".json"), { version: 1, manifest, source: record, purpose } satisfies ExportRecord);
		return manifest;
	}

	async residentJobPackage(jobId: string, fingerprint: string, source: ResidentCloudSource, validate: () => Promise<unknown>,
		signal: AbortSignal, create: boolean): Promise<ManagedCloudPackage> {
		if (!uuid.test(jobId)) throw new Error("The cloud job identifier is invalid.");
		const directory = this.directory(`jobs/${jobId}`);
		const path = join(directory, "package");
		const meshJobId = source.input.handoffId;
		const residentSource = { meshJobId, receiptSha256: source.receiptSha256 };
		const record: ExecutionRecord = {
			version: 1, taskId: this.taskId, attemptId: meshJobId, fingerprint, caseName: source.caseName,
			specHash: jsonHash(source.meta.spec), caseHash: source.hash, meshHash: source.receiptSha256,
			inputsHash: sha256(stable({ recipeHash: source.recipeHash, residentSource, files: source.receipt.files })),
			stage: "mesh_ready", updatedAt: new Date().toISOString(), message: "Retained remote mesh source.",
		};
		const identity = { project: create ? this.ensureProjectId() : this.projectId(), task: this.taskId, attempt: meshJobId,
			fingerprint, specHash: record.specHash, inputsHash: record.inputsHash!, caseHash: record.caseHash!, meshHash: record.meshHash! };
		if (!existsSync(path)) {
			if (!create) throw new Error("The reviewed resident solver configuration is unavailable.");
			const staging = join(directory, "package.staging");
			await rm(staging, { recursive: true, force: true });
			const mesh: MeshReport = { cells: source.receipt.cells, regions: source.receipt.regions.map(({ name, kind, cells }) => ({ name, kind, cells })),
				checkMeshPassed: true, problems: [], quality: source.receipt.quality };
			const manifest = await stageCloudJobPackage({ projectDir: this.store.projectDir, caseDir: source.caseDir, destination: staging,
				identity, resident: { source: residentSource, mesh }, signal });
			await validate();
			signal.throwIfAborted();
			writeWorkflowRecord(join(this.directory("exports"), manifest.handoffId + ".json"), { version: 1, manifest, source: record } satisfies ExportRecord);
			await rename(staging, path);
		}
		const { manifest, saved } = this.managedExport(path);
		if (stable(manifest.identity) !== stable(identity) || stable(manifest.residentSource) !== stable(residentSource) ||
			saved.source.caseName !== record.caseName || manifest.files.some(file => file.path.split("/").includes("polyMesh")))
			throw new Error("The reviewed solver configuration differs from the retained mesh and task.");
		const bytes = await this.packageBytes(path, manifest, signal);
		await validate();
		return { directory: path, exportId: manifest.handoffId, inputFingerprint: manifest.inputFingerprint, bytes, cells: source.receipt.cells };
	}

	async checkJobSource(fingerprint: string, attemptId: string, signal?: AbortSignal): Promise<void> {
		const { meta } = await this.checked(this.current(fingerprint, attemptId), fingerprint, signal);
		requireCloudSolveCase(meta);
	}

	async mpiMeshEvidence(fingerprint: string, attemptId: string, signal: AbortSignal) {
		const record = this.current(fingerprint, attemptId);
		const { mesh, meta } = await this.checked(record, fingerprint, signal);
		requireCloudSolveCase(meta);
		if (meta.spec.sweep || meta.spec.rve)
			throw new CloudMpiUnsupported("MPI recommendations and trials are unavailable for parameter-sweep and RVE Cases.");
		return acceptedMpiMesh({ meshSha256: record.meshHash!, inputsSha256: record.inputsHash!, cells: mesh.cells,
			regions: mesh.regions.map(({ name, cells }) => ({ name, cells })) },
			mesh.quality?.regions.map(({ name, cells }) => ({ name, cells })));
	}

	async jobPackage(jobId: string, fingerprint: string, attemptId: string, validate: () => Promise<unknown>, signal: AbortSignal, create: boolean, purpose?: ExportRecord["purpose"]): Promise<ManagedCloudPackage> {
		if (!uuid.test(jobId)) throw new Error("The cloud job identifier is invalid.");
		const record = this.current(fingerprint, attemptId);
		const directory = this.directory(`jobs/${jobId}`);
		const path = join(directory, "package");
		let packageExists = true;
		try { await lstat(path); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; packageExists = false; }
		if (!packageExists) {
			if (!create) throw new Error("The locally reviewed cloud package is unavailable.");
			const staging = join(directory, "package.staging");
			await rm(staging, { recursive: true, force: true });
			await this.saveExport(staging, record, validate, true, signal, purpose);
			signal.throwIfAborted();
			await rename(staging, path);
		}
		const { mesh } = await this.checked(record, fingerprint, signal);
		const { manifest, saved } = this.managedExport(path);
		if (manifest.residentSource || saved.purpose !== purpose || saved.source.attemptId !== attemptId || saved.source.fingerprint !== fingerprint ||
			saved.source.inputsHash !== record.inputsHash)
			throw new Error("The managed cloud package differs from the locally frozen mesh export.");
		const bytes = await this.packageBytes(path, manifest, signal);
		await validate();
		const current = this.current(fingerprint, attemptId);
		if (current.inputsHash !== record.inputsHash || current.meshHash !== record.meshHash)
			throw new Error("The checked mesh changed while the cloud package was being reviewed.");
		return { directory: path, exportId: manifest.handoffId, inputFingerprint: manifest.inputFingerprint, bytes, cells: mesh.cells };
	}

	private managedExport(path: string) {
		const manifest = readNativeJson(join(path, "input-manifest.json")).value as CloudInputManifest;
		if (manifest?.format !== "thermal-cloud-input-v1" || !uuid.test(manifest.handoffId) || !digestPattern.test(manifest.inputFingerprint) || !Array.isArray(manifest.files))
			throw new Error("The managed cloud package manifest is invalid.");
		const saved = readNativeJson(join(this.directory("exports"), manifest.handoffId + ".json")).value as ExportRecord;
		if (saved.version !== 1 || saved.source.taskId !== this.taskId || manifest.identity?.project !== this.projectId() ||
			stable(saved.manifest) !== stable(manifest))
			throw new Error("The managed cloud package differs from the locally frozen export.");
		return { manifest, saved };
	}

	private async packageBytes(path: string, manifest: CloudInputManifest, signal: AbortSignal) {
		const files = new Map(manifest.files.map(file => [file.path, file]));
		const names = await cloudTree(path, signal);
		if (files.size !== manifest.files.length || names.length !== files.size + 1 || !names.includes("input-manifest.json"))
			throw new Error("The managed cloud package files changed.");
		let bytes = 0;
		for (const name of names) {
			const actual = await cloudDigest(path, name, signal);
			const expected = files.get(name);
			if (name !== "input-manifest.json" && (!expected || actual.sha256 !== expected.sha256 || actual.size !== expected.bytes))
				throw new Error("A managed cloud package file changed since export.");
			bytes += actual.size;
		}
		return bytes;
	}

	async import(source: string, fingerprint: string, validate?: () => Promise<unknown>, expected?: ExpectedCloudResult, signal?: AbortSignal,
		resident?: ResidentImport): Promise<ExecutionRecord> {
		let stage: string | undefined;
		try {
			signal?.throwIfAborted();
			let root = resolve(source);
			if ((await lstat(root)).isFile()) { if (basename(root) !== "result-manifest.json") throw new Error("Select the cloud return directory or its result-manifest.json."); root = dirname(root); }
			if (await realpath(root) !== root) throw new Error("The cloud return directory must not contain links.");
			const manifestPath = join(root, "result-manifest.json");
			if ((await lstat(manifestPath)).size > 16 * 1024 * 1024) throw new Error("The result manifest exceeds the supported size.");
			readNativeJson(manifestPath);
			const manifestBytes = await readFile(manifestPath);
			if (manifestBytes.length > 16 * 1024 * 1024) throw new Error("The result manifest exceeds the supported size.");
			const result = JSON.parse(manifestBytes.toString("utf8")) as CloudResultManifest;
			if (result.format !== "thermal-cloud-result-v1" || !uuid.test(result.handoffId) || !digestPattern.test(result.inputFingerprint) || !Array.isArray(result.files))
				throw new Error("The cloud return manifest is invalid.");
			const resourceUsage = result.resourceUsage === undefined ? undefined : cloudResourceUsage.parse(result.resourceUsage);
			if (expected && (result.handoffId !== expected.exportId || result.inputFingerprint !== expected.inputFingerprint ||
				result.environment?.cores !== expected.cores || result.identity?.project !== this.projectId()))
				throw new Error("The cloud return differs from the approved job export or processor count.");
			const resultHash = sha256(manifestBytes);
			const entry = readNativeJson(join(this.directory("exports"), result.handoffId + ".json")).value as ExportRecord;
			if (entry.version !== 1 || entry.purpose === "mpi-trial" || entry.source.taskId !== this.taskId || result.identity?.task !== this.taskId ||
				stable(entry.manifest.identity) !== stable(result.identity) || entry.manifest.handoffId !== result.handoffId ||
				entry.manifest.inputFingerprint !== result.inputFingerprint || entry.manifest.identity.fingerprint !== fingerprint)
				throw new Error("This cloud return belongs to a different task, export or setup.");
			if (!!resident !== !!entry.manifest.residentSource || stable(result.residentSource) !== stable(entry.manifest.residentSource))
				throw new Error("Retrieve this return through the original approved job and mesh receipt.");
			const topology = resident ? checkedResidentResultMesh(resident.source, entry.manifest, result) : undefined;
			const current = this.store.read();
			const duplicate = current?.importedCloud?.exportId === result.handoffId && current.importedCloud.resultHash === resultHash;
			if (!resident && !duplicate && (!current || current.attemptId !== entry.source.attemptId || current.fingerprint !== fingerprint ||
				current.stage !== "mesh_ready" || current.runId || this.store.hasClaim(current)))
				throw new Error("This export is stale or its task already has another solver result. The current attempt was preserved.");
			if (resident && current?.importedCloud?.exportId === result.handoffId && !duplicate)
				throw new Error("A conflicting full result for the approved resident solve was received.");
			if ((await lstat(join(root, "input-manifest.json"))).size > 16 * 1024 * 1024) throw new Error("The returned input manifest is too large.");
			const sourceManifest = readNativeJson(join(root, "input-manifest.json")).value;
			if (stable(sourceManifest) !== stable(entry.manifest)) throw new Error("The returned input manifest differs from the locally frozen export.");
			const names = new Set<string>();
			for (const file of result.files) {
				if (!cloudRelative(file.path) || names.has(file.path) || !digestPattern.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0)
					throw new Error("The return file list contains unsafe, duplicate or invalid entries.");
				names.add(file.path);
				const actual = await cloudDigest(root, file.path, signal);
				if (actual.size !== file.bytes || actual.sha256 !== file.sha256) throw new Error("A returned file differs from its recorded digest.");
			}
			const tree = await cloudTree(root, signal);
			if (tree.length !== names.size + 1 || !tree.includes("result-manifest.json") || tree.some(path => path !== "result-manifest.json" && !names.has(path)))
				throw new Error("The return directory contains unlisted or missing files.");
			for (const input of entry.manifest.files) {
				const actual = result.files.find(file => file.path === input.path);
				if (!actual || input.bytes !== actual.bytes || input.sha256 !== actual.sha256) throw new Error("The returned Case inputs differ from the exported checked mesh.");
			}
			if (!names.has("input-manifest.json") || !names.has("case/.thermal/run.json") || !names.has("case/log.solver")) throw new Error("The return is missing its native input, run or solver evidence.");
			const saved = readNativeJson(join(root, "case/.thermal/run.json")).value as { runId?: string; state?: string; iterations?: number };
			if (saved.runId !== result.runId || saved.state !== result.state || result.state !== "converged" ||
				!new RegExp(`^cloud-${result.handoffId}@[0-9]{1,16}$`).test(result.runId) || (typeof saved.iterations !== "number" || Number(result.finalTime) - saved.iterations < 0 || Number(result.finalTime) - saved.iterations > 10))
				throw new Error("The returned run identity and reconstructed time do not match this export.");
			if (result.environment?.openfoam !== "OpenCFD-v2512" || typeof result.environment.foamVersion !== "string" || !/\b(?:v|version[= ]*)?2512\b/i.test(result.environment.foamVersion) || result.environment.foamVersion.length > 1024 || !Number.isSafeInteger(result.environment.cores) || result.environment.cores < 1 || result.environment.cores > 4096)
				throw new Error("The return does not identify a supported target environment.");
			// Actual execution dictionaries must match the frozen inputs; only decomposition count may change.
			for (const input of entry.manifest.files.filter(file => file.path.startsWith("case/system/"))) {
				signal?.throwIfAborted();
				const actualPath = "execution/" + input.path.slice(5);
				if (!names.has(actualPath)) throw new Error("The actual remote execution dictionaries are incomplete.");
				const original = await readFile(join(root, input.path), "utf8"), executed = await readFile(join(root, actualPath), "utf8");
				const normalize = (value: string) => basename(input.path) === "decomposeParDict" ? value.replace(/(\bnumberOfSubdomains\s+)\d+(\s*;)/g, "$1<cores>$2") : value;
				if (normalize(original) !== normalize(executed)) throw new Error("The actual remote solver configuration differs from the frozen export.");
			}
			if (result.files.some(file => file.path.startsWith("execution/") && !entry.manifest.files.some(input => "execution/" + input.path.slice(5) === file.path)))
				throw new Error("The remote execution contains an unexpected configuration file.");
			if (current && duplicate) {
				await verifyImportedCloud(this.store.caseDir(current), current, signal);
				await validate?.();
				await persistCloudSolveReturn(this.store.projectDir, this.taskId, root, result, resultHash, signal);
				await validate?.();
				return current;
			}
			const sourceRecord = entry.source;
			const local = resident ? undefined : await this.checked(current!, fingerprint, signal);
			const checked = resident?.source ?? local!;
			const journalFile = join(this.directory("imports"), result.handoffId + ".json");
			let journal: ImportRecord;
			if (existsSync(journalFile)) {
				journal = readNativeJson(journalFile).value as ImportRecord;
				if (journal.version !== 1 || journal.exportId !== result.handoffId || journal.resultHash !== resultHash || !uuid.test(journal.attemptId) ||
					journal.caseName !== sourceRecord.caseName.replace(sourceRecord.attemptId, journal.attemptId)) throw new Error("A conflicting return for this export was archived; existing evidence was preserved.");
			} else {
				const attemptId = randomUUID();
				journal = { version: 1, exportId: result.handoffId, resultHash, attemptId, caseName: sourceRecord.caseName.replace(sourceRecord.attemptId, attemptId) };
			}
			const finalDir = join(this.store.projectDir, "cases", journal.caseName);
			if (existsSync(finalDir)) {
				const recovered = readNativeJson(join(finalDir, ".thermal/cloud-execution.json")).value as ExecutionRecord;
				if (recovered.attemptId !== journal.attemptId || recovered.importedCloud?.resultHash !== resultHash) throw new Error("The imported result destination is already occupied.");
				await verifyImportedCloud(finalDir, recovered, signal);
				await validate?.();
				await persistCloudSolveReturn(this.store.projectDir, this.taskId, root, result, resultHash, signal);
				await validate?.();
				if (!resident) await this.checked(this.current(fingerprint), fingerprint, signal);
				if (current) this.store.archive(current);
				return this.store.write(recovered);
			}
			stage = join(projectGeometryDirectory(this.store.projectDir, "cases"), ".cloud-" + randomUUID());
			await mkdir(stage);
			// Preserve exact local native inputs and 0.orig; transfer no remote executable/configuration into them.
			for (const path of await cloudTree(checked.caseDir, signal)) {
				signal?.throwIfAborted();
				if (/^(?:constant|system|0|0\.orig)\//.test(path) || [".thermal/case.json", ".thermal/mesh.json", ".thermal/initialization.json", ".thermal/dataset-context.json", ".thermal/cad-source.json"].includes(path))
					await copyCloudFile(checked.caseDir, stage, path);
			}
			let mesh: MeshReport;
			if (resident && topology) {
				await copyResidentResultMesh(root, stage, topology, signal);
				mesh = await resident.checkMesh(stage, signal ?? new AbortController().signal);
			} else mesh = local!.mesh;
			for (const file of result.files) {
				signal?.throwIfAborted();
				if (!file.path.startsWith("case/")) {
					if (file.path.startsWith("execution/")) await copyCloudFile(root, stage, file.path, ".thermal/cloud-evidence/" + file.path);
					else if (!["input-manifest.json", "README.md", "run-remote.py"].includes(file.path)) throw new Error("The return contains an unsupported top-level file.");
					continue;
				}
				const path = file.path.slice(5);
				if (topology?.has(file.path)) continue;
				if (resident && path === "log.checkMesh") await copyCloudFile(root, stage, file.path, ".thermal/cloud-evidence/remote-checkMesh.log");
				else if (/^(?:[1-9][0-9]*\/|postProcessing\/)/.test(path) || /^log\.(?:solver|checkMesh|decomposePar|reconstructPar)$/.test(path)) {
					if (/^[1-9][0-9]*\//.test(path) && path.split("/")[0] !== result.finalTime) throw new Error("The return contains an unrelated result time.");
					await copyCloudFile(root, stage, file.path, path);
					const copied = await cloudDigest(stage, path, signal);
					if (copied.sha256 !== file.sha256 || copied.size !== file.bytes) throw new Error("A returned result changed during import.");
				}
				else if (!entry.manifest.files.some(input => input.path === file.path) && path !== ".thermal/run.json")
					throw new Error("The returned Case contains an unsupported output file.");
			}
			await copyCloudFile(root, stage, "case/.thermal/run.json", ".thermal/cloud-evidence/remote-run.json");
			if (resident) {
				const receiptPath = ".thermal/cloud-evidence/resident-mesh-receipt.json";
				await copyCloudFile(resident.source.job, stage, "resident-mesh-receipt.json", receiptPath);
				if ((await cloudDigest(stage, receiptPath, signal)).sha256 !== resident.source.receiptSha256)
					throw new Error("The original retained mesh receipt changed during import.");
			}
			writeWorkflowRecord(join(stage, ".thermal/cloud-evidence/input-manifest.json"), entry.manifest);
			writeWorkflowRecord(join(stage, ".thermal/cloud-evidence/result-manifest.json"), result);
			for (const input of entry.manifest.files.filter(file => /^case\/0\/[^/]+\/[^/]+$/.test(file.path))) {
				const fieldPath = result.finalTime + input.path.slice(6);
				const output = await cloudDigest(stage, fieldPath, signal);
				await validateCloudField(join(stage, fieldPath), basename(fieldPath));
				if (!output.size) throw new Error("The return is missing a reconstructed final field.");
			}
			const checkedResult = await verifyCloudResult(stage, result.finalTime, checked.meta, mesh);
			const stamp = result.runId.split("@")[1], runId = `${journal.caseName}@${stamp}`;
			writeWorkflowRecord(join(stage, ".thermal/run.json"), { runId, state: "converged", caseDir: ".", iterations: checkedResult.facts.iterations,
				maxResidual: checkedResult.facts.maxResidual, flowResidual: checkedResult.facts.flowResidual, cores: result.environment?.cores ?? 1 });
			const inputsHash = await caseInputsHash(stage, signal);
			if (!resident && inputsHash !== current!.inputsHash) throw new Error("The local import changed the checked Case inputs.");
			if (expected?.analysisPlan !== undefined) bindRunPlan(stage, this.taskId, sourceRecord.specHash, expected.analysisPlan ?? undefined);
			const outputFiles: CloudFileDigest[] = [];
			for (const path of await cloudTree(stage, signal)) if (!/^(?:constant|system|0|0\.orig)\//.test(path) && ![".thermal/case.json", ".thermal/mesh.json", ".thermal/initialization.json", ".thermal/dataset-context.json", ".thermal/cad-source.json"].includes(path)) outputFiles.push(await cloudDigest(stage, path, signal));
			const provenance: ImportProvenance = { version: 1, exportId: result.handoffId, resultHash, sourceAttemptId: sourceRecord.attemptId,
				taskId: this.taskId, runId, inputsHash, resourceUsage, environment: result.environment, remoteRunId: result.runId, files: outputFiles };
			writeWorkflowRecord(join(stage, ".thermal/cloud-import.json"), provenance);
			const imported: ExecutionRecord = { ...(resident ? sourceRecord : current!), attemptId: journal.attemptId, caseName: journal.caseName, stage: "verified", runId,
				...(resident && { mesh, inputsHash, meshHash: readNativeJson(join(stage, ".thermal/mesh.json")).hash }),
				updatedAt: new Date().toISOString(), message: "Cloud results passed local native checks. View results or manually send /reportsim.",
				verification: checkedResult.verification, metrics: checkedResult.metrics, savedRunHash: readNativeJson(join(stage, ".thermal/run.json")).hash,
				importedCloud: { exportId: result.handoffId, resultHash, sourceAttemptId: sourceRecord.attemptId, provenanceHash: readNativeJson(join(stage, ".thermal/cloud-import.json")).hash } };
			writeWorkflowRecord(join(stage, ".thermal/cloud-execution.json"), imported);
			await validate?.();
			await persistCloudSolveReturn(this.store.projectDir, this.taskId, root, result, resultHash, signal);
			await validate?.();
			if (!resident) await this.checked(this.current(fingerprint), fingerprint, signal);
			writeWorkflowRecord(journalFile, journal);
			await rename(stage, finalDir); stage = undefined;
			if (current) this.store.archive(current);
			return this.store.write(imported);
		} catch (error) {
			const archive = this.directory("rejected");
			if (stage && existsSync(stage)) await rename(stage, join(archive, randomUUID()));
			writeWorkflowRecord(join(archive, randomUUID() + ".json"), { version: 1, at: new Date().toISOString(), reason: "Cloud result rejected; current task and source Case preserved." });
			// Never expose package/provider filesystem paths through IPC errors.
			if (error instanceof Error && !/(?:\/(?:Users|private|tmp|home|opt)\/|ENOENT|EACCES|ENOTDIR)/.test(error.message)) throw error;
			throw new Error("The cloud return could not be verified. Its original files and the current task were preserved.");
		}
	}
}

export function importedCloudAuthority(caseDir: string, record: ExecutionRecord): boolean {
	if (!record.importedCloud) return false;
	const native = readNativeJson(join(caseDir, ".thermal/cloud-import.json"));
	const row = native.value as ImportProvenance;
	if (native.hash !== record.importedCloud.provenanceHash || row.version !== 1 || row.exportId !== record.importedCloud.exportId ||
		row.resultHash !== record.importedCloud.resultHash || row.taskId !== record.taskId || row.runId !== record.runId || row.inputsHash !== record.inputsHash)
		throw new Error("The local cloud result provenance no longer matches this task.");
	return true;
}
export async function verifyImportedCloud(caseDir: string, record: ExecutionRecord, signal?: AbortSignal): Promise<void> {
	if (!importedCloudAuthority(caseDir, record)) throw new Error("The local cloud result provenance is unavailable.");
	const row = readNativeJson(join(caseDir, ".thermal/cloud-import.json")).value as ImportProvenance;
	if (await caseInputsHash(caseDir, signal) !== row.inputsHash || !Array.isArray(row.files)) throw new Error("The imported Case inputs changed.");
	for (const file of row.files) {
		const actual = await cloudDigest(caseDir, file.path, signal);
		if (actual.sha256 !== file.sha256 || actual.size !== file.size) throw new Error("The imported result fields or monitors changed.");
	}
}
