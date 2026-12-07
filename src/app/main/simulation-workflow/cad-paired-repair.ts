import { existsSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import type { InterfacePreview } from "../../shared/interface-repair.ts";
import type { CadPreprocessingCandidate } from "../../shared/cad-preprocessing.ts";
import type { Home } from "../../../platform/home.ts";
import { freezePairedReplacement, readPairedReplacement, verifyPairedReplacement,
	type PairedReplacementResult, type PairedReplacementSelection } from "../../../engine/cad/paired-replacement.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { readNativeMeshFile } from "../../../engine/foam/poly-mesh-ascii.ts";
import type { PairedCadCandidateAdapter } from "./cad-preprocessing.ts";
import type { PairedRepairPlan } from "./cad-paired-repair-plan.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import { digestPattern, jsonHash, readNativeJson, sha256, writeWorkflowRecord } from "./execution-store.ts";

type State = ReturnType<PairedCadCandidateAdapter["state"]>;
type SavedRun = { version: 1; basis: string; run: State };
type ActiveRun = { id: string; controller: AbortController; done?: Promise<void> };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const basisKey = (basis: CandidateBasis) => jsonHash([basis.identity, basis.sourceSha256, basis.workflowSettingsSha256 ?? basis.spec]);
const interrupted: State = { status: "blocked", message: "The previous paired repair was interrupted. Generate a new candidate.", blockers: [], canPreview: false };

function repairEvidence(result: PairedReplacementResult) {
	const readback = result.checks.independentReadback;
	const coverage = result.checks.wholePairCoverage;
	const candidatePair = result.checks.candidatePair as { complete?: boolean } | undefined;
	const details = [`Verified input windows · ${result.patches.length}.`,
		`Independent native readback · ${readback?.exact ? `${readback.bodies} exact solids` : "incomplete"}.`,
		`Original pair coverage · ${coverage?.complete ? "complete" : "incomplete"}.`];
	if (candidatePair) details.push(`Replacement pair exclusivity · ${candidatePair.complete ? "verified" : "unresolved"}.`);
	if (coverage?.reason) details.push(coverage.reason);
	details.push(`Protected geometry · ${result.checks.protection?.passed ? "verified" : "unresolved"}.`);
	return details;
}

function nativeLocations(result: PairedReplacementResult): CadPreprocessingCandidate["nativeLocations"] {
	const candidatePair = result.checks.candidatePair as { alerts?: unknown } | undefined;
	const reports = [...(Array.isArray(candidatePair?.alerts) ? candidatePair.alerts : []), ...(result.checks.wholePairCoverage?.alerts ?? [])];
	const locations: NonNullable<CadPreprocessingCandidate["nativeLocations"]> = [];
	const seen = new Set<string>();
	for (const value of reports) {
		const alert = value as { code?: unknown; entities?: Array<{ boundsMm?: { min?: unknown; max?: unknown } }> } | undefined;
		if (typeof alert?.code !== "string" || !Array.isArray(alert.entities)) continue;
		for (const entity of alert.entities) {
			const { min, max } = entity?.boundsMm ?? {};
			if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3 ||
				![...min, ...max].every(Number.isFinite) || min.some((n, i) => n > max[i])) continue;
			const key = JSON.stringify([alert.code, min, max]);
			if (seen.has(key)) continue;
			seen.add(key);
			locations.push({ label: alert.code.replace("BOPAlgo_Alert", "").replace(/([a-z])([A-Z])/g, "$1 $2"),
				boundsMm: { min: min as [number, number, number], max: max as [number, number, number] } });
			if (locations.length === 24) return locations;
		}
	}
	return locations.length ? locations : undefined;
}

/** Task-owned background operation. The renderer only passes an issue or candidate ID. */
export class TaskPairedCadRepair implements PairedCadCandidateAdapter {
	private active?: ActiveRun;
	private readonly home: Home;
	private readonly project: string;
	private readonly taskId: string;
	private readonly worker?: string;
	constructor(home: Home, project: string, taskId: string, worker?: string) {
		if (!/^[A-Za-z0-9_-]{1,100}$/.test(taskId)) throw new Error("Invalid paired CAD task identity.");
		this.home = home;
		this.project = project;
		this.taskId = taskId;
		this.worker = worker;
	}
	private folder(basis: CandidateBasis, id: string, create = false) {
		if (!digestPattern.test(basis.identity) || !uuid.test(id)) throw new Error("Invalid paired CAD run identity.");
		const path = `.thermal/simulation-workflow/${this.taskId}/paired-cad/${basis.identity}/${id}`;
		return create ? projectGeometryDirectory(this.project, path) : join(this.project, path);
	}
	private relativeFile(file: string) { return relative(this.project, file).split(sep).join("/"); }
	state(basis: CandidateBasis, id: string): State {
		const file = join(this.folder(basis, id), "state.json");
		if (!existsSync(file)) return interrupted;
		const saved = readNativeJson(file).value as SavedRun;
		if (saved.version !== 1 || saved.basis !== basisKey(basis)) return interrupted;
		if (saved.run.status === "running" && this.active?.id !== id) return interrupted;
		return saved.run;
	}
	start(basis: CandidateBasis, id: string, plan: PairedRepairPlan) {
		if (this.active) throw new Error("A paired CAD repair is already running.");
		const folder = this.folder(basis, id, true);
		const key = basisKey(basis);
		const controller = new AbortController();
		const save = (run: State) => writeWorkflowRecord(join(folder, "state.json"), { version: 1, basis: key, run });
		save({ status: "running", message: "Reconstructing and independently checking both solids.", blockers: [], canPreview: false });
		const active: ActiveRun = { id, controller };
		this.active = active;
		active.done = freezePairedReplacement({ ...plan, home: this.home, project: this.project, folder, sourceFile: basis.sourceFile,
			sourceSha256: basis.sourceSha256, sourceFaceProtections: basis.spec.mesh.cadBoundaryRefinement?.sourceFaceProtections,
			volumeRelativeTolerance: basis.spec.mesh.cadBoundaryRefinement?.acceptance.volumeRelativeTolerance,
			geometryWorkerPath: this.worker, signal: controller.signal }).then(({ file, result }) => {
			controller.signal.throwIfAborted();
			if (file !== join(folder, "paired-candidate", "paired-result.json") || result.source.sha256 !== basis.sourceSha256 ||
				JSON.stringify(result.scope.bodyIndices) !== JSON.stringify(plan.bodyIndices) ||
				JSON.stringify(result.scope.regionNames) !== JSON.stringify(plan.regionNames) ||
				result.scope.overlapOwnerBodyIndex !== plan.overlapOwnerBodyIndex)
				throw new Error("Paired CAD returned a replacement for another source or solid pair.");
			const { hash } = readNativeJson(file);
			save({ status: result.canAdopt ? "review" : "blocked", canPreview: result.canPreview, blockers: result.blockers,
				message: result.canAdopt ? "Both replacement solids passed independent geometry checks." :
					"The paired repair still has unresolved geometry. Review the outstanding checks before replacing both solids.",
				details: repairEvidence(result), nativeLocations: nativeLocations(result),
				selection: { receiptFile: this.relativeFile(file), receiptSha256: hash } });
		}).catch(error => {
			const message = controller.signal.aborted ? "Paired repair cancelled." : error instanceof Error ? error.message : String(error);
			save({ status: "blocked", message, canPreview: false, blockers: controller.signal.aborted ? [] : [message] });
		}).catch(error => console.error("[paired CAD] Could not save repair evidence", error))
			.finally(() => { if (this.active?.id === id) this.active = undefined; });
	}
	cancel(id: string) {
		if (this.active?.id === id) this.active.controller.abort();
	}
	async close() {
		const active = this.active;
		active?.controller.abort();
		await active?.done;
	}
	selection(basis: CandidateBasis, id: string) {
		const run = this.state(basis, id);
		const selection = run.selection;
		const expected = this.relativeFile(join(this.folder(basis, id), "paired-candidate", "paired-result.json"));
		if (!selection || selection.receiptFile !== expected || !digestPattern.test(selection.receiptSha256))
			throw new Error("This run has no current paired CAD receipt.");
		return selection;
	}
	async verify(basis: CandidateBasis, id: string) {
		const selection = this.selection(basis, id);
		await verifyPairedReplacement(this.project, selection, basis.sourceSha256);
		return selection;
	}
	async preview(basis: CandidateBasis, id: string, signal: AbortSignal): Promise<InterfacePreview> {
		const selection: PairedReplacementSelection = this.selection(basis, id);
		const { parent, result } = await readPairedReplacement(this.project, selection, basis.sourceSha256, signal, false);
		if (!result.canPreview || !result.candidate.preview) throw new Error("There is no reimported paired CAD surface to preview.");
		const { path, sha256: expected } = result.candidate.preview;
		// A comparison holds two complete surfaces per version. Older receipts
		// use indented JSON, so allow their additional whitespace here.
		const bytes = await readNativeMeshFile(join(parent, basename(path)), 16 * 1024 * 1024, signal);
		if (sha256(bytes) !== expected) throw new Error("The paired preview changed after native readback.");
		return JSON.parse(bytes.toString("utf8")) as InterfacePreview;
	}
}
