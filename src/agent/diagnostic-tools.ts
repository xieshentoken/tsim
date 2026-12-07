/** Thin adapters for bounded engineering evidence; no run or setup mutation. */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildPreflight, diagnoseFailure, type FailureEvidence } from "../engine/preflight.ts";
import { diagnoseOpenFoamCase, type OpenFoamDiagnosis } from "../engine/foam/failure-diagnosis.ts";
import { join } from "node:path";
import type { GeometryProbeResult } from "../engine/cad/diagnostics.ts";
import type { ResourceEstimate, SimulationEngine, VerificationCheck } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";

const plane = { axis: Type.Enum(["x", "y", "z"]), positionMm: Type.Number() };
const indices = Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1, maxItems: 32, uniqueItems: true }));
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export const DIAGNOSTIC_TEXT_BYTES = 64 * 1024;
export function diagnosticText(value: unknown): string {
	const full = JSON.stringify(value, null, 2);
	if (Buffer.byteLength(full, "utf8") <= DIAGNOSTIC_TEXT_BYTES) return full;
	const root = value && typeof value === "object" ? value as Record<string, unknown> : {};
	const g = root.geometry && typeof root.geometry === "object" ? root.geometry as Record<string, unknown> : root;
	let bytes = DIAGNOSTIC_TEXT_BYTES / 2;
	while (true) {
		const text = JSON.stringify({ truncated: true, evidenceId: g.evidenceId, evidenceFile: g.evidenceFile, continuation: "Full evidence remains in tool details and the saved evidence file when provided. Request fewer bodies/sections; do not infer absence from truncation.", excerpt: Buffer.from(full).subarray(0, bytes).toString("utf8") });
		if (Buffer.byteLength(text) <= DIAGNOSTIC_TEXT_BYTES) return text;
		bytes = Math.floor(bytes / 2);
		if (bytes < 256) return JSON.stringify({ truncated: true, message: "Evidence exceeds the model text limit. Request a narrower probe; complete details are retained." });
	}
}
const reply = <T>(details: T, content: unknown = details) => ({ content: [{ type: "text" as const, text: diagnosticText(content) }], details });

/** Complete evidence stays on disk/details; keep model context bounded and explain omissions. */
export function compactProbe(g: GeometryProbeResult) {
	return { ...g, sections: g.sections.slice(0, 32).map(s => ({ ...s, faces: s.faces.slice(0, 8), omittedFaceSamples: Math.max(0, s.faces.length - 8) })),
		omittedSectionRows: Math.max(0, g.sections.length - 32), continuation: "Select fewer bodyIndices/sections to inspect omitted evidence. No omission proves absence of a feature." };
}

export type CurrentCaseDiagnosis = () => OpenFoamDiagnosis | undefined | Promise<OpenFoamDiagnosis | undefined>;

export function diagnosticTools({ engine, state, diagnoseCurrentCase }: { engine: SimulationEngine; state: ProjectState; diagnoseCurrentCase?: CurrentCaseDiagnosis }) {
	return [
		defineTool({
			name: "probe_geometry", label: "Probe geometry",
			description: "Read bounded STEP evidence without a mesh or solve: bodies, boundary shells and sections on x/y/z planes in mm. Does not depend on cold-plate recognition, but shares gmsh/OpenCASCADE with inspection and previews; it is not independent kernel validation. Separate cancellable preparation budget: up to 10 minutes by default; subsequent probe execution (warm BREP loading and selected measurements): 60 seconds. Returns source hash, preparation timings and saved evidence. Bbox extent is not local wall thickness. At most 32 bodies and 12 planes. Preserve the timeout phase: fewer bodies/planes may help measurements, not whole-file STEP import, warm BREP loading or cache-lock waiting. No unchanged full-job retry.",
			parameters: Type.Object({ file: Type.String(), sections: Type.Optional(Type.Array(Type.Object(plane), { maxItems: 12 })), bodyIndices: indices }),
			async execute(_id, job, signal) {
				if (!engine.probeGeometry) throw new Error("This engine does not provide bounded CAD probes.");
				try { const result = await engine.probeGeometry(job, { signal, timeoutMs: 60_000 }); state.clearFailure("geometry probe"); return reply(result, compactProbe(result)); }
				catch (error) { if (!signal?.aborted) state.recordFailure("geometry probe", message(error)); throw error; }
			},
		}),
		defineTool({
			name: "preflight_model", label: "Review feasibility",
			description: "Review current physics, missing inputs, geometry evidence and resource feasibility before choose_mesh or after an infeasible option. Works with incomplete drafts. Optional geometry probe and resource estimate are bounded; no full mesh, case generation, solver or spec edits. Preserve observed non-positive signed CAD volumes and geometryIssues; an incomplete overlapCheck cannot establish no overlaps or simulation readiness. Explain each limitation and proposed change, including lost physics and unknown savings.",
			parameters: Type.Object({ includeGeometry: Type.Optional(Type.Boolean()), includeResources: Type.Optional(Type.Boolean()), sections: Type.Optional(Type.Array(Type.Object(plane), { maxItems: 12 })), bodyIndices: indices }),
			async execute(_id, p, signal) {
				if (signal?.aborted) throw new Error("Preflight stopped.");
				const issues = state.issues();
				const spec = state.spec();
				let geometry: GeometryProbeResult | undefined, resources: ResourceEstimate | undefined;
				const failures: FailureEvidence[] = [];
				const failed = (stage: string, error: unknown) => { state.recordFailure(stage, message(error)); failures.push(state.failureEvidence()!); };
				const geometryDraft = state.draft.geometry as { kind?: string; file?: string } | undefined;
				if (p.includeGeometry && geometryDraft?.kind === "cad" && geometryDraft.file) {
					try {
						if (!engine.probeGeometry) throw new Error("Bounded geometry probes are unavailable in this engine.");
						geometry = await engine.probeGeometry({ file: geometryDraft.file, sections: p.sections, bodyIndices: p.bodyIndices }, { signal, timeoutMs: 60_000 });
						state.clearFailure("geometry probe");
					} catch (error) { if (signal?.aborted) throw error; failed("geometry probe", error); }
				}
				if (p.includeResources && spec && !issues.some(i => i.level === "error")) {
					const timeoutMs = spec.fluidDomain?.kind === "coverPlate" ? 240_000 : 60_000;
					try { resources = await engine.estimateResources(spec, { signal, timeoutMs, diagnosticOnly: true }); state.recordEstimate(resources); }
					catch (error) { if (signal?.aborted) throw error; failed("resource estimate", error); }
				}
				if (signal?.aborted) throw new Error("Preflight stopped.");
				const report = buildPreflight({ spec, issues, geometry, resources, failure: state.failureEvidence(), failures });
				return reply(report, { ...report, geometry: geometry && compactProbe(geometry) });
			},
		}),
		defineTool({
			name: "diagnose_case", label: "Diagnose calculation",
			description: "Explain recorded setup/meshing failures or inspect an existing run's status and read-only verification checks. For a generated OpenFOAM Case, return source-bound bounded log evidence, phase status, region/file/patch, certainty and review-only minimal candidate instructions. A startup FOAM_SIGFPE trapping banner is not an actual crash. Retain worker phases and elapsed time; distinguish STEP preparation/cache waiting from warm BREP loading, measurements and meshing. Missing OpenCASCADE tags, timeouts and normalized filenames do not by themselves prove damaged STEP data. Report non-positive signed CAD volumes as observations, not proof of truncation or globally invalid topology; never silently take absolute values, ignore issues or delete bodies. Incomplete overlapCheck is not clearance even when overlaps is empty. Tools using the same CAD kernel are not independent validation. Does not retry, solve, alter files or bypass quality gates. Omit runId for the current setup failure.",
			parameters: Type.Object({ runId: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_.-]+@[0-9]+$" })) }),
			async execute(_id, p, signal) {
				let checks: VerificationCheck[] | undefined;
				let run;
				if (p.runId) {
					if (!/^[A-Za-z0-9_.-]+@[0-9]+$/.test(p.runId)) throw new Error("Invalid run identifier.");
					run = await engine.runStatus(p.runId);
					if (!["running", "queued"].includes(run.state)) checks = engine.readVerificationChecks ? await engine.readVerificationChecks(p.runId) : [{ name: "Read-only verification", status: "warning", detail: "This engine has no read-only verification API. Diagnosis did not invoke verify, archival or file writes." }];
					else checks = [{ name: "Active run", status: "warning", detail: "This run is still active. Accuracy cannot be assessed from partial iteration data." }];
				}
				if (signal?.aborted) throw new Error("Diagnosis stopped.");
				const currentSetup = buildPreflight({ spec: state.spec(), issues: state.issues(), failure: state.failureEvidence() });
				const caseEngine = engine as SimulationEngine & { caseDirOf?(id: string): string };
				// The reader rechecks project containment, links, Case identity and saved run/seal.
				const caseDir = p.runId ? (caseEngine.caseDirOf?.(p.runId) ?? join(state.projectDir, "cases", p.runId.split("@")[0])) : state.caseDir;
				const currentCase = !p.runId ? await diagnoseCurrentCase?.() : undefined;
				if (signal?.aborted) throw new Error("Diagnosis stopped.");
				const openfoam = currentCase ?? (caseDir ? diagnoseOpenFoamCase({ projectDir: state.projectDir, caseDir, runId: p.runId, observedStage: p.runId ? run?.state : state.failureEvidence()?.stage, observedMessage: p.runId ? undefined : state.failureEvidence()?.message }) : undefined);
				const selectedRun = p.runId ? { runId: p.runId, run, checks,
					openfoam,
					findings: (checks ?? []).filter(c => c.status === "fail" || c.status === "warning").map(c => diagnoseFailure({ stage: c.name, message: c.detail, current: true, specHash: "", severity: c.status === "fail" ? "error" : "warning" })),
					provenance: "These checks belong to the selected run, not necessarily the current draft. Do not apply current-setup physics or edits to this historical result without verifying its saved spec." } : undefined;
				return reply({ currentSetup, selectedRun, ...(!p.runId && { openfoam }) });
			},
		}),
		defineTool({
			name: "preview_geometry_split", label: "Preview geometry partition",
			description: "Measure a proposed axis-plane partition without changing the source STEP. Explain why partitioning may help and what it cannot prove; present before/after counts, volume conservation and required remapping. Returns a source-bound previewId. Not an automatic mesh repair or symmetry reduction.",
			parameters: Type.Object({ file: Type.String(), ...plane, bodyIndices: indices }),
			async execute(_id, job, signal) {
				if (!engine.previewGeometrySplit) throw new Error("Geometry revisions are unavailable in this engine.");
				return reply(await engine.previewGeometrySplit(job, { signal, timeoutMs: 60_000 }));
			},
		}),
		defineTool({
			name: "create_geometry_revision", label: "Create geometry candidate",
			description: "Write the previously previewed partition to a NEW project-relative STEP and provenance sidecar. Requires previewId and matching sourceSha256; cannot overwrite files or edit the active spec. Inspect new CAD names and explicitly remap materials, boundaries, interfaces and heat sources before applying it through update_spec and user review. Creating the candidate is not approval to simulate.",
			parameters: Type.Object({ previewId: Type.String(), sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }), outputFile: Type.String() }),
			async execute(_id, job, signal) {
				if (!engine.applyGeometrySplit) throw new Error("Geometry revisions are unavailable in this engine.");
				return reply(await engine.applyGeometrySplit(job, { signal, timeoutMs: 60_000 }));
			},
		}),
	];
}
