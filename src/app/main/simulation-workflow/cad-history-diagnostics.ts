import { isDeepStrictEqual } from "node:util";
import { parseCadValidity, validateCadValidityJob, type CadValidityJob } from "../../../engine/cad/cad-validity.ts";
import { validSource } from "../../../engine/cad/diagnostics.ts";
import { parseLocalOverlapResult, validateLocalOverlapJob, type LocalOverlapJob } from "../../../engine/cad/local-overlap.ts";
import { parseLocalBoundaryResult, validateLocalBoundaryJob, type LocalBoundaryJob } from "../../../engine/cad/local-boundary.ts";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
export type DiagnosticRequest = {
	action: "diagnose_validity" | "measure_overlap" | "measure_boundary"; file?: string; selection: RecordValue;
};

/** Bind the registered tool's action and requested scope to the corresponding native report. */
export function diagnosticRequest(args: unknown): DiagnosticRequest | undefined {
	if (!object(args) || args.file !== undefined && typeof args.file !== "string") return;
	const { action } = args;
	if (action !== "diagnose_validity" && action !== "measure_overlap" && action !== "measure_boundary") return;
	const selection = action === "diagnose_validity" ? args.validity : action === "measure_overlap" ? args.overlap : args.boundary;
	if (object(selection)) return { action, file: args.file, selection };
}

export function diagnosticHistoryRow(request: DiagnosticRequest, details: RecordValue, saved: RecordValue, hash: string, at: string): CadProcessingEntry | undefined {
	const { file, evidenceId, evidenceFile, ...native } = saved;
	if (typeof file !== "string" || typeof evidenceId !== "string" || typeof evidenceFile !== "string" || !validSource(native.source) ||
		native.source.sha256 !== request.selection.sourceSha256 || (request.file !== undefined && request.file !== file)) return;
	const facts = [{ label: "Source STEP", value: file }];
	const base = { id: evidenceId, kind: "measurement" as const, stepEffect: "unchanged" as const, at,
		sourceFile: file, sourceSha256: native.source.sha256, evidence: { file: evidenceFile, sha256: hash, facts } };
	const selection = { ...request.selection, file };
	if (request.action === "diagnose_validity") {
		const job = selection as CadValidityJob;
		validateCadValidityJob(job);
		const { status, stage, clear, originalClear, defaultStepStatus, ...receipt } = details;
		if (!isDeepStrictEqual(saved, receipt)) return;
		const report = parseCadValidity(native);
		if (!isDeepStrictEqual(report.bodies.map(body => body.bodyIndex), job.bodyIndices) || (report.defaultStepComparison && !job.compareDefaultStep)) return;
		const bodies = report.bodies.map(body => body.bodyIndex).join(", ");
		const complete = report.bodies.filter(body => body.standard && body.exact).length;
		const comparison = report.defaultStepComparison?.bodies;
		if (job.compareDefaultStep) {
			const checked = (comparison ?? []).filter(row => row.status === "compared" && row.readback && row.readback.coverage.complete && row.readback.standard && row.readback.exact).length;
			facts.push({ label: "Default STEP readback", value: (comparison ?? []).map(row =>
				`Body ${row.bodyIndex} · ${row.status !== "compared" || !row.readback ? "unverified" : !row.readback.standard || !row.readback.exact ? "invalid" : row.readback.coverage.complete ? "valid" : "incomplete"}`).join(" · ") || "Unverified" });
			return { ...base, title: "CAD validity and STEP readback checked",
				detail: `Bodies ${bodies} · ${complete}/${report.bodies.length} passed standard and exact checks · ${checked}/${job.bodyIndices.length} passed STEP readback` };
		}
		facts.push({ label: "Diagnostic coverage", value: report.coverage.complete ? "Complete for selected bodies" : report.coverage.reasons.join(", ") });
		return { ...base, title: "Native CAD validity checked", detail: `Bodies ${bodies} · ${complete}/${report.bodies.length} passed standard and exact checks` };
	}
	if (!isDeepStrictEqual(saved, details)) return;
	if (request.action === "measure_overlap") {
		const job = selection as LocalOverlapJob;
		validateLocalOverlapJob(job);
		const report = parseLocalOverlapResult(native, job);
		facts.push({ label: "Measurement bounds (mm)", value: `[${job.boundsMm.min.join(", ")}] to [${job.boundsMm.max.join(", ")}]` });
		for (const blocker of report.blockers) facts.push({ label: blocker.phase,
			value: [blocker.reason, ...(blocker.alerts ?? []).map(alert => alert.code)].join(" · ").slice(0, 350) });
		return { ...base, title: "Local Boolean intersection checked",
			detail: `Bodies ${job.bodyIndices.join(", ")} · ${report.measurement ? `${report.measurement.volumeMm3} mm³ measured` : "blocked · volume unavailable"} · ${report.repairEligible ? "eligible for repair" : "ineligible for repair"}` };
	}
	const job = selection as LocalBoundaryJob;
	validateLocalBoundaryJob(job);
	const boundary = parseLocalBoundaryResult(native, job);
	for (const edge of boundary.edges) facts.push({ label: `E${edge.edgeIndex}`,
		value: `Tolerance ${edge.toleranceMm} mm · incident faces ${edge.incidentFaces.map(face => `F${face.faceIndex}`).join(", ") || "none reported"}` });
	return { ...base, title: "CAD edge and support faces measured", detail: `Body ${boundary.bodyIndex} · ${job.edgeIndices.map(index => `E${index}`).join(", ")}` };
}
