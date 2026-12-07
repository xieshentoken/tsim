import { relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readNativeJson } from "./execution-store.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import { cadOverlapControls } from "./cad-overlap-controls.ts";
import { projectEvidenceFile } from "../../../engine/cad/project-diagnostics.ts";
import { PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { parseLocalOverlapResult, validateLocalOverlapJob, type LocalOverlapEvidence } from "../../../engine/cad/local-overlap.ts";
import type { CadOverlapDiagnostic, CadOverlapLocation, CadOverlapMeasurement, CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";

const evidenceId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const maxDisplayed = 12;

function locations(evidence: ReturnType<typeof parseLocalOverlapResult>) {
	const blockers = [...evidence.blockers, ...(evidence.coverage?.unresolvedCells.flatMap(row => row.blockers) ?? [])];
	const unique = new Map<string, CadOverlapLocation>();
	for (const blocker of blockers) {
		for (const alert of blocker.alerts ?? []) {
			for (const { kind, boundsMm, sourceEntities } of alert.entities) {
				if (!boundsMm) continue;
				const row = { code: alert.code, kind, boundsMm, sourceEntities };
				unique.set(JSON.stringify(row), row);
			}
		}
	}
	// Local small edges appear before the large parent faces of general alerts.
	const priority = (row: CadOverlapLocation) => {
		if (row.code === "BOPAlgo_AlertTooSmallEdge") return 0;
		if (row.code === "BOPAlgo_AlertAcquiredSelfIntersection") return 1;
		return 2;
	};
	return { total: unique.size, items: [...unique.values()].sort((a, b) => priority(a) - priority(b)).slice(0, maxDisplayed) };
}

/** Recover native locations for an already-scoped review. Old summaries need no migration or rerun. */
export function withOverlapLocations(project: string, basis: CandidateBasis, issue: CadPreprocessingIssue,
	diagnostic: CadOverlapDiagnostic): CadOverlapDiagnostic {
	const indices = new Map(issue.regions.map((region, i) => [region, diagnostic.bodyIndices[i]] as const));
	const read = (saved: CadOverlapMeasurement, scope: "whole" | "point" | "alert"): CadOverlapMeasurement => {
		const { nativeLocations: _unverifiedLocations, nativeLocationsError: _previousError,
			sourceNeighborhood: _unverifiedSourceNeighborhood, sourceNeighborhoodError: _previousSourceNeighborhoodError, ...measurement } = saved;
		if (scope !== "alert" && measurement.status !== "blocked" && !measurement.blockers.length) return measurement;
		try {
			const filename = `.thermal/geometry/evidence/${measurement.evidenceId}.json`;
			if (!evidenceId.test(measurement.evidenceId) || filename !== measurement.evidenceFile)
				throw new Error("The saved native receipt path does not match its measurement ID.");
			const path = projectEvidenceFile(project, filename, PROBE_LIMITS.maxOutputBytes);
			if (!path) throw new Error("The saved native receipt is missing.");
			const { value } = readNativeJson(path);
			if (!value || typeof value !== "object") throw new Error("The saved native receipt is malformed.");
			const { evidenceFile, evidenceId: id, file, ...report } = value as LocalOverlapEvidence;
			if (id !== measurement.evidenceId || evidenceFile !== filename || file !== relative(project, basis.sourceFile))
				throw new Error("The saved native receipt belongs to a different source or measurement.");
			const job = {
				file, sourceSha256: basis.sourceSha256, bodyIndices: diagnostic.bodyIndices, boundsMm: report.boundsMm,
				...(scope === "whole" && { coverage: "whole-pair" as const, ...cadOverlapControls(basis, issue.regions, indices) }),
				...(scope === "alert" && { coverage: "location-window" as const }),
			};
			validateLocalOverlapJob(job);
			const parsed = parseLocalOverlapResult(report, job);
			if (parsed.status !== measurement.status || (parsed.coverage?.complete ?? !!parsed.measurement?.wholePairCovered) !== measurement.complete ||
				!isDeepStrictEqual(parsed.coverage?.scopeBoundsMm ?? parsed.boundsMm, measurement.boundsMm))
				throw new Error("The native receipt differs from the saved measurement scope.");
			return { ...measurement, nativeLocations: locations(parsed), sourceNeighborhood: parsed.sourceNeighborhood,
				sourceNeighborhoodError: parsed.sourceNeighborhoodError };
		} catch (error) {
			return { ...measurement, nativeLocationsError: error instanceof Error ? error.message : "Native alert locations could not be read." };
		}
	};
	return { ...diagnostic, whole: read(diagnostic.whole, "whole"),
		...(diagnostic.pointWindow && { pointWindow: read(diagnostic.pointWindow, "point") }),
		...(diagnostic.alertWindow && { alertWindow: { ...diagnostic.alertWindow, measurement: read(diagnostic.alertWindow.measurement, "alert") } }) };
}
