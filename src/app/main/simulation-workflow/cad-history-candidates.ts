import { basename, dirname, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseGeometrySplit } from "../../../engine/cad/revisions.ts";
import { STL_UNITS, lineageFileOf, type LineageKind } from "../../../engine/cad/simplify.ts";
import { geometryEvidenceIdPattern, sha256Pattern } from "../../../spec/cad-patch.ts";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";

const uuid = new RegExp(geometryEvidenceIdPattern);
const sha256 = new RegExp(sha256Pattern);
const simplePaths = /^cad\/simplified\/[A-Za-z0-9_-]+\.step$/;
const kinds = new Map<string, LineageKind>([["simplify_geometry", "defeature"], ["close_gaps", "closeGaps"], ["import_stl", "stlImport"]]);
const titles = { defeature: "Simplified STEP candidate", closeGaps: "Gap-closure STEP candidate", stlImport: "STL converted to STEP", topology: "Topology-optimised STEP candidate" };
type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);

export function taskModelFile(file: unknown, taskId: string, stl = false): file is string {
	return typeof file === "string" && (stl ? /\.stl$/i : /\.(step|stp)$/i).test(file) && !file.startsWith("/") &&
		!file.includes("\\") && !file.includes("\0") && !file.split("/").includes("..") && posix.normalize(file) === file &&
		(!file.startsWith(".thermal/attachments/") || file.startsWith(`.thermal/attachments/${taskId}/`));
}

/** Only native tools that actually wrote new STEP bytes issue these receipts. */
export function candidateSidecar(tool: string, details: RecordValue, taskId: string): string | undefined {
	if (tool === "create_geometry_revision") {
		const { outputFile, metadataFile, outputSha256, previewId } = details;
		if (taskModelFile(outputFile, taskId) && metadataFile === outputFile + ".revision.json" &&
			typeof outputSha256 === "string" && sha256.test(outputSha256) && typeof previewId === "string" && uuid.test(previewId)) return metadataFile;
	} else if (kinds.has(tool) && typeof details.candidate === "string" && simplePaths.test(details.candidate)) {
		return lineageFileOf(details.candidate);
	}
}

export function candidateHistoryRow(tool: string, details: RecordValue, native: RecordValue, taskId: string, file: string,
	hash: string, at: string): CadProcessingEntry | undefined {
	function candidate(title: string, detail: string, modelFile: string, modelSha256: string, sourceFile: string, sourceSha256: string): CadProcessingEntry {
		return { id: `candidate:${modelFile}:${modelSha256}`, kind: "revision", title, detail, at, stepEffect: "candidate", modelFile, modelSha256, sourceFile, sourceSha256,
			evidence: { file, sha256: hash, facts: [
				{ label: "Source file", value: sourceFile }, { label: "Source SHA-256", value: sourceSha256 },
				{ label: "Candidate SHA-256 at creation", value: modelSha256 },
			] } };
	}
	if (tool === "create_geometry_revision") {
		const { sourceFile, outputFile, metadataFile, pathBase, specApplied, outputUnits, ...report } = native;
		const path = details.outputFile;
		if (typeof path !== "string" || typeof details.outputSha256 !== "string" || typeof sourceFile !== "string" ||
			posix.isAbsolute(sourceFile) || sourceFile.includes("\\") || pathBase !== "revision metadata directory" || outputUnits !== "mm" ||
			specApplied !== false || outputFile !== basename(path) || metadataFile !== basename(file) ||
			!isDeepStrictEqual({ ...report, outputFile: path, metadataFile: file }, details)) return;
		const original = posix.join(dirname(file), sourceFile);
		if (!taskModelFile(original, taskId)) return;
		const revision = parseGeometrySplit(report);
		return candidate("Partitioned STEP candidate", `${outputFile} · ${revision.before.bodies} → ${revision.after.bodies} bodies · STEP re-import verified at creation`,
			path, details.outputSha256, original, revision.source.sha256);
	}
	const kind = kinds.get(tool);
	const { source, output, result } = native;
	if (!kind || !isDeepStrictEqual(native, details.lineage) || native.schemaVersion !== 1 || native.kind !== kind ||
		!object(source) || !object(output) || !object(result) || typeof details.candidate !== "string" ||
		output.file !== details.candidate || !taskModelFile(source.file, taskId, kind === "stlImport") ||
		typeof source.sha256 !== "string" || !sha256.test(source.sha256) || typeof output.sha256 !== "string" ||
		!sha256.test(output.sha256) || result.outputSha256 !== output.sha256 || typeof native.summary !== "string" ||
		!Number.isFinite(Date.parse(String(native.createdAt))) || !object(native.operation)) return;
	if ((kind === "stlImport" && (typeof result.units !== "string" || !STL_UNITS.some(unit => unit === result.units) || source.units !== result.units)) ||
		(kind === "defeature" && !Array.isArray(result.removed)) || (kind === "closeGaps" && !Array.isArray(result.closed))) return;
	return candidate(titles[kind], native.summary.slice(0, 640), details.candidate, output.sha256, source.file, source.sha256);
}
