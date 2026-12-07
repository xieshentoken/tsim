import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import type { Difference } from "../collaboration/validation/contracts.ts";
import type { CadRevision } from "../collaboration/cad.ts";
import { bodiesOf } from "../spec/bodies.ts";
import { Geometry, type SimulationSpec } from "../spec/schema.ts";
import type { ProjectState } from "./project-state.ts";

export type SimulationStage = "setup" | "choose_mesh" | "review_spec" | "estimate_resources" | "generate_case" | "mesh_case" | "run_solver" | "verify_results";

/** Set by the desktop for one explicit continuation turn on the original task. */
export interface SimulationContinuation {
	caseKey: string;
	fixedCadSetup?: boolean;
	cadRevision?: CadRevision;
	assertDraft(draft: Record<string, unknown>): void;
	onStage?(stage: SimulationStage): void;
	claimRun(caseDir: string, spec: SimulationSpec): void;
	onRunStarted(runId: string): void;
}

export interface ContinuationTurn {
	request: SimulationContinuation;
	claimed?: boolean;
	runId?: string;
	declined?: boolean;
	estimateHash?: string;
}

const setupTools = new Set(["update_spec", "choose_mesh", "review_spec", "estimate_resources", "generate_case", "mesh_case"]);
const resultTools = new Set(["verify_results", "compute_metrics", "show_view"]);
const taskTools = new Set(["get_spec", "lookup_material", "quick_estimate", "preflight_model", "diagnose_case"]);

function toolBlock(turn: ContinuationTurn, tool: string, input: Record<string, unknown>, state: ProjectState): string | undefined {
	if (setupTools.has(tool)) {
		if (turn.claimed) return "This handoff already dispatched its run. Use its saved run ID for results.";
		if (turn.declined) return "The user declined the current setup. Wait for their next instruction.";
		if (tool === "update_spec" && turn.request.fixedCadSetup) return "Keep the CAD setup selected in ThermalSim. Use choose_mesh for mesh settings.";
		if (tool === "review_spec" && !state.hasCurrentMeshChoice()) return "Choose a mesh in the workbench with choose_mesh before requesting setup approval.";
		return undefined;
	}
	if (tool === "run_solver" && input.action === "start") {
		if (turn.claimed) return "This handoff already dispatched its run. A second solver start is blocked.";
		if (turn.declined) return "The user declined the current setup. Wait for their next instruction.";
		if (!state.hasCurrentMeshChoice()) return "Choose and confirm a mesh in the workbench before starting the solver.";
		if (turn.estimateHash !== state.hash()) return "Run estimate_resources for this confirmed setup before starting the solver.";
		return undefined;
	}
	if (resultTools.has(tool) || (tool === "run_solver" && input.action === "status") || (tool === "diagnose_case" && input.runId !== undefined)) {
		return turn.runId && input.runId === turn.runId ? undefined : "Use the run ID dispatched by this handoff.";
	}
	if (taskTools.has(tool)) return undefined;
	if (tool === "inspect_geometry" || tool === "probe_geometry") {
		const geometry = state.draft.geometry;
		return Value.Check(Geometry, geometry) && geometry.kind === "cad" && input.file === geometry.file
			? undefined : "Only the current setup's CAD file is available during this handoff.";
	}
	return "This tool is unavailable while continuing a handoff. Use the existing single-run simulation tools.";
}

export function continuationBlock(turn: ContinuationTurn | undefined, tool: string, input: Record<string, unknown>, state: ProjectState): string | undefined {
	return turn && toolBlock(turn, tool, input, state);
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function byId(list: unknown, id: string): Record<string, unknown> | undefined {
	const matches = Array.isArray(list) ? list.map(record).filter(item => item?.id === id) : [];
	return matches.length === 1 ? matches[0] : undefined;
}

/** Permit completing the setup while retaining the adopted entities, values and provenance. */
export function createContinuationDraftGuard(adoptedDraft: Record<string, unknown>, differences: readonly Difference[]): SimulationContinuation["assertDraft"] {
	if (differences.some(change => change.kind === "cadRevision")) {
		const expected = structuredClone(cadPhysicalSetup(adoptedDraft));
		return draft => {
			if (!isDeepStrictEqual(cadPhysicalSetup(draft), expected)) {
				throw new Error("Keep the adopted STEP file and the CAD setup selected in ThermalSim unchanged.");
			}
		};
	}
	const protectedFields = differences.map(change => {
		if (change.kind === "cadRevision") throw new Error("The CAD revision must be continued on its own.");
		if (change.kind === "heatSourcePower") return {
			label: `heat source ${change.heatSourceId}`,
			read: (draft: Record<string, unknown>) => {
				const source = byId(draft.heatSources, change.heatSourceId);
				return source?.powerW === change.after ? source : undefined;
			},
		};
		if (change.kind === "boundaryTemperature") return {
			label: `boundary ${change.boundaryId}`,
			read: (draft: Record<string, unknown>) => {
				const boundary = byId(draft.boundaries, change.boundaryId);
				const condition = record(boundary?.condition);
				if (!boundary || condition?.kind !== change.condition || condition.temperatureC !== change.after) return undefined;
				// A second boundary can otherwise replace the same parametric face in the templates.
				const selectors = (draft.boundaries as unknown[]).map(record).filter(item => isDeepStrictEqual(item?.where, boundary.where));
				return selectors.length === 1 ? boundary : undefined;
			},
		};
		const slot = change.slotId;
		const read = (draft: Record<string, unknown>) => {
			const materials = record(draft.materials);
			if (!materials || !Object.hasOwn(materials, slot)) return undefined;
			const material = record(materials[slot]);
			if (change.kind === "materialConstants" &&
				(record(material?.conductivity)?.wPerMK !== change.after.conductivityWPerMK ||
					material?.densityKgPerM3 !== change.after.densityKgPerM3 ||
					material.specificHeatJPerKgK !== change.after.specificHeatJPerKgK)) return undefined;
			return material;
		};
		return { label: `material ${slot}`, read, slot };
	}).map(({ label, read, slot }) => {
		const value = read(adoptedDraft);
		if (value === undefined) throw new Error(`The adopted ${label} is missing or ambiguous.`);
		const geometry = adoptedDraft.geometry;
		const bodies = slot && Value.Check(Geometry, geometry) ? bodiesOf(geometry).filter(body => body.material === slot) : [];
		return { label, read, expected: structuredClone(value), bodies };
	});
	return draft => {
		for (const { label, read, expected, bodies } of protectedFields) {
			if (!isDeepStrictEqual(read(draft), expected)) throw new Error(`Keep the adopted ${label} unchanged while continuing this handoff.`);
			if (bodies.length) {
				const geometry = draft.geometry;
				const current = Value.Check(Geometry, geometry) ? bodiesOf(geometry) : [];
				if (!bodies.every(body => current.some(item => isDeepStrictEqual(item, body)))) {
					throw new Error(`Keep the original body assignments for the adopted ${label}.`);
				}
			}
		}
	};
}

function cadPhysicalSetup(draft: Record<string, unknown>): Record<string, unknown> {
	const { mesh: _mesh, execution: _execution, assumptions, ...setup } = draft;
	return { ...setup, assumptions: Array.isArray(assumptions) ? assumptions.filter(value => {
		const path = record(value)?.path;
		return typeof path !== "string" || !/^\/(?:mesh|execution)(?:\/|$)/.test(path);
	}) : assumptions };
}
