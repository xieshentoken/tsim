import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import { geometryEvidenceIdPattern, sha256Pattern, type SurfacePatchTarget } from "../../spec/cad-patch.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { featureEnvelopeInput, parseFeatureEnvelope, parseSurfacePatch,
	surfacePatchInput, type FeatureEnvelopeEvidence, type FeatureEnvelopeJob, type SurfacePatchEvidence,
	type SurfaceMeshPatch, type SurfacePatchJob, type SurfacePatchRecord } from "./feature-envelope.ts";
import type { CadBody } from "./plan.ts";
import { inspectedSource, sameInspectedSource, type InspectedSource } from "./inspection-cache.ts";
import { projectGeometryDirectory, projectStepFile } from "./project-diagnostics.ts";
import type { GeometryWorker, WorkerRunOptions } from "./worker.ts";

const maxEvidenceBytes = 256 * 1024;
const evidenceId = new RegExp(geometryEvidenceIdPattern);
const sourceHash = new RegExp(sha256Pattern);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export class ProjectFeatureEvidence {
	private readonly project: string;
	private readonly workRelative: string;
	private readonly worker: GeometryWorker;
	constructor(project: string, workRelative: string, worker: GeometryWorker) {
		this.project = realpathSync(project);
		this.workRelative = workRelative;
		this.worker = worker;
	}

	async measure(job: FeatureEnvelopeJob, opts: WorkerRunOptions): Promise<FeatureEnvelopeEvidence> {
		if (!Value.Check(featureEnvelopeInput, job) || !Number.isFinite(job.marginMm)) throw new Error("A project STEP and finite marginMm are required.");
		const file = this.file(job.file);
		const source = await inspectedSource(file, opts.signal);
		const result = await this.worker.measureFeatureEnvelope({ file, marginMm: job.marginMm, sourceSha256: source.sha256 }, this.workDir(), opts);
		await this.verifySource(job.file, source, result.source, opts);
		if (result.marginMm !== job.marginMm) throw new Error("The measured envelope does not match the requested margin.");
		const record = { ...result, ...this.identity(job.file, randomUUID()) };
		this.save(record, opts);
		return record;
	}

	async preview(job: SurfacePatchJob, opts: WorkerRunOptions): Promise<SurfacePatchEvidence> {
		if (!Value.Check(surfacePatchInput, job)) throw new Error("A saved envelope evidence ID is required.");
		const saved = this.read(job.envelopeEvidenceId);
		const { file: relativeFile, evidenceId: id, evidenceFile, envelopeEvidenceId, ...raw } = saved.record;
		const envelope = parseFeatureEnvelope(raw);
		if (envelopeEvidenceId !== undefined || id !== job.envelopeEvidenceId || evidenceFile !== this.identity(relativeFile, id).evidenceFile) throw new Error("Envelope receipt identity does not match.");
		const file = this.file(relativeFile);
		const source = await inspectedSource(file, opts.signal);
		if (source.sha256 !== envelope.source.sha256 || source.size !== envelope.source.sizeBytes) throw new Error("The STEP changed after the envelope was measured. Measure it again.");
		const result = await this.worker.previewSurfacePatch({ file, sourceSha256: source.sha256, plate: envelope.plate,
			boundsMm: envelope.expandedBoundsMm }, this.workDir(), opts);
		await this.verifySource(relativeFile, source, result.source, opts);
		if (!isDeepStrictEqual(result.plate, envelope.plate) || !isDeepStrictEqual(result.boundsMm, envelope.expandedBoundsMm)) throw new Error("The surface preview does not match the saved envelope.");
		const record: SurfacePatchRecord = { ...result, ...this.identity(relativeFile, randomUUID()), envelopeEvidenceId: id };
		const hash = this.save(record, opts);
		return { ...record, ...(result.eligible && { where: { kind: "cadPatch", evidenceId: record.evidenceId, evidenceSha256: hash } }) };
	}

	resolvePatch(target: SurfacePatchTarget, source: InspectedSource): SurfacePatchRecord {
		const saved = this.read(target.evidenceId);
		if (!sourceHash.test(target.evidenceSha256) || digest(saved.text) !== target.evidenceSha256) throw new Error("The CAD surface preview digest does not match. Preview the patch again.");
		const { file, evidenceId: id, evidenceFile, envelopeEvidenceId, ...raw } = saved.record;
		const patch = parseSurfacePatch(raw);
		if (id !== target.evidenceId || evidenceFile !== this.identity(file, id).evidenceFile || typeof envelopeEvidenceId !== "string" || !evidenceId.test(envelopeEvidenceId) ||
			patch.source.sha256 !== source.sha256 || patch.source.sizeBytes !== source.size || this.file(file) !== source.path || !patch.eligible) {
			throw new Error("The CAD surface preview must fully cover the same frozen STEP and project path. Preview the patch again.");
		}
		return { ...patch, file, evidenceId: id, evidenceFile, envelopeEvidenceId };
	}

	meshBindings(boundaries: SimulationSpec["boundaries"], bodies: CadBody[], source: InspectedSource): SurfaceMeshPatch[] {
		return boundaries.flatMap(boundary => {
			if (boundary.where.kind !== "cadPatch") return [];
			const patch = this.resolvePatch(boundary.where, source);
			const owner = bodies.find(body => body.indices.includes(patch.plate.bodyIndex));
			if (boundary.condition.kind !== "surfacePower" || owner?.role !== "solid") throw new Error(`CAD patch '${boundary.id}' must heat its original solid plate.${owner ? ` The mapped region is '${owner.id}'.` : " The plate is missing from the body assignments."}`);
			const metres = ([x, y]: [number, number]): [number, number] => [x / 1000, y / 1000];
			return [{ name: boundary.id, bodyIndex: patch.plate.bodyIndex, region: owner.id, sourceSha256: source.sha256,
				min: metres(patch.boundsMm.min), max: metres(patch.boundsMm.max), z: patch.plate.bottomZMm / 1000, area: patch.areaMm2 * 1e-6 }];
		});
	}

	private file(value: string) { return projectStepFile(this.project, value); }
	private workDir() { return projectGeometryDirectory(this.project, this.workRelative); }
	private folder() { return projectGeometryDirectory(this.project, join(this.workRelative, "feature-evidence")); }

	private identity(file: string, id: string) {
		return { file: relative(this.project, this.file(file)).split(sep).join("/"),
			evidenceId: id, evidenceFile: join(this.workRelative, "feature-evidence", `${id}.json`).split(sep).join("/") };
	}

	private read(id: string) {
		if (typeof id !== "string" || !evidenceId.test(id)) throw new Error("Invalid CAD feature evidence ID.");
		const path = join(this.folder(), `${id}.json`);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info?.isFile() || info.size > maxEvidenceBytes) throw new Error(`CAD feature evidence ${id} is missing or invalid.`);
		const text = readFileSync(path, "utf8");
		const record: Record<string, unknown> = JSON.parse(text);
		if (!record || typeof record.file !== "string" || typeof record.evidenceId !== "string" || typeof record.evidenceFile !== "string") throw new Error("Malformed CAD receipt identity.");
		return { text, record: { ...record, file: record.file, evidenceId: record.evidenceId, evidenceFile: record.evidenceFile, envelopeEvidenceId: record.envelopeEvidenceId } };
	}

	private save(record: FeatureEnvelopeEvidence | SurfacePatchRecord, opts: WorkerRunOptions): string {
		const text = JSON.stringify(record);
		if (Buffer.byteLength(text) > maxEvidenceBytes) throw new Error("CAD feature evidence exceeds its storage limit.");
		opts.signal?.throwIfAborted();
		writeFileSync(join(this.folder(), `${record.evidenceId}.json`), text, { mode: 0o600, flag: "wx" });
		return digest(text);
	}

	private async verifySource(file: string, before: InspectedSource, measured: { sha256: string; sizeBytes: number }, opts: WorkerRunOptions) {
		const after = await inspectedSource(this.file(file), opts.signal);
		if (!sameInspectedSource(before, after) || after.sha256 !== measured.sha256 || after.size !== measured.sizeBytes) throw new Error("The STEP changed during measurement.");
	}
}
