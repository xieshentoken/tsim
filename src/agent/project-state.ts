/**
 * Per-project state shared by the agent tools and the run gates.
 *
 * The key rule: the case is generated, meshed and run only from a spec the
 * user has confirmed. Any later edit changes the hash and closes the gates again.
 */
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { guardCadCandidateSelection } from "../engine/cad/repair-path.ts";
import { Value } from "typebox/value";
import { SimulationSpec, type Assumption } from "../spec/schema.ts";
import { validateSpec, type SpecIssue } from "../spec/validate.ts";
import type { ResourceEstimate, RunState, VerificationCheck } from "../engine/types.ts";
import type { FailureEvidence } from "../engine/preflight.ts";

export interface SpecChange {
	path: string;
	/** undefined removes the entry */
	value?: unknown;
	source: "user" | "default" | "inferred";
	rationale: string;
}

export class ProjectState {
	readonly projectDir: string;
	draft: Record<string, unknown>;
	caseDir?: string;
	private confirmedHash?: string;
	private caseHash?: string;
	private meshedHash?: string;
	/** The last mesh attempt for this spec failed checkMesh: why, so the gate can say so. */
	private meshFailure?: { hash: string; problems: string[] };
	private estimate?: { hash: string; result: ResourceEstimate };
	private meshChoice?: string;
	private diagnosticFailure?: Omit<FailureEvidence, "current">;

	constructor(projectDir: string, runtimeVersion: string) {
		this.projectDir = projectDir;
		this.draft = {
			schemaVersion: "0.1",
			runtime: { distribution: "esi", version: runtimeVersion },
			materials: {},
			heatSources: [],
			boundaries: [],
			interfaces: [],
			assumptions: [],
		};
	}

	/** Restore settings only. Approval, mesh and resource gates must be checked again. */
	restoreDraft(draft: Record<string, unknown>, caseDir?: string): void {
		if (!draft || typeof draft !== "object" || Array.isArray(draft) || !Array.isArray(draft.assumptions)) throw new Error("Invalid saved task settings.");
		if (caseDir && !resolve(this.projectDir, caseDir).startsWith(resolve(this.projectDir) + sep)) throw new Error("Saved case is outside this project.");
		this.draft = structuredClone(draft);
		this.caseDir = caseDir ? resolve(this.projectDir, caseDir) : undefined;
		this.confirmedHash = this.caseHash = this.meshedHash = this.meshChoice = undefined;
		this.meshFailure = this.estimate = undefined;
		this.diagnosticFailure = undefined;
	}

	hash(): string {
		return createHash("sha256").update(JSON.stringify(this.draft)).digest("hex");
	}

	issues(): SpecIssue[] {
		return validateSpec(this.draft);
	}

	/** The spec, if it passes schema validation. */
	spec(): SimulationSpec | undefined {
		return Value.Check(SimulationSpec, this.draft) ? this.draft : undefined;
	}

	/** Applies all changes or none. Keeps the assumption list in sync with each value's source. */
	applyChanges(changes: SpecChange[], check?: (next: Record<string, unknown>) => void): void {
		const next = structuredClone(this.draft);
		for (const c of changes) {
			if (c.path === "" || c.path === "/" || c.path.startsWith("/assumptions") || c.path.startsWith("/runtime")) {
				throw new Error(`'${c.path}' is managed by the app and cannot be edited.`);
			}
			if (c.value === undefined) Value.Pointer.Delete(next, c.path);
			else Value.Pointer.Set(next, c.path, c.value);

			const assumptions = (next.assumptions as Assumption[]).filter(
				(a) => a.path !== c.path && !a.path.startsWith(`${c.path}/`),
			);
			if (c.value !== undefined && c.source !== "user") {
				assumptions.push({ path: c.path, source: c.source, rationale: c.rationale });
			}
			next.assumptions = assumptions;
		}
		guardCadCandidateSelection(this.draft, next);
		check?.(next);
		this.draft = next;
	}

	/**
	 * What the user's mesh choice depends on: the geometry, the coolant cavity (not its ports, so
	 * moving a port keeps the choice), the mesh settings and the processes.
	 */
	meshSignature(): string {
		const d = this.draft as { geometry?: unknown; fluidDomain?: { ports?: unknown }; exteriorAir?: unknown; mesh?: unknown; execution?: unknown };
		const { ports: _ports, ...cavity } = d.fluidDomain ?? {};
		return JSON.stringify([d.geometry, cavity, d.mesh, d.execution, ...(d.exteriorAir === undefined ? [] : [d.exteriorAir])]);
	}

	markMeshChosen(): void {
		this.meshChoice = this.meshSignature();
	}

	hasCurrentMeshChoice(): boolean {
		return this.meshChoice === this.meshSignature();
	}

	markConfirmed(): void {
		this.confirmedHash = this.hash();
	}

	/** The user confirmed exactly the current spec (read-only view of the gate, for the stage display). */
	isConfirmed(): boolean {
		return this.confirmedHash === this.hash();
	}

	/** A mesh passed checkMesh for exactly the current spec. */
	isMeshed(): boolean {
		return this.meshedHash === this.hash();
	}

	/** The current spec's last checkMesh refusal, if any. */
	currentMeshFailure(): string[] | undefined {
		return this.meshFailure?.hash === this.hash() ? this.meshFailure.problems : undefined;
	}

	/** The latest run started through the agent's solver tool, with its checks once read. */
	lastRun?: { runId: string; state: RunState; specHash: string; checks?: Array<Pick<VerificationCheck, "name" | "status">> };

	noteRun(runId: string, state: RunState): void {
		const same = this.lastRun?.runId === runId;
		this.lastRun = { runId, state, specHash: same ? this.lastRun!.specHash : this.hash(), ...(same && this.lastRun!.checks ? { checks: this.lastRun!.checks } : {}) };
	}

	noteChecks(runId: string, checks: Array<Pick<VerificationCheck, "name" | "status">>): void {
		if (this.lastRun?.runId === runId) this.lastRun.checks = checks.map(({ name, status }) => ({ name, status }));
	}

	markCaseGenerated(caseDir: string): void {
		this.caseDir = caseDir;
		this.caseHash = this.hash();
		this.meshedHash = undefined;
		this.meshFailure = undefined;
	}

	beginCaseGeneration(): void {
		this.caseHash = this.meshedHash = undefined;
	}

	beginMesh(): void {
		this.meshedHash = undefined;
	}

	markMeshed(): void {
		this.meshedHash = this.hash();
		this.meshFailure = undefined;
		this.clearFailure("checkMesh");
		this.meshFailure = undefined;
	}

	/** checkMesh refused the mesh: remember why, so run_solver can say it instead of "mesh missing". */
	markMeshFailed(problems: string[]): void {
		this.meshedHash = undefined;
		this.meshFailure = { hash: this.hash(), problems };
		this.recordFailure("checkMesh", problems.join("; ") || "Mesh quality checks failed without details.");
	}

	recordFailure(stage: string, message: string): void {
		this.diagnosticFailure = { stage, message, specHash: this.hash() };
	}

	failureEvidence(): FailureEvidence | undefined {
		return this.diagnosticFailure && { ...this.diagnosticFailure, current: this.diagnosticFailure.specHash === this.hash() };
	}

	clearFailure(stage: string): void {
		if (this.diagnosticFailure?.stage === stage) this.diagnosticFailure = undefined;
	}

	recordEstimate(result: ResourceEstimate): void {
		this.estimate = { hash: this.hash(), result };
		if (!result.fitsBudget || result.conflicts.length) this.recordFailure("resource estimate", `${!result.fitsBudget ? `Resource budget: ${result.memoryGB} GB solver memory for ${result.cells} cells exceeds a configured limit. ` : ""}${result.conflicts.join("; ")}`);
		else this.clearFailure("resource estimate");
	}

	/**
	 * Why a tool may not run right now, in words the model can act on.
	 * undefined means the call may proceed.
	 */
	gate(toolName: string, input: Record<string, unknown>): string | undefined {
		const current = this.hash();
		const confirmed = this.confirmedHash === current;
		switch (toolName) {
			case "review_spec": {
				const g = this.draft.geometry as { kind?: string } | undefined;
				if (g?.kind === "cad" && !this.hasCurrentMeshChoice()) {
					return "The user has not chosen the mesh for this geometry and these settings. Call choose_mesh first.";
				}
				return undefined;
			}
			case "generate_case":
			case "start_study":
			case "optimize":
				return confirmed ? undefined : "The user has not confirmed the current spec. Call review_spec first.";
			case "compare_materials":
				// A ranking by hand estimate needs no confirmation; running the variants does.
				return input.run === false || confirmed ? undefined : "Running a comparison needs the user's confirmed spec: call review_spec first, or call compare_materials with run false for a hand-estimate ranking.";
			case "mesh_case":
				return this.caseHash === current ? undefined : "The case is missing or older than the spec. Call generate_case first.";
			case "run_solver": {
				if (input.action !== "start") return undefined;
				if (this.meshedHash !== current) {
					// A mesh that exists but failed checkMesh is not a missing mesh: say what is wrong.
					const failed = this.meshFailure;
					if (failed && failed.hash === current) {
						const detail = failed.problems.length > 0 ? failed.problems.slice(0, 3).join("; ") : "no details reported";
						return `The mesh for this spec failed checkMesh: ${detail}. Call diagnose_case, locate the affected cells/geometry and explain a targeted change before retrying. Keep mesh quality gates enabled.`;
					}
					return "The mesh is missing or older than the spec. Call mesh_case first.";
				}
				const est = this.estimate;
				if (!est || est.hash !== current) return "No resource estimate for this spec. Call estimate_resources first.";
				if (!est.result.fitsBudget) return "The estimate exceeds this computer's memory budget or the spec's maxCells. Call preflight_model with includeResources true and explain alternatives and their physical assumptions; do not silently shrink the domain or remove fluid physics.";
				if (est.result.conflicts.length > 0) return `Resolve these first: ${est.result.conflicts.join("; ")}`;
				return undefined;
			}
			case "inspect_geometry":
				return inside(this.projectDir, input.file) ? undefined : "Only files inside the project folder can be opened.";
			default:
				return undefined;
		}
	}
}

function inside(dir: string, relative: unknown): boolean {
	return typeof relative === "string" && resolve(dir, relative).startsWith(resolve(dir) + sep);
}
