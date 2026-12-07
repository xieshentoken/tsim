import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { parseGeometryProbe, PROBE_LIMITS, validSource } from "../../../engine/cad/diagnostics.ts";
import { parseFeatureEnvelope, parseSurfacePatch } from "../../../engine/cad/feature-envelope.ts";
import { CAD_EVIDENCE_AREA } from "../../../engine/cad/repair-path.ts";
import { geometryEvidenceIdPattern } from "../../../spec/cad-patch.ts";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";
import { candidateHistoryRow, candidateSidecar, taskModelFile } from "./cad-history-candidates.ts";
import { diagnosticHistoryRow, diagnosticRequest, type DiagnosticRequest } from "./cad-history-diagnostics.ts";
import { readCadEvidence } from "./cad-repair-lineage.ts";

type HistorySession = Pick<SessionManager, "getSessionId" | "getEntries" | "getEntryCount">;
type RecordValue = Record<string, unknown>;
type Reference = { tool: string; details: RecordValue; file: string; at: string; diagnostic?: DiagnosticRequest; stamp?: string; row?: CadProcessingEntry };
const receipts = new WeakMap<HistorySession, { count: number; refs: Map<string, Reference>; pending: Map<string, DiagnosticRequest> }>();
const uuid = new RegExp(geometryEvidenceIdPattern);
const number = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 12 });
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);

function reference(tool: string, result: unknown, at: string, taskId: string, diagnostic?: DiagnosticRequest): Reference | undefined {
	if (!object(result)) return;
	const details = tool === "preflight_model" ? result.geometry : result;
	if (!object(details)) return;
	const output = candidateSidecar(tool, details, taskId);
	if (output) return { tool, details, file: output, at };
	if (!validSource(details.source)) return;
	const { evidenceId, evidenceFile } = details;
	const directory = diagnostic || tool === "preflight_model" || tool === "probe_geometry" ? "evidence"
		: tool === "measure_feature_envelope" || tool === "preview_surface_patch" ? "feature-evidence" : undefined;
	if (directory && typeof evidenceId === "string" && uuid.test(evidenceId) && taskModelFile(details.file, taskId) &&
		evidenceFile === `${CAD_EVIDENCE_AREA}/${directory}/${evidenceId}.json`) return { tool, details, file: evidenceFile, at, diagnostic };
}

function readResult(ref: Reference, project: string, taskId: string): CadProcessingEntry | undefined {
	const { details, file: evidenceFile, tool, at } = ref;
	const limit = evidenceFile.endsWith(".lineage.json") ? 4 * 1024 * 1024 : PROBE_LIMITS.maxOutputBytes;
	const { value, hash } = readCadEvidence(project, evidenceFile, limit);
	if (!object(value)) return;
	if (ref.diagnostic) return diagnosticHistoryRow(ref.diagnostic, details, value, hash, at);
	const evidence = { file: evidenceFile, sha256: hash };
	if (candidateSidecar(tool, details, taskId)) return candidateHistoryRow(tool, details, value, taskId, evidenceFile, hash, at);
	const { where, ...receipt } = details;
	if (!isDeepStrictEqual(value, receipt)) return;
	const { file, evidenceId, evidenceFile: _path, envelopeEvidenceId, ...native } = value;
	if (!validSource(native.source) || typeof file !== "string") return;
	const base = { id: evidenceId as string, at, stepEffect: "unchanged" as const, sourceFile: file, sourceSha256: native.source.sha256,
		evidence: { ...evidence, facts: [{ label: "Source STEP", value: file }] } };
	if (tool === "measure_feature_envelope") {
		const envelope = parseFeatureEnvelope(native);
		return { ...base, kind: "measurement", title: "Pin-array envelope measured",
			detail: `${number.format(envelope.pinCount)} pins · ${number.format(envelope.widthMm)} × ${number.format(envelope.depthMm)} mm · ${number.format(envelope.marginMm)} mm margin` };
	}
	if (tool === "preview_surface_patch") {
		const patch = parseSurfacePatch(native);
		if (typeof envelopeEvidenceId !== "string" || !uuid.test(envelopeEvidenceId) ||
			(where !== undefined && (!object(where) || where.kind !== "cadPatch" || where.evidenceId !== evidenceId || where.evidenceSha256 !== hash))) return;
		return { ...base, kind: "surface", title: "Heating patch previewed",
			detail: `Face F${patch.plate.bottomFaceIndex} · ${number.format(patch.areaMm2)} mm² · ${patch.eligible ? "full" : "partial"} coverage` };
	}
	const probe = parseGeometryProbe(native);
	return { ...base, kind: "measurement", title: "STEP geometry probed",
		detail: `${number.format(probe.totals.bodies)} ${probe.totals.bodies === 1 ? "body" : "bodies"} · ${number.format(probe.totals.volumeMm3)} mm³ · ${probe.sections.length} section measurements`,
		at: new Date(probe.measuredAt).toISOString() };
}

/** The active SDK transcript binds each native receipt to its originating conversation, including shared project STEP files. */
export function geometryHistory(projectDir: string, taskId: string, manager?: HistorySession): CadProcessingEntry[] {
	if (!manager || manager.getSessionId() !== taskId) return [];
	const count = manager.getEntryCount();
	let index = receipts.get(manager);
	if (!index || count < index.count) {
		index = { count: 0, refs: new Map(), pending: new Map() };
		receipts.set(manager, index);
	}
	if (index.count !== count) {
		for (const entry of manager.getEntries().slice(index.count)) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "assistant") {
				for (const call of message.content) {
					if (call.type !== "toolCall" || call.name !== "prepare_conformal_mesh") continue;
					const request = diagnosticRequest(call.arguments);
					if (request) index.pending.set(call.id, request);
				}
			}
			if (message.role !== "toolResult") continue;
			const request = message.toolName === "prepare_conformal_mesh" ? index.pending.get(message.toolCallId) : undefined;
			index.pending.delete(message.toolCallId);
			if (message.isError) continue;
			const ref = reference(message.toolName, message.details, entry.timestamp, taskId, request);
			if (ref && !index.refs.has(ref.file)) index.refs.set(ref.file, ref);
		}
		index.count = count;
	}
	const rows: CadProcessingEntry[] = [];
	const project = realpathSync(projectDir);
	for (const ref of index.refs.values()) {
		try {
			const path = join(project, ref.file);
			const stat = lstatSync(path, { bigint: true });
			if (!stat.isFile() || stat.nlink !== 1n || realpathSync(path) !== path) continue;
			const stamp = `${path}:${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
			if (ref.stamp !== stamp) {
				ref.row = undefined;
				ref.stamp = stamp;
				ref.row = readResult(ref, project, taskId);
			}
			if (ref.row) rows.push(ref.row);
		} catch { /* Unavailable or malformed evidence must not hide other task records. */ }
	}
	return rows;
}
