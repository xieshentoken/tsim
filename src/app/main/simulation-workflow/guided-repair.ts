import { cadFailureGuidance } from "../../shared/cad-failure-guidance.ts";
import { nativeWorkflowMessage } from "../../shared/legacy-native-workflow-copy.ts";
/** Source-bound local repair planning. Ownership decisions never come from material names or volumes. */
import { join } from "node:path";
import type { ProjectState } from "../../../agent/project-state.ts";
import type { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { cadNameMatches } from "../../../engine/cad/plan.ts";
import type { GeometryBodyEvidence } from "../../../engine/cad/diagnostics.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { GuidedRepairView, GuidedRepairPair } from "../../shared/guided-repair.ts";
import type { TaskCadWorkflow } from "./cad-workflow.ts";
import { cadInspectionProblems, cadValidityProblems } from "./model-window-cad.ts";
import { repairSettings } from "./cad-repair-assignment.ts";
import { jsonHash, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";

export function repairBounds(bodies: GeometryBodyEvidence[]) {
	const min = [0, 1, 2].map(axis => Math.min(...bodies.map(body => body.minMm[axis])));
	const max = [0, 1, 2].map(axis => Math.max(...bodies.map(body => body.maxMm[axis])));
	return { min: min.map((value, axis) => value - Math.max(0.01, (max[axis] - value) * 1e-4)) as [number, number, number],
		max: max.map((value, axis) => value + Math.max(0.01, (value - min[axis]) * 1e-4)) as [number, number, number] };
}
interface Saved { version: 1; view: GuidedRepairView; probeEvidenceId?: string; sourceSha256: string }
export class GuidedRepair {
	private readonly state: ProjectState;
	private readonly workflow: WorkflowDraftStore;
	private readonly engine: SimulationEngine;
	private readonly cad: TaskCadWorkflow;
	private readonly file: string;
	private readonly folder: string;
	private operation?: Promise<void>;
	constructor(state: ProjectState, workflow: WorkflowDraftStore, engine: SimulationEngine, cad: TaskCadWorkflow) {
		this.state = state; this.workflow = workflow; this.engine = engine; this.cad = cad;
		this.folder = `.thermal/simulation-workflow/${workflow.taskId}`;
		this.file = join(state.projectDir, this.folder, "guided-repair.json");
	}
	get busy() { return !!this.operation; }
	identity() { return jsonHash([this.workflow.get().model?.sha256, this.workflow.get().revision, this.state.hash()]); }
	private read(): Saved | undefined {
		try { const saved = readNativeJson(this.file).value as Saved; if (saved.version !== 1 || !saved.view || !Array.isArray(saved.view.pairs)) throw new Error("Invalid guided repair evidence."); return saved; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	private save(saved: Saved) { projectGeometryDirectory(this.state.projectDir, this.folder); writeWorkflowRecord(this.file, saved); }
	view() {
		const saved = this.read(); if (saved?.view.identity !== this.identity()) return;
		const cad = this.cad.view();
		if (saved.view.status === "candidate" && (!cad || cad.stale || cad.stage === "cancelled"))
			return { ...saved.view, status: "blocked" as const, message: "The repair candidate was cancelled or expired. Select a revised STEP or create a matching CAD review to continue." };
		return { ...saved.view, message: nativeWorkflowMessage(saved.view.message),
			pairs: saved.view.pairs.map(pair => ({ ...pair, materials: pair.materials.map(row => row.role === "未确认"
				? { ...row, role: "Unconfirmed", material: row.material === "未分配" ? "Unassigned" : row.material } : row) })) };
	}
	async investigate(signal?: AbortSignal) {
		if (this.operation) return this.operation;
		if (this.view()) return;
		const model = this.workflow.get().model; if (!model) return;
		const identity = this.identity();
		// New intake must never inherit another model's configured geometry from the old task draft.
		const applied = this.cad.appliedCandidate();
		const sourceFile = applied?.sourceFile === model.projectFile ? applied.file : model.projectFile;
		const view: GuidedRepairView = { identity, sourceFile, pairs: [], status: "clear", message: "Geometry inspection completed. Materials, contacts, and thermal boundaries still need confirmation." };
		this.operation = (async () => {
			const sourceSha256 = (await inspectedSource(projectStepFile(this.state.projectDir, sourceFile))).sha256;
			view.sourceSha256 = sourceSha256;
			const check = () => { signal?.throwIfAborted(); if (identity !== this.identity()) throw new Error("The setup changed during repair planning. Inspect current inputs again."); };
			let probeEvidenceId: string | undefined;
			try {
				const existing = this.cad.view();
				if (existing && !existing.stale && !["cancelled", "interrupted", "adopted", "mesh_verified"].includes(existing.stage)) {
					view.status = existing.stage === "candidate" ? "candidate" : "blocked";
					view.message = "Continue the existing CAD review below. Adopting a candidate requires separate confirmation.";
				} else {
					const report = await this.engine.inspectGeometry(sourceFile, { signal }); check();
					view.inspectionProblems = cadInspectionProblems(report);
					if (report.overlapCheck?.complete !== true || report.geometryIssues?.length) {
						view.status = "blocked"; view.diagnosticDetail = report.overlapCheck?.reason; view.message = "Native geometry or overlap checks did not pass. Locate the affected solids in CAD diagnostics. Unsupported reconstruction requires a new STEP export.";
					}
					if (this.engine.probeGeometry && report.bodyCount <= 32) {
						const probe = await this.engine.probeGeometry({ file: sourceFile }, { signal }); check(); probeEvidenceId = probe.evidenceId;
						if (probe.source.sha256 !== sourceSha256 || probe.limits.bodiesTruncated) throw new Error("Repair planning requires the complete, current body inventory.");
						for (const overlap of report.overlaps) {
							const a = probe.bodies.filter(body => body.cadName === overlap.a); const b = probe.bodies.filter(body => body.cadName === overlap.b);
							if (a.length !== 1 || b.length !== 1 || a[0].index === b[0].index) throw new Error("Overlapping names do not uniquely identify source instances. Review native instance paths before repair.");
							const currentSpec = this.state.spec();
							const spec = currentSpec?.geometry.kind === "cad" && currentSpec.geometry.file === sourceFile ? currentSpec : undefined;
							view.pairs.push({ id: jsonHash([a[0].index, b[0].index]), a: a[0], b: b[0], volumeMm3: overlap.volumeMm3,
								materials: [a[0], b[0]].map(body => { const row = spec?.geometry.kind === "cad" ? spec.geometry.bodies.find(row => cadNameMatches(row.cadName, body.cadName)) : undefined; return { name: body.cadName, material: row ? spec!.materials[row.material]?.name ?? row.material : "Unassigned", role: row?.role ?? "Unconfirmed" }; }),
								impact: repairSettings(this.state.draft, [a[0].cadName, b[0].cadName]) });
						}
						if (view.pairs.length) { view.status = "decision"; view.message = "Overlap ownership is ambiguous. Choose the retained and trimmed solids, then confirm the effects on materials, contacts, and heated surfaces before generating a candidate."; }
						else if (report.overlapCheck?.complete && !report.geometryIssues?.length && probe.bodies.length <= 8 && this.engine.diagnoseCadValidity) {
							const validity = await this.engine.diagnoseCadValidity({ file: sourceFile, sourceSha256, bodyIndices: probe.bodies.map(body => body.index), includeDisplayFaces: true }, { signal }); check();
							view.inspectionProblems = [...cadValidityProblems(validity, sourceSha256), ...view.inspectionProblems].slice(0, 24);
							const defects = validity.bodies.filter(body => !body.standard || !body.exact);
							if (defects.length === 1 && validity.coverage.complete && defects[0].policy.status === "pcurve_reprojection_possible" && defects[0].identity === "geometry") {
								const body = probe.bodies.find(body => body.index === defects[0].bodyIndex)!;
								const plan = await this.cad.propose({ strategy: "pcurve-reprojection", file: sourceFile, sourceSha256, probeEvidenceId,
									cadValidityEvidenceId: validity.evidenceId, bodyIndex: body.index, boundsMm: repairBounds([body]), description: "Native evidence supports pcurve reprojection. Preserve the 3D geometry and setup; independently reread the candidate and approve adoption separately." }, signal); check();
								await this.cad.act({ kind: "cad-create-candidate", planId: plan.id }, signal); check();
								view.status = this.cad.view()?.stage === "candidate" ? "candidate" : "blocked";
								view.diagnosticDetail = this.cad.view()?.problem;
								view.message = view.diagnosticDetail ? cadFailureGuidance(view.diagnosticDetail) : "A supported deterministic repair was completed and independently reread. Preview the candidate and approve adoption separately.";
							} else if (defects.length || !validity.coverage.complete) { view.status = "blocked"; view.diagnosticDetail = defects.map(body => `${body.name}: ${body.policy.reason}`).join("; "); view.message = `Native validity checks could not confirm a safe automatic repair${defects.length ? ` (${defects.map(body => body.name).join(", ")})` : ": inspection coverage is incomplete"}. Review diagnostics to locate defects, or import a revised STEP and inspect it again.`; }
						}
					} else if (report.overlaps.length || report.geometryIssues?.length) { view.status = "blocked"; view.message = "This assembly exceeds the complete evidence available for bounded local repair. Locate solids in groups using CAD diagnostics and provide a revised STEP."; }
				}
				check();
				if ((await inspectedSource(projectStepFile(this.state.projectDir, sourceFile))).sha256 !== sourceSha256) throw new Error("Source STEP changed during repair planning.");
				this.save({ version: 1, view, probeEvidenceId, sourceSha256 });
			} catch (error) { check(); this.save({ version: 1, view: { ...view, status: "blocked", message: cadFailureGuidance(error instanceof Error ? error.message : String(error)), diagnosticDetail: error instanceof Error ? error.message : String(error) }, sourceSha256 }); }
		})().finally(() => { this.operation = undefined; });
		return this.operation;
	}
	async trim(identity: string, pairId: string, retainBodyIndex: number, reviewedImpact: boolean) {
		if (this.operation) return this.operation;
		const saved = this.read();
		if (!saved || saved.view.identity !== identity || identity !== this.identity() || !reviewedImpact || !saved.probeEvidenceId) throw new Error("Review the current source-bound repair and confirm its impact before creating a candidate.");
		const existing = this.cad.view();
		if (saved.view.status === "candidate" && existing?.stage === "candidate" && !existing.stale) return;
		if (saved.view.status !== "decision") throw new Error(saved.view.message);
		const pair = saved.view.pairs.find(row => row.id === pairId);
		if (!pair || ![pair.a.index, pair.b.index].includes(retainBodyIndex)) throw new Error("Choose the retained occurrence from this overlap pair.");
		if (!this.engine.measureLocalOverlap) throw new Error("Native overlap measurement unavailable. Export a corrected STEP or enable the local CAD runtime.");
		this.operation = (async () => {
			const source = await inspectedSource(projectStepFile(this.state.projectDir, saved.view.sourceFile));
			if (source.sha256 !== saved.sourceSha256) throw new Error("The STEP changed. Reinspect before repairing.");
			const boundsMm = repairBounds([pair.a, pair.b]);
			const evidence = await this.engine.measureLocalOverlap!({ file: saved.view.sourceFile, sourceSha256: saved.sourceSha256, bodyIndices: [pair.a.index, pair.b.index], boundsMm });
			if (!evidence.repairEligible || identity !== this.identity()) throw new Error(evidence.blockers.map(row => row.reason).join(" ") || "The complete local overlap could not be safely verified. Review CAD diagnostics or export a corrected STEP.");
			const plan = await this.cad.propose({ strategy: "overlap-trim", file: saved.view.sourceFile, sourceSha256: saved.sourceSha256,
				probeEvidenceId: saved.probeEvidenceId!, overlapEvidenceId: evidence.evidenceId, boundsMm, retainBodyIndex,
				trimBodyIndex: retainBodyIndex === pair.a.index ? pair.b.index : pair.a.index, backend: "assembly",
				description: `The user confirmed retaining solid ${retainBodyIndex} and trimming the measured overlap from the other solid. Materials, contacts, and heated-surface impacts were reviewed.` });
			await this.cad.act({ kind: "cad-create-candidate", planId: plan.id });
			const problem = this.cad.view()?.problem;
			this.save({ ...saved, view: { ...saved.view, status: this.cad.view()?.stage === "candidate" ? "candidate" : "blocked",
				diagnosticDetail: problem, message: problem ? cadFailureGuidance(problem) : "The candidate was independently reread. Preview it, approve adoption separately, then repeat inspection and mesh checks." } });
		})().catch(error => {
			if (identity !== this.identity()) throw new Error("The model or setup changed. Inspect the current STEP again before continuing the repair.");
			const detail = error instanceof Error ? error.message : String(error);
			this.save({ ...saved, view: { ...saved.view, status: "blocked", message: cadFailureGuidance(detail), diagnosticDetail: detail } });
		}).finally(() => { this.operation = undefined; });
		return this.operation;
	}
}
