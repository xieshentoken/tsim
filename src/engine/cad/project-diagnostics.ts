/** Project boundary for CAD evidence and revisions; never changes a simulation spec. */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseGeometryProbe, PROBE_LIMITS, validateProbeJob, type GeometryProbeJob, type GeometryProbeResult } from "./diagnostics.ts";
import { parseGeometrySplit, validateSplitJob, type ApplyGeometrySplit, type GeometrySplitApplied, type GeometrySplitPreview, type SplitGeometryJob } from "./revisions.ts";
import { validateOverlapRepairJob, type AssemblyRepairMapping, type OverlapRepairCandidate, type OverlapRepairJob } from "./overlap-repair.ts";
import { parseCadRepair, validatePcurveRepairJob, type CadRepairResult, type PcurveRepairCandidate, type PcurveRepairJob } from "./pcurve-repair.ts";
import { validateProtectedHealingJob, type ProtectedHealingJob, type ProtectedHealingCandidate } from "./protected-healing.ts";
import { validateStandaloneShellInspectJob, validateStandaloneShellSewJob, type StandaloneShellInspectJob, type StandaloneShellSewJob, type StandaloneShellSewCandidate } from "./standalone-shell-sewing.ts";
import { parseCadValidity, validateCadValidityJob, type CadValidityJob, type CadValidityResult } from "./cad-validity.ts";
import { validateExteriorProtectionJob, type ExteriorProtectionJob } from "./exterior-protection.ts";
import { boundLocalOverlapEvidence, validateLocalOverlapJob, verifyOverlapProtectionEvidence,
	type LocalOverlapEvidence, type LocalOverlapJob } from "./local-overlap.ts";
import { validateLocalBoundaryJob, type LocalBoundaryEvidence, type LocalBoundaryJob } from "./local-boundary.ts";
import { boundReconstructionEvidence, RECONSTRUCTION_FAILURE_BYTES, RECONSTRUCTION_METADATA_BYTES,
	validateReconstructionJob, type ReconstructionCandidate, type ReconstructionJob } from "./reconstruction.ts";
import { inspectedSource, sameInspectedSource, type InspectedSource } from "./inspection-cache.ts";
import type { GeometryWorker, WorkerRunOptions } from "./worker.ts";
import { GeometryWorkerError } from "./worker-process.ts";

export interface ProjectGeometryEvidence extends GeometryProbeResult { evidenceId: string; evidenceFile: string; file: string }
export interface CadValidityEvidence extends CadValidityResult { evidenceId: string; evidenceFile: string; file: string }
export interface ProjectSplitPreview extends GeometrySplitPreview { file: string }
const MAX_STEP_BYTES = 256 * 1024 * 1024;

function relativeName(project: string, value: string): string {
	if (typeof value !== "string" || !value || isAbsolute(value) || value.includes("\0") || value.includes("\\") || value.split("/").some(p => p === "..")) throw new Error("Geometry paths must be relative paths inside the project; traversal is not allowed.");
	const normalized = relative(project, resolve(project, value));
	if (!normalized || normalized === ".." || normalized.startsWith(`..${sep}`) || isAbsolute(normalized)) throw new Error("Geometry path is outside the project.");
	return normalized;
}
function pathStat(path: string) {
	try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function checkPath(project: string, value: string, allowMissing: boolean): string {
	const rel = relativeName(project, value);
	let current = project;
	const parts = rel.split(sep);
	for (let i = 0; i < parts.length; i++) {
		current = join(current, parts[i]);
		const st = pathStat(current);
		if (!st) { if (!allowMissing) throw new Error(`Geometry project file does not exist: ${rel}`); continue; }
		if (st.isSymbolicLink()) throw new Error("Symbolic links are not accepted in geometry source, output or evidence paths.");
		if (i < parts.length - 1 && !st.isDirectory()) throw new Error("A geometry path ancestor is not a directory.");
	}
	return current;
}

/** Shared CAD source boundary for inspection, resource estimates, probes and revisions.
 * A project-root alias is allowed; symlinks below that canonical root are not.
 */
export function projectStepFile(projectDir: string, value: string, maxBytes = MAX_STEP_BYTES): string {
	const project = realpathSync(projectDir);
	if (!lstatSync(project).isDirectory()) throw new Error("Geometry project root must be a directory.");
	if (typeof value !== "string" || !/\.(step|stp)$/i.test(value)) throw new Error("Geometry source must be a project-relative STEP file.");
	const file = checkPath(project, value, false);
	const st = lstatSync(file);
	if (!st.isFile()) throw new Error("Geometry source must be a regular file.");
	if (st.size > maxBytes) {
		const limitMiB = maxBytes / (1024 * 1024);
		throw new Error(`This STEP operation accepts files up to ${limitMiB} MiB.`);
	}
	return file;
}

/** A bounded project file used as evidence, with no linked child paths. */
export function projectEvidenceFile(projectDir: string, value: string, maxBytes: number): string | undefined {
	const project = realpathSync(projectDir);
	if (!lstatSync(project).isDirectory()) throw new Error("Geometry project root must be a directory.");
	const file = checkPath(project, value, true);
	const info = pathStat(file);
	if (!info) return undefined;
	if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes)
		throw new Error("Geometry evidence must be a local regular file within its size limit.");
	return file;
}

/** Same project boundary for all reusable geometry work and model-cache ancestors. */
export function projectGeometryDirectory(projectDir: string, value: string): string {
	const project = realpathSync(projectDir);
	const rel = relativeName(project, value);
	checkPath(project, value, true);
	let current = project;
	for (const part of rel.split(sep)) {
		current = join(current, part);
		try { mkdirSync(current, { mode: 0o700 }); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		const st = lstatSync(current);
		if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Geometry evidence directory must not be a link or non-directory.");
	}
	return current;
}

export class ProjectGeometryDiagnostics {
	private readonly project: string;
	private readonly workRelative: string;
	private readonly worker: GeometryWorker;
	constructor(opts: { projectDir: string; workDir: string; worker: GeometryWorker }) {
		this.project = realpathSync(opts.projectDir);
		if (!lstatSync(this.project).isDirectory()) throw new Error("Geometry project root must be a directory.");
		this.workRelative = relative(resolve(opts.projectDir), resolve(opts.workDir));
		this.relativeName(this.workRelative);
		this.worker = opts.worker;
	}

	async probe(job: GeometryProbeJob, opts: WorkerRunOptions = {}): Promise<ProjectGeometryEvidence> {
		validateProbeJob(job);
		const file = this.source(job.file);
		const workDir = this.directory(this.workRelative);
		const clean: GeometryProbeJob = { file, ...(job.bodyIndices ? { bodyIndices: [...job.bodyIndices] } : {}), ...(job.sections ? { sections: job.sections.map(({ axis, positionMm }) => ({ axis, positionMm })) } : {}) };
		const result = parseGeometryProbe(await this.worker.probe(clean, workDir, opts));
		this.source(job.file);
		const evidenceId = randomUUID();
		const evidenceRelative = join(this.workRelative, "evidence", `${evidenceId}.json`);
		const folder = this.directory(dirname(evidenceRelative));
		const evidence: ProjectGeometryEvidence = { ...result, evidenceId, evidenceFile: this.display(join(this.project, evidenceRelative)), file: this.display(file) };
		const serialized = JSON.stringify(evidence);
		if (Buffer.byteLength(serialized) > PROBE_LIMITS.maxOutputBytes) throw new Error("Persisted geometry evidence exceeds the 2 MiB limit; probe fewer bodies or sections.");
		writeFileSync(join(folder, `${evidenceId}.json`), serialized, { flag: "wx", mode: 0o600 });
		return evidence;
	}

	async previewSplit(job: SplitGeometryJob, opts: WorkerRunOptions = {}): Promise<ProjectSplitPreview> {
		validateSplitJob(job);
		const file = this.source(job.file);
		const workDir = this.directory(this.workRelative);
		this.directory(join(this.workRelative, "geometry-revisions"));
		const clean: SplitGeometryJob = { file, axis: job.axis, positionMm: job.positionMm, ...(job.bodyIndices ? { bodyIndices: [...job.bodyIndices] } : {}) };
		const preview = await this.worker.previewSplit(clean, workDir, opts);
		this.source(job.file);
		return { ...parseGeometrySplit(preview), previewId: preview.previewId, previewedAt: preview.previewedAt, file: this.display(file) };
	}

	async applySplit(input: ApplyGeometrySplit, opts: WorkerRunOptions = {}): Promise<GeometrySplitApplied> {
		if (!input || typeof input.previewId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.previewId) || typeof input.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sourceSha256)) throw new Error("A saved split preview ID and source SHA256 are required.");
		const workDir = this.directory(this.workRelative);
		const previewPath = this.existingFile(join(this.workRelative, "geometry-revisions", `${input.previewId}.json`));
		if (lstatSync(previewPath).size > PROBE_LIMITS.maxOutputBytes) throw new Error("Saved split preview exceeds the evidence size limit.");
		const record = JSON.parse(readFileSync(previewPath, "utf8")) as { job: SplitGeometryJob; preview: GeometrySplitPreview };
		validateSplitJob(record.job);
		parseGeometrySplit(record.preview);
		if (Object.keys(record.job).some(k => !["file", "axis", "positionMm", "bodyIndices"].includes(k))) throw new Error("Saved split preview contains unsupported operation fields.");
		if (!isAbsolute(record.job.file)) throw new Error("Saved split source path is invalid.");
		const sourceRelative = relative(this.project, record.job.file);
		this.source(sourceRelative);
		if (record.preview.previewId !== input.previewId || record.preview.source.sha256 !== input.sourceSha256) throw new Error("Saved split preview identity or source hash does not match.");
		const outputRelative = this.relativeName(input.outputFile);
		if (!/\.(step|stp)$/i.test(outputRelative)) throw new Error("Choose a new project-relative STEP output path.");
		const outputFile = join(this.project, outputRelative);
		// Validate all existing ancestors before creating any directories or calling the worker.
		this.checkPath(outputRelative, true);
		this.checkPath(`${outputRelative}.revision.json`, true);
		if (this.stat(outputFile) || this.stat(`${outputFile}.revision.json`)) throw new Error("Refusing to overwrite an existing STEP or revision metadata file.");
		this.directory(dirname(outputRelative));
		const applied = await this.worker.applySplit({ previewId: input.previewId, sourceSha256: input.sourceSha256, outputFile }, workDir, opts);
		const result = parseGeometrySplit(applied);
		const checkedOutput = this.existingFile(outputRelative);
		const checkedMetadata = this.existingFile(`${outputRelative}.revision.json`);
		if (applied.outputFile !== checkedOutput || applied.metadataFile !== checkedMetadata || !/^[a-f0-9]{64}$/.test(applied.outputSha256)) throw new Error("Geometry revision returned unexpected artifact paths.");
		return { ...result, previewId: applied.previewId, previewedAt: applied.previewedAt, appliedAt: applied.appliedAt, outputSha256: applied.outputSha256, outputFile: this.display(checkedOutput), metadataFile: this.display(checkedMetadata) };
	}

	async diagnoseCadValidity(job: CadValidityJob, opts: WorkerRunOptions = {}): Promise<CadValidityEvidence> {
		validateCadValidityJob(job);
		const initial = await this.boundSource(job, opts);
		const file = this.source(job.file);
		const result = parseCadValidity(await this.worker.diagnoseCadValidity(
			{ file, sourceSha256: initial.sha256, bodyIndices: [...job.bodyIndices],
				...(job.compareDefaultStep && { compareDefaultStep: true }),
				...(job.includeDisplayFaces && { includeDisplayFaces: true }),
				...(job.smallFeatureMm !== undefined && { smallFeatureMm: job.smallFeatureMm }) }, this.directory(this.workRelative), opts,
		));
		if (JSON.stringify(result.bodies.map(body => body.bodyIndex)) !== JSON.stringify(job.bodyIndices)) {
			throw new Error("Native validity evidence returned different source bodies.");
		}
		return this.persistValidity(job.file, initial, result, opts);
	}

	async measureLocalOverlap(job: LocalOverlapJob, opts: WorkerRunOptions = {}): Promise<LocalOverlapEvidence> {
		validateLocalOverlapJob(job);
		const initial = await this.boundSource(job, opts);
		const file = this.source(job.file);
		const result = await this.worker.measureLocalOverlap({ ...job, file }, this.directory(this.workRelative), opts);
		if (!sameInspectedSource(initial, await this.boundSource(job, opts)) || result.source.sizeBytes !== initial.size) {
			throw new Error("The STEP changed during the local overlap measurement.");
		}
		const evidenceId = randomUUID();
		const output = join(this.directory(join(this.workRelative, "evidence")), evidenceId + ".json");
		const evidence = { ...result, evidenceId, evidenceFile: this.display(output), file: this.display(file) };
		const serialized = JSON.stringify(evidence);
		if (Buffer.byteLength(serialized) > PROBE_LIMITS.maxOutputBytes) throw new Error("Local overlap evidence exceeds the size limit.");
		opts.signal?.throwIfAborted();
		writeFileSync(output, serialized, { flag: "wx", mode: 0o600 });
		return evidence;
	}

	async measureLocalBoundary(job: LocalBoundaryJob, opts: WorkerRunOptions = {}): Promise<LocalBoundaryEvidence> {
		validateLocalBoundaryJob(job);
		const initial = await this.boundSource(job, opts);
		const file = this.source(job.file);
		const result = await this.worker.measureLocalBoundary({ ...job, file }, this.directory(this.workRelative), opts);
		if (!sameInspectedSource(initial, await this.boundSource(job, opts)) || result.source.sizeBytes !== initial.size) {
			throw new Error("The STEP changed during the shared-edge measurement.");
		}
		const evidenceId = randomUUID();
		const output = join(this.directory(join(this.workRelative, "evidence")), evidenceId + ".json");
		const evidence = { ...result, evidenceId, evidenceFile: this.display(output), file: this.display(file) };
		const serialized = JSON.stringify(evidence);
		if (Buffer.byteLength(serialized) > PROBE_LIMITS.maxOutputBytes) throw new Error("Shared-edge evidence exceeds the size limit.");
		opts.signal?.throwIfAborted();
		writeFileSync(output, serialized, { flag: "wx", mode: 0o600 });
		return evidence;
	}

	async repairOverlap(job: OverlapRepairJob, opts: WorkerRunOptions = {}): Promise<OverlapRepairCandidate> {
		validateOverlapRepairJob(job);
		const file = this.source(job.file);
		const initial = await this.boundSource(job, opts);
		const measuredOverlap = job.measuredOverlap && structuredClone(job.measuredOverlap);
		const clean: OverlapRepairJob = {
			file, sourceSha256: job.sourceSha256, ...(job.backend && { backend: job.backend }),
			retainBodyIndex: job.retainBodyIndex, trimBodyIndex: job.trimBodyIndex,
			boundsMm: { min: [...job.boundsMm.min], max: [...job.boundsMm.max] },
			...(measuredOverlap && { measuredOverlap }),
		};
		const checkMeasurement = () => {
			if (!measuredOverlap) return;
			const { manifest } = measuredOverlap;
			const id = manifest.overlapEvidenceId;
			const saved = this.existingFile(join(this.workRelative, "evidence", id + ".json"));
			const stat = lstatSync(saved);
			if (stat.size > PROBE_LIMITS.maxOutputBytes || stat.nlink !== 1) throw new Error("Saved overlap evidence is linked or oversized.");
			const bytes = readFileSync(saved);
			const evidence = boundLocalOverlapEvidence(JSON.parse(bytes.toString("utf8")), { ...clean, file: this.display(file) }, id, this.display(saved));
			if (evidence.source.sizeBytes !== initial.size) throw new Error("The measured overlap source size changed.");
			verifyOverlapProtectionEvidence(manifest, evidence, createHash("sha256").update(bytes).digest("hex"));
		};
		checkMeasurement();
		const workDir = this.directory(this.workRelative);
		return this.publishRepair(job.file, initial, opts, async (candidateStep, sourceLineage) => {
			const result = await this.worker.repairOverlap({ ...clean, candidateStep, ...(sourceLineage && { sourceLineage }) }, workDir, opts);
			if (result.operation.retainBodyIndex !== clean.retainBodyIndex || result.operation.trimBodyIndex !== clean.trimBodyIndex ||
				JSON.stringify(result.operation.boundsMm) !== JSON.stringify(clean.boundsMm)) {
				throw new Error("Overlap repair returned a different operation; no candidate was accepted.");
			}
			if (measuredOverlap && (result.schemaVersion !== 2 || result.verification.measuredProtectionSha256 !== measuredOverlap.sha256)) {
				throw new Error("The native overlap repair did not verify the reviewed protection JSON.");
			}
			checkMeasurement();
			return result;
		});
	}

	async repairPcurves(job: PcurveRepairJob, opts: WorkerRunOptions = {}): Promise<PcurveRepairCandidate> {
		validatePcurveRepairJob(job);
		const initial = await this.boundSource(job, opts);
		const file = this.source(job.file);
		const evidenceRelative = join(this.workRelative, "evidence", `${job.cadValidityEvidenceId}.json`);
		const saved = this.existingFile(evidenceRelative);
		if (lstatSync(saved).size > PROBE_LIMITS.maxOutputBytes) throw new Error("Saved native validity evidence exceeds the size limit.");
		const evidence = JSON.parse(readFileSync(saved, "utf8")) as CadValidityEvidence;
		const validated = parseCadValidity(evidence);
		const body = validated.bodies.find(row => row.bodyIndex === job.bodyIndex);
		if (evidence.evidenceId !== job.cadValidityEvidenceId || evidence.file !== this.display(file) ||
			evidence.evidenceFile !== this.display(saved) || validated.source.sha256 !== initial.sha256 ||
			validated.source.sizeBytes !== initial.size || !body || body.policy.status !== "pcurve_reprojection_possible") {
			throw new Error("Saved native validity evidence does not qualify this STEP body for pcurve repair.");
		}
		const workDir = this.directory(this.workRelative);
		const clean: PcurveRepairJob = {
			file, sourceSha256: initial.sha256, bodyIndex: job.bodyIndex, cadValidityEvidenceId: job.cadValidityEvidenceId,
			boundsMm: { min: [...job.boundsMm.min], max: [...job.boundsMm.max] },
		};
		return this.publishRepair(job.file, initial, opts, async (candidateStep, sourceLineage) => {
			const result = await this.worker.repairPcurves({ ...clean, candidateStep, ...(sourceLineage && { sourceLineage }) }, workDir, opts);
			if (result.operation.bodyIndex !== clean.bodyIndex || result.operation.cadValidityEvidenceId !== clean.cadValidityEvidenceId ||
				JSON.stringify(result.operation.boundsMm) !== JSON.stringify(clean.boundsMm)) {
				throw new Error("Pcurve repair returned a different operation; no candidate was accepted.");
			}
			const edited = result.bodyMapping.find(row => row.sourceIndex === body.bodyIndex);
			if (!edited || JSON.stringify(edited.sourcePath) !== JSON.stringify(body.instancePath) || edited.sourceName !== body.name) {
				throw new Error("Pcurve repair selected a different source occurrence; no candidate was accepted.");
			}
			const approved = new Map(body.faces.flatMap(face => face.edges.map(edge =>
				[`${face.faceIndex}:${edge.edgeIndex}`, edge] as const)));
			if (result.verification.reprojected.length !== approved.size || result.verification.reprojected.some(row => {
				const edge = approved.get(`${row.faceIndex}:${row.edgeIndex}`);
				return !edge || edge.toleranceMm !== row.toleranceMm ||
					Math.abs((edge.deviation?.maxDeviationMm ?? Infinity) - row.deviationBeforeMm) > 1e-12;
			})) throw new Error("Pcurve repair revised different edge-face relationships than the saved validity evidence.");
			return result;
		});
	}

	async healProtected(job: ProtectedHealingJob, opts: WorkerRunOptions = {}): Promise<ProtectedHealingCandidate> {
		validateProtectedHealingJob(job);
		const initial = await this.boundSource(job, opts);
		const file = this.source(job.file);
		const clean = structuredClone({ ...job, file, sourceSha256: initial.sha256 });
		const { file: _file, sourceSha256: _sha, ...operation } = clean;
		return this.publishRepair(job.file, initial, opts, async (candidateStep, sourceLineage) => {
			const result = await this.worker.healProtected({ ...clean, candidateStep, ...(sourceLineage && { sourceLineage }) }, this.directory(this.workRelative), opts);
			if (!isDeepStrictEqual(result.operation, operation)) throw new Error("Protected healing returned a different operation; no candidate was accepted.");
			return result;
		});
	}

	async inspectStandaloneShell(job: StandaloneShellInspectJob, opts: WorkerRunOptions = {}) {
		validateStandaloneShellInspectJob(job);
		const initial = await this.boundSource(job,opts);
		const result = await this.worker.inspectStandaloneShell({ file:this.source(job.file),sourceSha256:initial.sha256 },this.directory(this.workRelative),opts);
		if (!sameInspectedSource(initial,await this.boundSource(job,opts)) || result.source.sha256!==initial.sha256 || result.source.sizeBytes!==initial.size) throw new Error("Standalone shell source changed during inspection.");
		return result;
	}

	async sewStandaloneShell(job: StandaloneShellSewJob, opts: WorkerRunOptions = {}): Promise<StandaloneShellSewCandidate> {
		validateStandaloneShellSewJob(job);
		const initial = await this.boundSource(job,opts);
		const clean = structuredClone({...job,file:this.source(job.file),sourceSha256:initial.sha256});
		const {file:_file,sourceSha256:_sha,carrierId,...operation} = clean;
		const outputs = this.directory(join(this.workRelative,"sewn-shells"));
		const staging = mkdtempSync(join(outputs,".pending-"));
		const revision = join(outputs,randomUUID());
		const candidateStep = join(staging,"revision.step");
		try {
			const result = await this.worker.sewStandaloneShell({...clean,candidateStep},this.directory(this.workRelative),opts);
			const candidate = await inspectedSource(projectStepFile(this.project,this.display(candidateStep)),opts.signal);
			if (!sameInspectedSource(initial,await this.boundSource(job,opts)) || result.source.sha256!==initial.sha256 || result.source.sizeBytes!==initial.size ||
				result.outputSha256!==candidate.sha256 || result.sourceProduct.carrierId!==carrierId || !isDeepStrictEqual(result.operation,operation)) throw new Error("Standalone sewing identity or operation changed; no candidate was accepted.");
			const outputFile = this.display(join(revision,"revision.step"));
			const metadataFile = this.display(join(revision,"revision.json"));
			const serialized = JSON.stringify({...result,sourceFile:this.display(this.source(job.file)),outputFile,metadataFile,pathBase:"project"});
			if (Buffer.byteLength(serialized)>PROBE_LIMITS.maxOutputBytes) throw new Error("Standalone sewing metadata exceeds the evidence limit.");
			writeFileSync(join(staging,"revision.json"),serialized,{flag:"wx",mode:0o600});
			opts.signal?.throwIfAborted();
			if (this.stat(revision)) throw new Error("Standalone sewing output already exists.");
			renameSync(staging,revision);
			return {...result,outputFile,metadataFile};
		} finally { rmSync(staging,{recursive:true,force:true}); }
	}

	private readReconstructionEvidence(job: ReconstructionJob, initial: InspectedSource) {
		const read = (id: string) => {
			const saved = this.existingFile(join(this.workRelative, "evidence", `${id}.json`));
			const st = lstatSync(saved);
			if (st.size > PROBE_LIMITS.maxOutputBytes || st.nlink !== 1) throw new Error("Saved reconstruction evidence is oversized or linked.");
			const bytes = readFileSync(saved);
			if (bytes.length > PROBE_LIMITS.maxOutputBytes) throw new Error("Saved reconstruction evidence exceeds the size limit.");
			return { value: JSON.parse(bytes.toString("utf8")) as unknown, hash: createHash("sha256").update(bytes).digest("hex") };
		};
		const bound = boundReconstructionEvidence({ ...job, file: this.display(this.source(job.file)) },
			read(job.geometryProbeEvidenceId), read(job.cadValidityEvidenceId));
		if (!isDeepStrictEqual(bound.evidenceHashes, job.evidenceHashes) || bound.probe.source.sizeBytes !== initial.size) {
			throw new Error("The reconstruction evidence changed after review.");
		}
		return bound;
	}

	async measureExteriorProtection(job: ExteriorProtectionJob, opts: WorkerRunOptions = {}) {
		validateExteriorProtectionJob(job);
		const file = this.source(job.file);
		const initial = await this.boundSource(job, opts);
		const { probe, diagnosis } = this.readReconstructionEvidence(job, initial);
		const result = await this.worker.measureExteriorProtection({
			...job, file, cadValidityEvidence: { ...diagnosis, evidenceId: job.cadValidityEvidenceId },
			geometryProbeEvidence: { ...probe, evidenceId: job.geometryProbeEvidenceId },
		}, this.directory(this.workRelative), opts);
		if (!sameInspectedSource(initial, await this.boundSource(job, opts))) {
			throw new Error("The STEP changed while measuring repair protection.");
		}
		this.readReconstructionEvidence(job, initial);
		opts.signal?.throwIfAborted();
		return result;
	}

	async repairReconstruction(job: ReconstructionJob, opts: WorkerRunOptions = {}): Promise<ReconstructionCandidate> {
		validateReconstructionJob(job);
		const file = this.source(job.file);
		const initial = await this.boundSource(job, opts);
		const readEvidence = () => this.readReconstructionEvidence(job, initial);
		const { probe, diagnosis } = readEvidence();
		const operation = {
			bodyIndices: [...job.bodyIndices], cadValidityEvidenceId: job.cadValidityEvidenceId,
			geometryProbeEvidenceId: job.geometryProbeEvidenceId, ...(job.protection && { protection: structuredClone(job.protection) }),
			...(job.pcurveException && { pcurveException: structuredClone(job.pcurveException) }),
			...(job.pcurveFit && { pcurveFit: structuredClone(job.pcurveFit) }),
		};
		const workDir = this.directory(this.workRelative);
		try {
			return await this.publishRepair(job.file, initial, opts, async (candidateStep, sourceLineage) => {
				const result = await this.worker.repairReconstruction({
					...operation, file, sourceSha256: initial.sha256, evidenceHashes: job.evidenceHashes,
					candidateStep, cadValidityEvidence: { ...diagnosis, evidenceId: operation.cadValidityEvidenceId },
					geometryProbeEvidence: { ...probe, evidenceId: operation.geometryProbeEvidenceId }, ...(sourceLineage && { sourceLineage }),
				}, workDir, opts);
				readEvidence();
				if (!isDeepStrictEqual(result.operation, operation) || result.bodyMapping.length !== diagnosis.assemblyBodyCount ||
					operation.bodyIndices.some(index => {
						const mapping = result.bodyMapping.find(row => row.sourceIndex === index);
						const measured = probe.bodies.find(row => row.index === index);
						return mapping?.sourceName !== measured?.cadName;
					})) {
					throw new Error("Native reconstruction returned a different operation or inventory. No candidate was accepted.");
				}
				return { ...result, evidenceHashes: { ...job.evidenceHashes } };
			});
		} catch (error) {
			if (error instanceof GeometryWorkerError && !opts.signal?.aborted) {
				const current = await inspectedSource(this.source(job.file), opts.signal);
				readEvidence();
				if (sameInspectedSource(initial, current)) this.persistReconstructionFailure(job, error);
			}
			throw error;
		}
	}

	private persistReconstructionFailure(job: ReconstructionJob, error: GeometryWorkerError): void {
		const id = randomUUID();
		const evidenceFile = join(this.workRelative, "evidence", `${id}.json`);
		const serialized = JSON.stringify({
			schemaVersion: 1, strategy: "edge-surface-reconstruction", status: "blocked",
			file: job.file, sourceSha256: job.sourceSha256, operation: {
				bodyIndices: job.bodyIndices, cadValidityEvidenceId: job.cadValidityEvidenceId,
				geometryProbeEvidenceId: job.geometryProbeEvidenceId, protection: job.protection, evidenceHashes: job.evidenceHashes,
				...(job.pcurveFit && { pcurveFit: job.pcurveFit }),
			},
			phase: error.phase, message: error.message, details: {
				reconstruction: error.details.reconstruction, cadReconstruction: error.details.cadReconstruction,
			},
		});
		if (Buffer.byteLength(serialized) > RECONSTRUCTION_FAILURE_BYTES) {
			error.details.reconstructionEvidenceNote = "The local reconstruction report exceeded its storage limit. The original worker files are in the geometry job directory.";
			return;
		}
		const folder = this.directory(dirname(evidenceFile));
		writeFileSync(join(folder, `${id}.json`), serialized, { flag: "wx", mode: 0o600 });
		error.details.reconstructionEvidenceId = id;
		error.details.reconstructionEvidenceSha256 = createHash("sha256").update(serialized).digest("hex");
		error.details.reconstructionEvidenceFile = this.display(join(this.project, evidenceFile));
	}

	private async boundSource(job: { file: string; sourceSha256: string }, opts: WorkerRunOptions): Promise<InspectedSource> {
		opts.signal?.throwIfAborted();
		const source = await inspectedSource(this.source(job.file), opts.signal);
		if (source.sha256 !== job.sourceSha256) throw new Error("The STEP changed since the diagnostic measurement. Inspect it again.");
		return source;
	}

	private async persistValidity(file: string, initial: InspectedSource, result: CadValidityResult, opts: WorkerRunOptions): Promise<CadValidityEvidence> {
		const current = await inspectedSource(this.source(file), opts.signal);
		if (!sameInspectedSource(initial, current) || result.source.sha256 !== current.sha256 || result.source.sizeBytes !== current.size) {
			throw new Error("The STEP changed during native validity analysis; no evidence was accepted.");
		}
		const evidenceId = randomUUID();
		const folder = this.directory(join(this.workRelative, "evidence"));
		const output = join(folder, `${evidenceId}.json`);
		const evidence = { ...result, evidenceId, evidenceFile: this.display(output), file: this.display(this.source(file)) };
		const serialized = JSON.stringify(evidence);
		if (Buffer.byteLength(serialized) > PROBE_LIMITS.maxOutputBytes) throw new Error("Native validity evidence exceeds the size limit. Check fewer bodies.");
		opts.signal?.throwIfAborted();
		writeFileSync(output, serialized, { flag: "wx", mode: 0o600 });
		return evidence;
	}

	private async publishRepair<R extends CadRepairResult>(file: string, initial: InspectedSource, opts: WorkerRunOptions,
		run: (candidateStep: string, sourceLineage?: AssemblyRepairMapping[]) => Promise<R>,
	): Promise<R & { outputFile: string; metadataFile: string }> {
		const repairs = this.directory(join(this.workRelative, "geometry-repairs"));
		const parentRevision = dirname(this.source(file));
		let sourceLineage: AssemblyRepairMapping[] | undefined;
		if (dirname(parentRevision) === repairs && this.source(file) === join(parentRevision, "revision.step")) {
			const previousPath = this.existingFile(this.display(join(parentRevision, "revision.json")));
			const previousBytes = lstatSync(previousPath).size;
			if (previousBytes > RECONSTRUCTION_METADATA_BYTES) throw new Error("Saved assembly revision exceeds the evidence size limit.");
			const previous = parseCadRepair(JSON.parse(readFileSync(previousPath, "utf8")));
			if (previous.schemaVersion !== 4 && previousBytes > PROBE_LIMITS.maxOutputBytes) throw new Error("Saved assembly revision exceeds the evidence size limit.");
			if (previous.outputSha256 !== initial.sha256) throw new Error("Saved revision lineage refers to a different STEP.");
			if (previous.schemaVersion !== 1) sourceLineage = [...previous.bodyMapping].sort((a, b) => a.candidateIndex - b.candidateIndex);
		}
		const staging = mkdtempSync(join(repairs, ".pending-"));
		const candidateStep = join(staging, "revision.step");
		const revision = join(repairs, randomUUID());
		try {
			const result = await run(candidateStep, sourceLineage);
			const candidate = await inspectedSource(projectStepFile(this.project, this.display(candidateStep)), opts.signal);
			const current = await inspectedSource(this.source(file), opts.signal);
			if (!sameInspectedSource(initial, current) || result.source.sha256 !== current.sha256 ||
				result.source.sizeBytes !== current.size || result.outputSha256 !== candidate.sha256) {
				throw new Error("Repair identity changed during verification; no candidate was accepted.");
			}
			const outputFile = this.display(join(revision, "revision.step"));
			const metadataFile = this.display(join(revision, "revision.json"));
			const serialized = JSON.stringify({
				...result, sourceFile: this.display(this.source(file)), outputFile, pathBase: "project", specApplied: false,
			});
			const metadataLimit = result.schemaVersion === 4 ? RECONSTRUCTION_METADATA_BYTES : PROBE_LIMITS.maxOutputBytes;
			if (Buffer.byteLength(serialized) > metadataLimit) throw new Error("CAD revision metadata exceeds the evidence size limit.");
			writeFileSync(join(staging, "revision.json"), serialized, { flag: "wx", mode: 0o600 });
			opts.signal?.throwIfAborted();
			if (this.stat(revision)) throw new Error("Generated CAD candidate path already exists.");
			renameSync(staging, revision);
			return { ...result, outputFile, metadataFile };
		} catch (error) {
			if (error instanceof GeometryWorkerError && error.details.cadValidity) {
				const evidence = await this.persistValidity(file, initial, parseCadValidity(error.details.cadValidity), opts);
				error.details.cadValidity = parseCadValidity(evidence);
				error.details.cadValidityEvidenceId = evidence.evidenceId;
				error.details.cadValidityEvidenceFile = evidence.evidenceFile;
			}
			throw error;
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	}

	private display(path: string): string { return relative(this.project, path).split(sep).join("/"); }
	private relativeName(value: string): string { return relativeName(this.project, value); }
	private stat(path: string) { return pathStat(path); }
	private checkPath(value: string, allowMissing: boolean): string { return checkPath(this.project, value, allowMissing); }
	private directory(value: string): string {
		return value === "." ? this.project : projectGeometryDirectory(this.project, value);
	}
	private existingFile(value: string): string {
		const path = this.checkPath(value, false);
		if (!lstatSync(path).isFile()) throw new Error("Geometry evidence must be a regular file.");
		return path;
	}
	private source(value: string): string {
		return projectStepFile(this.project, value);
	}
}
