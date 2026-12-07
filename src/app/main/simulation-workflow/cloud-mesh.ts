import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { CaseMeta } from "../../../engine/analysis.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { caseDirectory } from "../../../engine/case-directory.ts";
import { CLOUD_MESH_INPUT_FILES, MESH_INPUT_FORMAT, type CloudMeshInput } from "../../../engine/cloud-handoff/mesh-contract.ts";
import { cloudMeshRunner } from "../../../engine/cloud-handoff/mesh-runner.ts";
import { checkedResidentMeshReceipt, residentMeshPolicy } from "../../../engine/cloud-handoff/resident-contract.ts";
import { verifyStructuredMeshGeometry } from "../../../engine/foam/structured-mesh.ts";
import { dictionary } from "../../../engine/foam/dict.ts";
import type { MeshReport, SimulationEngine } from "../../../engine/types.ts";
import { inputFiles, sourceChunks, totalBytes } from "../cloud-jobs/transfer.ts";
import { cloudDigest, cloudTree, copyCloudFile } from "./cloud-files.ts";
import { readCloudPreviewArtifact } from "./cloud-job-preview.ts";
import { checkedMeshReturn, checkFoamMeshFile, checkInputManifest, checkMeshPlan, cloudMeshProblem, meshInputFingerprint, readMeshManifest } from "./cloud-mesh-recipe.ts";
import type { ManagedCloudPackage } from "./cloud-solve.ts";
import type { SimulationExecutionSetup } from "./execution.ts";
import { caseInputsHash, jsonHash, readNativeJson, SimulationExecutionStore, writeWorkflowRecord, type ExecutionRecord } from "./execution-store.ts";

const controlDict = dictionary("system", "controlDict", {
	application: "blockMesh", startFrom: "startTime", startTime: 0, stopAt: "endTime", endTime: 1, deltaT: 1,
	writeControl: "timeStep", writeInterval: 1, writeFormat: "ascii", writePrecision: 17, writeCompression: "off",
});
const timeout = 30 * 60_000;
const cadSourceRecord = ".thermal/cad-source.json";
const localRecipeFiles = new Set([".thermal/case.json", cadSourceRecord, ".thermal/acceleration-costs.json", "surface-power.json"]);

interface MeshReceipt { version: 1; resultHash: string; recipeHash: string; record: ExecutionRecord }
export interface ExpectedCloudMesh { jobId: string; exportId: string; inputFingerprint: string }
export interface ExpectedResidentMesh extends ExpectedCloudMesh { destinationIdentity: string; revision: number; receiptSha256?: string }
export type ResidentCloudSource = Awaited<ReturnType<TaskCloudMesh["residentSource"]>>;
type ValidateSetup = () => Promise<SimulationExecutionSetup>;
type RecipeBasis = Pick<ExecutionRecord, "attemptId" | "stage" | "caseHash" | "inputsHash" | "runId">;

function recipeBasis(previous?: ExecutionRecord): RecipeBasis | undefined {
	return previous && { attemptId: previous.attemptId, stage: previous.stage, caseHash: previous.caseHash, inputsHash: previous.inputsHash, runId: previous.runId };
}

/** Freeze the native mesh plan and re-accept the returned mesh as an independent Case. */
export class TaskCloudMesh {
	private readonly store: SimulationExecutionStore;
	private readonly taskId: string;
	private readonly engine: Pick<SimulationEngine, "generateCase" | "mesh">;

	constructor(store: SimulationExecutionStore, taskId: string, engine: Pick<SimulationEngine, "generateCase" | "mesh">) {
		this.store = store;
		this.taskId = taskId;
		this.engine = engine;
	}

	private directory(jobId: string) {
		if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(jobId)) throw new Error("Invalid cloud mesh job identifier.");
		return projectGeometryDirectory(this.store.projectDir, `.thermal/simulation-workflow/${this.taskId}/cloud/jobs/${jobId}`);
	}

	problem(): string | undefined {
		const previous = this.store.read();
		if (previous && (["preparing", "starting", "running", "uncertain"].includes(previous.stage) ||
			previous.stage === "mesh_ready" && (previous.runId || this.store.hasClaim(previous))))
			return "Resolve the task's active native Case before preparing a cloud mesh.";
	}

	private prior(): ExecutionRecord | undefined {
		const problem = this.problem();
		if (problem) throw new Error(problem);
		return this.store.read();
	}

	private async checkRecipe(setup: SimulationExecutionSetup, caseDir: string, basis: RecipeBasis | undefined, signal: AbortSignal) {
		const { value, hash } = readNativeJson(join(caseDir, ".thermal/case.json"));
		const meta = value as CaseMeta;
		if (jsonHash(meta.spec) !== jsonHash(setup.spec)) throw new Error("The native mesh recipe no longer matches this setup.");
		checkMeshPlan(meta.plan, setup.spec);
		const names = await cloudTree(caseDir, signal);
		if (!names.length || names.some(name => name.split("/").includes("polyMesh") ||
			!/^(?:system|constant|0\.orig)\//.test(name) && !localRecipeFiles.has(name)))
			throw new Error("The native cloud recipe contains unexpected files.");
		if (meta.cadSourceIdentityVersion || names.includes(cadSourceRecord)) {
			if (!names.includes(cadSourceRecord)) throw new Error("The native mesh recipe is missing its CAD source receipt.");
			const { value } = readNativeJson(join(caseDir, cadSourceRecord));
			const frozen = value as { schemaVersion?: number; projectFile?: string; sha256?: string; sizeBytes?: number } | null;
			if (setup.spec.geometry.kind !== "cad" || !setup.cadSha256 || frozen?.schemaVersion !== 1 ||
				frozen.projectFile !== setup.spec.geometry.file || frozen.sha256 !== setup.cadSha256 ||
				typeof frozen.sizeBytes !== "number" || !Number.isSafeInteger(frozen.sizeBytes) || frozen.sizeBytes < 1)
				throw new Error("The native mesh recipe CAD source receipt differs from the reviewed STEP.");
		}
		const files = [];
		for (const name of names) files.push(await cloudDigest(caseDir, name, signal));
		return { meta, hash, recipeHash: jsonHash({ basis, cadSha256: setup.cadSha256, files }), names };
	}

	private assertSupported(setup: SimulationExecutionSetup) {
		const problem = cloudMeshProblem(setup.spec);
		if (problem || setup.spec.mesh.mesher !== "rectilinear") throw new Error(problem ?? "Choose a native rectilinear box grid before preparing a cloud mesh.");
	}

	async checkSource(setup: SimulationExecutionSetup, signal: AbortSignal, jobId?: string): Promise<void> {
		this.assertSupported(setup);
		const previous = recipeBasis(this.prior());
		if (!jobId) return;
		const stage = join(this.directory(jobId), "mesh-approval");
		const caseDir = join(stage, basename(caseDirectory(this.store.projectDir, setup.spec, jobId)));
		const { value: input } = await readMeshManifest<CloudMeshInput>(join(stage, "package"), "input-manifest.json");
		checkInputManifest(input, jobId, setup.fingerprint);
		if ((await this.checkRecipe(setup, caseDir, previous, signal)).recipeHash !== input.identity.recipeHash)
			throw new Error("The native mesh recipe or previous Case changed after review.");
	}

	async jobPackage(jobId: string, setup: SimulationExecutionSetup, validate: ValidateSetup, signal: AbortSignal, create: boolean, retainOnTarget = false): Promise<ManagedCloudPackage> {
		this.assertSupported(setup);
		const prior = recipeBasis(this.prior()), dir = this.directory(jobId);
		const approval = join(dir, "mesh-approval"), directory = join(approval, "package");
		const caseName = basename(caseDirectory(this.store.projectDir, setup.spec, jobId));
		if (!existsSync(approval)) {
			if (!create) throw new Error("The frozen blockMesh package is unavailable.");
			const stage = await mkdtemp(join(dir, "mesh-review-"));
			try {
				const native = await this.engine.generateCase(setup.spec, { caseKey: jobId, cloudMeshStaging: stage, strictMesh: true, skipCalibration: true, signal });
				if (native.caseDir !== join(stage, caseName) || realpathSync(native.caseDir) !== native.caseDir)
					throw new Error("The native blockMesh recipe was written to an unexpected directory.");
				const { meta, recipeHash } = await this.checkRecipe(await validate(), native.caseDir, prior, signal);
				if ((await this.checkRecipe(setup, native.caseDir, recipeBasis(this.prior()), signal)).recipeHash !== recipeHash)
					throw new Error("The native Case changed before the blockMesh recipe could be frozen.");
				const pkg = join(stage, "package");
				await copyCloudFile(native.caseDir, pkg, "system/blockMeshDict", "case/system/blockMeshDict");
				await writeFile(join(pkg, "case/system/controlDict"), controlDict, { flag: "wx", signal });
				await writeFile(join(pkg, "run-remote.py"), cloudMeshRunner, { flag: "wx", signal });
				const files = await Promise.all(CLOUD_MESH_INPUT_FILES.map(async name => {
					const { path, size: bytes, sha256 } = await cloudDigest(pkg, name, signal);
					return { path, bytes, sha256 };
				}));
				const manifest = { format: MESH_INPUT_FORMAT, handoffId: jobId, identity: { setupFingerprint: setup.fingerprint, recipeHash }, files,
					meshPolicy: { kind: "blockMesh-v2512", regions: meta.plan.regions.map(region => region.name), cells: meta.plan.cells,
						...(retainOnTarget && { resident: residentMeshPolicy(meta.plan, meta.spec) }) } } as const;
				writeWorkflowRecord(join(pkg, "input-manifest.json"), { ...manifest, inputFingerprint: meshInputFingerprint(manifest) });
				if (retainOnTarget) writeWorkflowRecord(join(stage, "resident-basis.json"), { prior });
				signal.throwIfAborted();
				await rename(stage, approval);
			} finally { await rm(stage, { recursive: true, force: true }); }
		}
		await this.checkSource(setup, signal, jobId);
		const { value: manifest } = await readMeshManifest<CloudMeshInput>(directory, "input-manifest.json");
		if (!!manifest.meshPolicy.resident !== retainOnTarget) throw new Error("The reviewed cloud mesh retention policy changed.");
		const files = await inputFiles(directory, jobId, manifest.inputFingerprint, retainOnTarget ? "resident-mesh" : "mesh");
		for await (const _ of sourceChunks(directory, files, signal)) { /* Verify the frozen bytes. */ }
		return { directory, exportId: jobId, inputFingerprint: manifest.inputFingerprint, bytes: totalBytes(files), cells: manifest.meshPolicy.cells };
	}

	private async residentRecipe(setup: SimulationExecutionSetup, expected: ExpectedResidentMesh, signal: AbortSignal, recoveryExport?: string) {
		this.assertSupported(setup);
		if (setup.revision !== expected.revision) throw new Error("The retained mesh belongs to a previous setup revision.");
		const job = this.directory(expected.jobId), approval = join(job, "mesh-approval");
		const caseName = basename(caseDirectory(this.store.projectDir, setup.spec, expected.jobId));
		const caseDir = join(approval, caseName);
		const { value: input } = await readMeshManifest<CloudMeshInput>(join(approval, "package"), "input-manifest.json");
		checkInputManifest(input, expected.exportId, setup.fingerprint);
		if (!input.meshPolicy.resident || expected.jobId !== expected.exportId || input.inputFingerprint !== expected.inputFingerprint)
			throw new Error("The retained mesh differs from the frozen recipe and approval.");
		const current = this.store.read();
		const recovering = !!recoveryExport && current?.importedCloud?.exportId === recoveryExport && current.importedCloud.sourceAttemptId === expected.jobId;
		const { prior } = readNativeJson(join(approval, "resident-basis.json")).value as { prior?: RecipeBasis };
		const recipe = await this.checkRecipe(setup, caseDir, recovering ? prior : recipeBasis(this.prior()), signal);
		if (recipe.recipeHash !== input.identity.recipeHash ||
			JSON.stringify(input.meshPolicy.resident) !== JSON.stringify(residentMeshPolicy(recipe.meta.plan, recipe.meta.spec)))
			throw new Error("The original setup, retained mesh policy or native Case changed after approval.");
		return { job, caseDir, caseName, input, ...recipe };
	}

	async checkResidentReceipt(raw: unknown, setup: SimulationExecutionSetup, expected: ExpectedResidentMesh, signal: AbortSignal) {
		const { input } = await this.residentRecipe(setup, expected, signal);
		return checkedResidentMeshReceipt(raw, { jobId: expected.jobId, handoffId: expected.exportId,
			inputFingerprint: expected.inputFingerprint, destinationIdentity: expected.destinationIdentity,
			setupFingerprint: setup.fingerprint, recipeHash: input.identity.recipeHash, policy: input.meshPolicy.resident });
	}

	async residentSource(setup: SimulationExecutionSetup, expected: ExpectedResidentMesh, signal: AbortSignal, recoveryExport?: string) {
		const recipe = await this.residentRecipe(setup, expected, signal, recoveryExport);
		const { raw, hash } = readCloudPreviewArtifact(join(recipe.job, "resident-mesh-receipt.json"));
		if (!expected.receiptSha256 || hash !== expected.receiptSha256) throw new Error("The saved retained mesh acceptance receipt changed.");
		const { receipt, sha256 } = checkedResidentMeshReceipt(raw, { jobId: expected.jobId, handoffId: expected.exportId,
			inputFingerprint: expected.inputFingerprint, destinationIdentity: expected.destinationIdentity,
			setupFingerprint: setup.fingerprint, recipeHash: recipe.input.identity.recipeHash, policy: recipe.input.meshPolicy.resident });
		if (sha256 !== hash) throw new Error("The retained mesh acceptance contains invalid encoding.");
		return { ...recipe, receipt, receiptSha256: sha256 };
	}

	async verifyResidentResultMesh(stage: string, source: ResidentCloudSource, signal: AbortSignal): Promise<MeshReport> {
		await verifyStructuredMeshGeometry(stage, source.meta.plan, signal);
		const mesh = await this.engine.mesh(stage, signal, undefined, { strictMesh: true, diagnoseMesh: true, verifyExistingBlockMesh: true });
		const regions = new Map(source.receipt.regions.map(region => [region.name, region]));
		if (mesh.cells !== source.receipt.cells || mesh.regions.length !== regions.size ||
			mesh.regions.some(region => {
				const prior = regions.get(region.name);
				return !prior || prior.cells !== region.cells || prior.kind !== region.kind || !regions.delete(region.name);
			}) || readNativeJson(join(stage, ".thermal/case.json")).hash !== source.hash)
			throw new Error("Local verification did not reproduce the accepted mesh regions and counts.");
		for (const expected of source.receipt.files) {
			const local = await cloudDigest(stage, expected.path, signal);
			if (local.sha256 !== expected.sha256 || local.size !== expected.bytes) throw new Error("Local verification changed the accepted resident mesh.");
		}
		return mesh;
	}

	async accept(source: string, setup: SimulationExecutionSetup, expected: ExpectedCloudMesh, validate: ValidateSetup,
		checkNative: (mesh: MeshReport) => void, parentSignal: AbortSignal): Promise<ExecutionRecord> {
		const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(timeout)]);
		this.assertSupported(setup);
		const nativeCase = caseDirectory(this.store.projectDir, setup.spec, expected.jobId), caseName = basename(nativeCase);
		const job = this.directory(expected.jobId), approval = join(job, "mesh-approval");
		if (realpathSync(source) !== join(job, "return")) throw new Error("The downloaded mesh is outside its original job directory.");
		const { value: input } = await readMeshManifest<CloudMeshInput>(join(approval, "package"), "input-manifest.json");
		checkInputManifest(input, expected.exportId, setup.fingerprint);
		if (expected.exportId !== expected.jobId || input.inputFingerprint !== expected.inputFingerprint)
			throw new Error("The downloaded mesh belongs to a different approval.");
		const { returned, hash: resultHash } = await checkedMeshReturn(source, input, signal);
		const prior = this.prior(), recipe = join(approval, caseName);
		const receiptFile = ".thermal/cloud-mesh.json";
		if (existsSync(nativeCase)) {
			const previous = readNativeJson(join(nativeCase, receiptFile)).value as MeshReceipt;
			if (previous?.version !== 1 || previous.resultHash !== resultHash || previous.recipeHash !== input.identity.recipeHash ||
				previous.record?.attemptId !== expected.jobId || previous.record.taskId !== this.taskId || previous.record.caseName !== caseName ||
				previous.record.fingerprint !== setup.fingerprint || previous.record.specHash !== jsonHash(setup.spec) || previous.record.stage !== "mesh_ready" ||
				await caseInputsHash(nativeCase, signal) !== previous.record.inputsHash)
				throw new Error("The cloud mesh Case is occupied or its acceptance evidence changed.");
			if (prior?.attemptId === expected.jobId) {
				if (prior.stage !== "mesh_ready" || prior.inputsHash !== previous.record.inputsHash) throw new Error("The cloud mesh Case already entered a later workflow stage.");
				return prior;
			}
			await this.checkSource(await validate(), signal, expected.jobId);
			if (prior) this.store.archive(prior);
			return this.store.write(previous.record);
		}
		const saved = await this.checkRecipe(setup, recipe, recipeBasis(prior), signal);
		if (saved.recipeHash !== input.identity.recipeHash) throw new Error("The original setup or blockMesh recipe changed after approval.");
		projectGeometryDirectory(this.store.projectDir, "cases");
		const stage = await mkdtemp(join(job, "mesh-acceptance-"));
		try {
			for (const path of saved.names) await copyCloudFile(recipe, stage, path);
			for (const file of returned.files) {
				signal.throwIfAborted();
				await copyCloudFile(source, stage, file.path);
				const copied = await cloudDigest(stage, file.path, signal);
				if (copied.size !== file.bytes || copied.sha256 !== file.sha256) throw new Error("A returned mesh file changed during local import.");
				await checkFoamMeshFile(join(stage, file.path), basename(file.path), signal);
			}
			await verifyStructuredMeshGeometry(stage, saved.meta.plan, signal);
			const mesh = await this.engine.mesh(stage, signal, undefined, { strictMesh: true, diagnoseMesh: true, verifyExistingBlockMesh: true });
			checkNative(mesh);
			const expectedRegions = new Map(saved.meta.plan.regions.map(region => [region.name, region.cells]));
			if (mesh.cells !== saved.meta.plan.cells || !mesh.quality || mesh.quality.exitCode !== 0 || mesh.quality.regions.length !== expectedRegions.size ||
				mesh.quality.regions.some(region => region.status !== "passed" || expectedRegions.get(region.name) !== region.cells || !expectedRegions.delete(region.name)))
				throw new Error("The local region checks or actual cell counts differ from the approved recipe.");
			const meshFile = readNativeJson(join(stage, ".thermal/mesh.json"));
			if (jsonHash(meshFile.value) !== jsonHash(mesh) || readNativeJson(join(stage, ".thermal/case.json")).hash !== saved.hash ||
				existsSync(join(stage, ".thermal/run.json"))) throw new Error("The Case changed during native mesh acceptance.");
			const record: ExecutionRecord = { version: 1, taskId: this.taskId, attemptId: expected.jobId, fingerprint: setup.fingerprint, caseName,
				specHash: jsonHash(setup.spec), stage: "mesh_ready", mesh, meshHash: meshFile.hash, caseHash: saved.hash,
				inputsHash: await caseInputsHash(stage, signal), updatedAt: new Date().toISOString(),
				message: "Cloud mesh passed strict local region and boundary checks. Review the Case before separately approving a solver." };
			writeWorkflowRecord(join(stage, receiptFile), { version: 1, resultHash, recipeHash: saved.recipeHash, record } satisfies MeshReceipt);
			await this.checkSource(await validate(), signal, expected.jobId);
			signal.throwIfAborted();
			await rename(stage, nativeCase);
			if (prior) this.store.archive(prior);
			return this.store.write(record);
		} catch (error) {
			if (existsSync(stage)) await rename(stage, join(job, "mesh-rejected-" + randomUUID()));
			throw error;
		}
	}
}
