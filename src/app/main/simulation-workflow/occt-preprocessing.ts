import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { SimulationEngine } from "../../../engine/types.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { parseCadValidity, type CadBodyValidity } from "../../../engine/cad/cad-validity.ts";
import { PROBE_LIMITS } from "../../../engine/cad/diagnostics.ts";
import { MAX_PLANAR_GAP_MM, type OcctPreprocessingAction, type OcctPreprocessingView } from "../../shared/occt-preprocessing.ts";
import type { CadProblem } from "../../shared/model-window.ts";
import { jsonHash, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";
import { cadInspectionProblems, cadValidityProblems } from "./model-window-cad.ts";
import { repairBounds } from "./guided-repair.ts";
import type { TaskCadWorkflow } from "./cad-workflow.ts";
import { readCadEvidence, verifyStepIdentity } from "./cad-repair-lineage.ts";
import type { CadExportSource } from "./cad-export-source.ts";

const IDENTITY = /^[a-f0-9]{64}$/;
const HARD_LIMIT = 200;
type Source = { file: string; sha256: string };
type Basis = (identity: string, signal?: AbortSignal) => Promise<Source>;
type Engine = Pick<SimulationEngine, "inspectGeometry" | "diagnoseCadValidity" | "probeGeometry" | "findGaps" |
	"createProtectedHealingCandidate" | "inspectStandaloneShell" | "sewStandaloneShell">;
type Saved = Pick<OcctPreprocessingView, "inventory" | "inspection" | "gaps" | "shell" | "sewnShell"> & {
	version: 1; identity: string; source: Source; evidenceFile?: string; evidenceHash?: string;
};

function topologyProblems(body: CadBodyValidity): CadProblem[] {
	const scan = body.topology;
	if (!scan) return [];
	const problems: CadProblem[] = scan.findings.map(row => ({
		id: `occt-${body.bodyIndex}-${row.kind}-${row.index}`,
		message: `${body.name} · ${row.kind === "free-edge" ? "Free edge" : row.kind === "small-edge" ? "Small edge" : "Small face"} ${row.index}`,
		detail: row.measure === undefined ? "Open or unsewn edge on this source occurrence."
			: `${row.measure.toPrecision(5)} ${row.kind === "small-face" ? "mm²" : "mm"}`,
		bodyIndices: body.identity === "geometry" ? [body.bodyIndex] : undefined,
		boundsMm: [row.boundsMm[0], row.boundsMm[3], row.boundsMm[1], row.boundsMm[4], row.boundsMm[2], row.boundsMm[5]],
	}));
	if (!scan.complete || scan.total > problems.length) problems.push({
		id: `occt-topology-coverage-${body.bodyIndex}`, message: "Topology scan coverage",
		detail: `${problems.length} of ${scan.total} observed findings shown. Scan ${scan.complete ? "complete" : "incomplete"}.`,
	});
	return problems;
}

/** Evidence for an explicit inspection is separate from geometry and from mesh approval. */
export class TaskOcctPreprocessing {
	private readonly project: string;
	private readonly basis: Basis;
	private readonly engine: Engine;
	private readonly cad: Pick<TaskCadWorkflow, "propose">;
	private readonly folder: string;
	private readonly file: string;
	private operation?: { identity: string; controller: AbortController };

	constructor(project: string, taskId: string, basis: Basis, engine: Engine, cad: Pick<TaskCadWorkflow, "propose">) {
		if (!/^[A-Za-z0-9_-]{1,100}$/.test(taskId)) throw new Error("Invalid CAD task.");
		this.project = realpathSync(project);
		this.basis = basis;
		this.engine = engine;
		this.cad = cad;
		this.folder = `.thermal/simulation-workflow/${taskId}`;
		this.file = join(this.project, this.folder, "occt-preprocessing.json");
	}

	private saved(identity: string): Saved | undefined {
		if (!IDENTITY.test(identity)) throw new Error("Invalid CAD review identity.");
		if (!existsSync(this.file)) return;
		const saved = readNativeJson(this.file).value as Saved;
		if (saved?.version !== 1) throw new Error("Invalid OCCT inspection record.");
		if (saved.identity === identity) return saved;
	}

	view(identity: string | undefined): OcctPreprocessingView | undefined {
		if (!identity) return;
		const saved = this.saved(identity);
		return { identity, available: !!this.engine.diagnoseCadValidity, canMeasureGaps: !!this.engine.findGaps,
			canUseProtectedHealing: !!this.engine.createProtectedHealingCandidate,
			shellSewingAvailable: !!this.engine.inspectStandaloneShell && !!this.engine.sewStandaloneShell,
			inventory: saved?.inventory, inspection: saved?.inspection, gaps: saved?.gaps, shell: saved?.shell, sewnShell: saved?.sewnShell };
	}

	async exportSewnShell(identity: string, modelId: string, signal: AbortSignal): Promise<CadExportSource> {
		const source = await this.basis(identity, signal);
		const saved = this.saved(identity), model = saved?.sewnShell?.model;
		if (saved?.source.file !== source.file || saved.source.sha256 !== source.sha256 ||
			!model?.file || !model.sha256 || model.id !== modelId) {
			throw new Error("The sewn STEP candidate no longer matches the current model.");
		}
		await verifyStepIdentity(this.project, model.file, model.sha256, signal);
		return { projectDir: this.project, file: projectStepFile(this.project, model.file), sha256: model.sha256,
			name: `${model.name}-sewn`, format: "step", exactStandaloneSolid: true };
	}

	cancel(identity?: string) {
		if (identity === undefined || identity === this.operation?.identity) this.operation?.controller.abort();
	}

	async act(action: Exclude<OcctPreprocessingAction, { kind: "cad-occt-restore" | "cad-occt-cancel" }>) {
		if (this.operation) throw new Error("Wait for the current OCCT operation.");
		const controller = new AbortController();
		this.operation = { identity: action.identity, controller };
		const { signal } = controller;
		const { identity } = action;
		try {
			const source = await this.basis(identity, signal);
			const saved = this.saved(identity) ?? { version: 1, identity, source };
			const check = async () => {
				const latest = await this.basis(identity, signal);
				if (source.file !== latest.file || source.sha256 !== latest.sha256 || saved.source.file !== source.file ||
					saved.source.sha256 !== source.sha256) throw new Error("The current source STEP changed. Inspect it again.");
			};
			const commit = async () => {
				await check();
				projectGeometryDirectory(this.project, this.folder);
				writeWorkflowRecord(this.file, saved);
			};
			if (action.kind === "cad-occt-inspect-shell" || action.kind === "cad-occt-sew-shell") {
				if (!this.engine.inspectStandaloneShell || !this.engine.sewStandaloneShell) throw new Error("Standalone shell sewing is unavailable.");
				const native = await this.engine.inspectStandaloneShell({ file: source.file, sourceSha256: source.sha256 }, { signal });
				const { carrierId, name, faceCount, edgeCount } = native.sourceProduct;
				if (native.source.sha256 !== source.sha256) throw new Error("The standalone shell source changed.");
				const shell = { carrierId, name, faceCount, edgeCount, pairs: native.coincidentFreeEdgePairs };
				if (action.kind === "cad-occt-inspect-shell") {
					saved.shell = shell;
					await commit();
					return;
				}
				if (action.carrierId !== carrierId || !shell.pairs.length || jsonHash(saved.shell) !== jsonHash(shell) ||
					jsonHash(action.approvedFreeEdgePairs) !== jsonHash(shell.pairs)) {
					throw new Error("Review and approve the current standalone shell and its listed edge pairs.");
				}
				const [x1, y1, z1] = [0, 1, 2].map(axis => Math.min(...native.faces.map(face => face.boundsMm[axis])) - .001);
				const [x2, y2, z2] = [3, 4, 5].map(axis => Math.max(...native.faces.map(face => face.boundsMm[axis])) + .001);
				await check();
				const result = await this.engine.sewStandaloneShell({ file: source.file, sourceSha256: source.sha256, carrierId,
					method: "sew", bodyIndex: 0, selectedFaceIndices: native.faces.map(face => face.faceIndex),
					protectedFaceIndices: [], protectedEdgeIndices: [], approvedFreeEdgePairs: shell.pairs,
					boundsMm: { min: [x1, y1, z1], max: [x2, y2, z2] }, toleranceMm: 1e-7 }, { signal });
				await verifyStepIdentity(this.project, result.outputFile, result.outputSha256, signal);
				saved.sewnShell = { model: { id: `sewn-shell-${result.outputSha256}`, name: result.candidate.name, role: "candidate",
					file: result.outputFile, sha256: result.outputSha256 }, faces: result.candidate.faceCount, edges: result.candidate.edgeCount,
					volumeMm3: result.candidate.volumeMm3 };
				await commit();
				return;
			}
			if (action.kind === "cad-occt-inventory") {
				const report = await this.engine.inspectGeometry(source.file, { signal });
				saved.inventory = { count: report.bodyCount, complete: report.bodies.length === report.bodyCount && report.bodyCount <= HARD_LIMIT,
					overlapComplete: report.overlapCheck?.complete === true,
					bodies: report.bodies.slice(0, HARD_LIMIT).map((body, index) => ({ index, name: body.cadName })),
					problems: cadInspectionProblems(report) };
				await commit();
				return;
			}
			if (action.kind === "cad-occt-gaps") {
				const limit = action.maxGapMm;
				if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_PLANAR_GAP_MM || !saved.inventory?.complete || !this.engine.findGaps) {
					throw new Error(`Read the assembly inventory and enter a maximum planar gap greater than 0 and at most ${MAX_PLANAR_GAP_MM} mm.`);
				}
				const { gaps } = await this.engine.findGaps(source.file, limit, { signal });
				if (!Array.isArray(gaps) || gaps.some(gap => !Number.isFinite(gap.gapMm) || gap.gapMm <= 0 ||
					!Number.isFinite(gap.areaMm2) || gap.areaMm2 <= 0 || gap.centerMm?.length !== 3 || !gap.centerMm.every(Number.isFinite))) {
					throw new Error("The CAD runtime returned incomplete planar gap measurements.");
				}
				saved.gaps = { maxGapMm: limit, count: gaps.length, problems: gaps.slice(0, 24).map(gap => {
					const [x, y, z] = gap.centerMm;
					return { id: `occt-planar-${gap.id}`, message: `${gap.bodyA} ↔ ${gap.bodyB} · ${gap.gapMm} mm gap`,
						detail: `Facing planar area: ${gap.areaMm2} mm²${gap.blockedBy?.length ? " · occupied by " + gap.blockedBy.join(", ") : ""}.`,
						boundsMm: [x, x, y, y, z, z] as [number, number, number, number, number, number] };
				}) };
				await commit();
				return;
			}
			const bodyIndex = action.bodyIndex;
			if (!Number.isSafeInteger(bodyIndex) || !saved.inventory?.complete || !saved.inventory.bodies.some(row => row.index === bodyIndex)) {
				throw new Error("Read the current assembly inventory and choose a listed body.");
			}
			if (action.kind === "cad-occt-inspect") {
				if (!this.engine.diagnoseCadValidity) throw new Error("The local OCCT runtime is unavailable.");
				if (!Number.isFinite(action.smallFeatureMm) || action.smallFeatureMm <= 0 || action.smallFeatureMm > 10) {
					throw new Error("Enter a small-feature threshold greater than 0 and at most 10 mm.");
				}
				const receipt = await this.engine.diagnoseCadValidity({ file: source.file, sourceSha256: source.sha256,
					bodyIndices: [bodyIndex], includeDisplayFaces: true, smallFeatureMm: action.smallFeatureMm }, { signal });
				const [body] = receipt.bodies;
				if (receipt.source.sha256 !== source.sha256 || body?.bodyIndex !== bodyIndex || receipt.assemblyBodyCount !== saved.inventory.count) {
					throw new Error("OCCT returned evidence for a different source or body.");
				}
				const complete = receipt.coverage.complete && body.coverage.complete && body.identity === "geometry";
				saved.inspection = { evidenceId: receipt.evidenceId, bodyIndex, smallFeatureMm: action.smallFeatureMm, complete, kernelVersion: receipt.kernelVersion,
					standard: body.standard, exact: body.exact, message: body.policy.reason,
					canHeal: complete && body.policy.status === "pcurve_reprojection_possible" && !!this.engine.probeGeometry,
					nativeIdentity: body.identity, faceCount: body.faceCount, edgeCount: body.edgeCount,
					problems: [...cadValidityProblems(receipt, source.sha256, true), ...topologyProblems(body)] };
				saved.evidenceFile = receipt.evidenceFile;
				saved.evidenceHash = readCadEvidence(this.project, receipt.evidenceFile, PROBE_LIMITS.maxOutputBytes).hash;
				await commit();
				return;
			}
			await check();
			const chosen = saved.inspection;
			if (!chosen || chosen.evidenceId !== action.evidenceId || chosen.bodyIndex !== bodyIndex ||
				!saved.evidenceFile || !this.engine.probeGeometry) throw new Error("Inspect the selected body before proposing a bounded repair.");
			const evidence = readCadEvidence(this.project, saved.evidenceFile, PROBE_LIMITS.maxOutputBytes);
			if (evidence.hash !== saved.evidenceHash) throw new Error("The native CAD evidence changed. Inspect the selected body again.");
			const native = evidence.value as { evidenceId?: string; file?: string };
			const diagnosis = parseCadValidity(native);
			const detail = diagnosis.bodies.find(body => body.bodyIndex === bodyIndex);
			if (native.evidenceId !== action.evidenceId || native.file !== source.file || diagnosis.source.sha256 !== source.sha256 || detail?.identity !== "geometry") {
				throw new Error("The measured native occurrence is unavailable for protected healing.");
			}
			if (action.kind === "cad-occt-stage-healing" &&
				(!chosen.canHeal || !diagnosis.coverage.complete || detail.policy.status !== "pcurve_reprojection_possible")) {
				throw new Error("The measured evidence no longer supports bounded pcurve repair.");
			}
			const probe = await this.engine.probeGeometry({ file: source.file, bodyIndices: [bodyIndex] }, { signal });
			const body = probe.bodies.find(item => item.index === bodyIndex);
			await check();
			if (probe.source.sha256 !== source.sha256 || !body) throw new Error("The selected source instance could not be verified.");
			if (action.kind === "cad-occt-stage-protected") {
				if (!this.engine.createProtectedHealingCandidate) throw new Error("Protected OCCT healing is unavailable.");
				await this.cad.propose({ file: source.file, sourceSha256: source.sha256, strategy: "protected-healing", bodyIndex,
					method: action.method, selectedFaceIndices: action.faceIndices, protectedFaceIndices: [], protectedEdgeIndices: [],
					toleranceMm: action.toleranceMm, approvedFreeEdgePairs: action.edgePairs, boundsMm: repairBounds([body]),
					probeEvidenceId: probe.evidenceId, cadValidityEvidenceId: action.evidenceId,
					description: action.method === "sew" ? "Sew the selected coincident free edges of one occurrence within the original tolerances."
						: "Unify the selected adjacent planar faces. Verify original occupied space and face-group coverage." }, signal);
				return;
			}
			await this.cad.propose({ file: source.file, sourceSha256: source.sha256, strategy: "pcurve-reprojection",
				bodyIndex, probeEvidenceId: probe.evidenceId, cadValidityEvidenceId: action.evidenceId, boundsMm: repairBounds([body]),
				description: "Repair the diagnosed curve-on-surface representations within their original tolerances. Protect the source 3D curves, faces, occurrences and thermal bindings." }, signal);
		} finally { this.operation = undefined; }
	}
}
