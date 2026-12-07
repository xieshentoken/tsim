import { maxBrowserStepBytes } from "../../../collaboration/cad.ts";
import { Value } from "typebox/value";
import { cadContacts, type CadMapping } from "../../../collaboration/cad-mapping.ts";
import { cadEvidenceMatches } from "../../../collaboration/cad.ts";
import { browserStepOf } from "../../../collaboration/browser-step.ts";
import { copyBrowserStepSync } from "../../../collaboration/browser-step-file.ts";
import { cadAdoptionMesh, cadAdoptionMeshBudget } from "../../../collaboration/cad-baseline.ts";
import { CollaborationError, type CandidateResult, type FingerprintBasis } from "../../../collaboration/contracts.ts";
import type { Difference } from "../../../collaboration/validation/contracts.ts";
import { object } from "../../../collaboration/validation/targets.ts";
import { assertCadArtifact } from "../../../engine/cad/candidate-file.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { MeshPlan, Side } from "../../../engine/templates/blockmesh.ts";
import { LIBRARY } from "../../../spec/library.ts";
import { Assumption, Material, SolidMaterial, type SimulationSpec } from "../../../spec/schema.ts";
import { validateSpec } from "../../../spec/validate.ts";

type CadRevision = Extract<Difference, { kind: "cadRevision" }>;
type Draft = FingerprintBasis["draft"];
const pairKey = (a: string, b: string) => JSON.stringify([a, b].sort());
const faceKey = (body: string, side: Side) => JSON.stringify([body, side]);

function taskMaterials(draft: Draft) {
	return Object.entries(object(draft.materials) ?? {});
}

function availableMaterials(draft: Draft) {
	const task = new Map(taskMaterials(draft));
	return [...task, ...LIBRARY.filter(({ id }) => !task.has(id)).map(({ id, material }) => [id, material] as const)]
		.flatMap(([id, value]) => {
			if (!/^[a-z][a-zA-Z0-9_]{0,127}$/.test(id) || !Value.Check(SolidMaterial, value)) return [];
			if (value.conductivity.kind !== "isotropic" && value.conductivity.kind !== "isotropicTable") return [];
			return [{ id, material: value }];
		});
}

export function cadMappingOptions(draft: Draft): Array<{ id: string; name: string }> {
	return availableMaterials(draft).map(({ id, material }) => ({ id, name: material.name }));
}

/** Check immutable local bytes against the validated candidate and its original transfer path. */
export function assertCadRevisionArtifact(projectDir: string, candidate: CandidateResult, revision: CadRevision): void {
	const { proposal } = candidate;
	if (proposal.kind !== "cad" || !cadEvidenceMatches({ ...candidate, proposal }, revision)) throw new CollaborationError("VALIDATION_FAILED");
	// The browser path already streamed a complete STEP envelope and units before local CAD inspection.
	// The immutable inspection artifact must still match the exact bytes at adoption time.
	if (browserStepOf(candidate)) copyBrowserStepSync(projectStepFile(projectDir, revision.file, maxBrowserStepBytes), undefined, revision);
	else assertCadArtifact(projectDir, revision);
}

/** Check the saved STEP and retain only unambiguous boxes for this conduction workflow. */
export function checkCadRevision(projectDir: string, candidate: CandidateResult, revision: CadRevision): void {
	assertCadRevisionArtifact(projectDir, candidate, revision);
	const names = new Set<string>();
	for (const body of revision.bodies) {
		const size = body.maxMm.map((max, axis) => max - body.minMm[axis]);
		const boxVolume = size.reduce((product, length) => product * length, 1);
		if (!body.boxShaped || size.some(length => length <= 0) || !Number.isFinite(boxVolume) ||
			Math.abs(body.volumeMm3 - boxVolume) > boxVolume * 1e-7) {
			throw new Error(`'${body.cadName}' must be a rectangular solid for this CAD mapping.`);
		}
		if (!body.cadName.trim() || body.cadName.includes("*") || names.has(body.cadName)) {
			throw new Error(`Each solid needs a unique, exact STEP body name. Check '${body.cadName}'.`);
		}
		names.add(body.cadName);
	}
	cadContacts(revision.bodies);
}

/** Explicit user selections define the new associations. Previous run files and task material definitions remain available. */
export function adoptCadMapping(draft: Draft, revision: CadRevision, mapping: CadMapping): SimulationSpec {
	const assignments = new Map(mapping.bodies.map(({ cadName, materialId }) => [cadName, materialId]));
	if (assignments.size !== mapping.bodies.length || assignments.size !== revision.bodies.length) {
		throw new Error("Choose one material for every inspected STEP body.");
	}
	const options = new Map(availableMaterials(draft).map(({ id, material }) => [id, material]));
	const materials: SimulationSpec["materials"] = Object.fromEntries(taskMaterials(draft).map(([id, material]) => {
		if (!Value.Check(Material, material)) throw new Error(`Review the incomplete task material '${id}' before adopting the STEP revision.`);
		return [id, material];
	}));
	const bodies = revision.bodies.map(({ cadName }, index) => {
		const material = assignments.get(cadName);
		if (!material) throw new Error(`Choose a material for '${cadName}'.`);
		const selected = options.get(material);
		if (!selected) throw new Error(`Choose an available solid material with isotropic conductivity for '${cadName}'.`);
		materials[material] = selected;
		return { id: `solid${index + 1}`, role: "solid" as const, cadName, material };
	});
	const regions = new Map(bodies.map(body => [body.cadName, body.id]));
	const regionOf = (name: string) => {
		const id = regions.get(name);
		if (!id) throw new Error(`'${name}' is absent from this STEP revision.`);
		return id;
	};
	const contacts = cadContacts(revision.bodies);
	const touchingPairs = new Set(contacts.pairs.map(([a, b]) => pairKey(a, b)));
	const touchingFaces = new Set(contacts.faces.map(({ cadName, side }) => faceKey(cadName, side)));
	const mappedFaces = new Set<string>();
	const boundaries: SimulationSpec["boundaries"] = mapping.boundaries.map(({ cadName, side, temperatureC }, index) => {
		const key = faceKey(cadName, side);
		if (mappedFaces.has(key)) throw new Error(`Choose only one temperature for the ${side} face of '${cadName}'.`);
		if (touchingFaces.has(key)) throw new Error(`The ${side} face of '${cadName}' touches another solid. Select an outer face.`);
		mappedFaces.add(key);
		return { id: `temperature${index + 1}`, where: { kind: "bodyFace", body: regionOf(cadName), side }, condition: { kind: "fixedTemperature", temperatureC } };
	});
	if (new Set(mapping.heatSources.map(source => source.cadName)).size !== mapping.heatSources.length) {
		throw new Error("Enter at most one total heating power per solid.");
	}
	const heatSources = mapping.heatSources.map(({ cadName, powerW }, index) => ({ id: `source${index + 1}`, body: regionOf(cadName), powerW }));
	const interfaces: SimulationSpec["interfaces"] = mapping.interfaces.map(({ between: [a, b] }) => {
		if (!touchingPairs.delete(pairKey(a, b))) throw new Error(`'${a}' and '${b}' need a unique shared solid face for perfect contact.`);
		return { between: [regionOf(a), regionOf(b)], resistance: { kind: "perfectContact" } };
	});
	if (touchingPairs.size) throw new Error("Explicitly select perfect contact for every touching pair of solids.");
	const cooled = new Set(boundaries.flatMap(({ where }) => where.kind === "bodyFace" ? [where.body] : []));
	for (let previousSize = -1; cooled.size !== previousSize;) {
		previousSize = cooled.size;
		for (const { between: [a, b] } of interfaces) {
			if (cooled.has(a) || cooled.has(b)) { cooled.add(a); cooled.add(b); }
		}
	}
	if (cooled.size !== bodies.length) throw new Error("Every solid needs a fixed-temperature face or a path to one through the selected contacts.");
	const next: SimulationSpec = {
		schemaVersion: "0.1", title: typeof draft.title === "string" && draft.title.trim() ? draft.title : "STEP conduction",
		scale: "device", runtime: draft.runtime as SimulationSpec["runtime"],
		geometry: { kind: "cad", file: revision.file, format: "step", units: revision.units, unitsConfirmedByUser: false, bodies },
		materials, boundaries, heatSources, interfaces,
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: mapping.boundaries[0].temperatureC },
		mesh: cadAdoptionMesh(),
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [
			{ path: "/physics", source: "default", rationale: "Steady solid conduction. Outer faces without a fixed-temperature selection are insulated." },
			{ path: "/physics/initialTemperatureC", source: "default", rationale: "The first fixed temperature is the initial solver temperature." },
			cadAdoptionMeshBudget(),
		],
	};
	const previousAssumptions = Array.isArray(draft.assumptions) ? draft.assumptions : [];
	for (const value of previousAssumptions) {
		const note = object(value);
		if (typeof note?.path === "string" && note.path.startsWith("/materials/") && Value.Check(Assumption, value)) next.assumptions.push(value);
	}
	const issue = validateSpec(next).find(({ level }) => level === "error");
	if (issue) throw new Error(`Review the CAD setup at ${issue.path}: ${issue.message}`);
	return next;
}

/** Confirm the actual case plan resolved every approved mapping before a solver launch is recorded. */
export function assertCadPlan(spec: SimulationSpec, plan: MeshPlan): void {
	if (spec.geometry.kind !== "cad" || plan.regions.length !== spec.geometry.bodies.length ||
		!spec.geometry.bodies.every(body => plan.regions.some(region =>
			region.name === body.id && region.kind === "solid" && region.material === body.material && region.cells > 0))) {
		throw new Error("The generated case does not match the selected STEP bodies and materials.");
	}
	if (spec.boundaries.some(({ id, where }) => {
		const regions = plan.regions.filter(region => region.patches.includes(id));
		return where.kind !== "bodyFace" || regions.length !== 1 || regions[0].name !== where.body;
	})) {
		throw new Error("The generated case does not contain every selected fixed-temperature face.");
	}
	const contacts = new Set(plan.interfaces.map(([a, b]) => pairKey(a, b)));
	if (plan.interfaces.length !== spec.interfaces.length || contacts.size !== spec.interfaces.length ||
		spec.interfaces.some(({ between: [a, b] }) => !contacts.has(pairKey(a, b)))) {
		throw new Error("The generated case does not match the selected perfect contacts.");
	}
}
