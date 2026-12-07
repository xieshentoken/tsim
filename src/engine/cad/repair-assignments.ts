/** Freeze first-match ownership against the verified source inventory of a STEP revision. */
import type { CadGeometry, SimulationSpec } from "../../spec/schema.ts";
import type { CadRepairCandidate } from "./pcurve-repair.ts";
import { cadNameMatches } from "./plan.ts";

export interface FrozenCadAssignment {
	candidateIndex: number;
	candidateName: string;
	bodyId: string;
	role: CadGeometry["bodies"][number]["role"];
	material: string;
}

export interface RepairSettingsReview {
	status: "review_required_before_adoption";
	boundaries: string[];
	heatSources: string[];
	interfaces: Array<[string, string]>;
}

export function prepareRepairAssignments(
	spec: Pick<SimulationSpec, "boundaries" | "heatSources" | "interfaces"> & { geometry: CadGeometry },
	candidate: CadRepairCandidate,
	earlier: readonly CadRepairCandidate[] = [],
) {
	const bodies = spec.geometry.bodies;
	let prior: Map<number, FrozenCadAssignment> | undefined;
	const pairs = new Map<string, [string, string]>();
	const add = (a: string, b: string) => {
		if (a !== b) pairs.set(JSON.stringify([a, b].sort()), [a, b]);
	};
	for (const { between: [a, b] } of spec.interfaces) add(a, b);
	const affected = new Set<string>();
	for (const step of [...earlier, candidate]) {
		const assigned = new Map<number, FrozenCadAssignment>();
		if (prior && step.bodyMapping.length !== prior.size) throw new Error("The candidate lineage does not preserve the full instance inventory.");
		for (const row of step.bodyMapping) {
			const original = prior
				? prior.get(row.sourceIndex)
				: bodies.find(body => cadNameMatches(body.cadName, row.sourceName));
			if (!original) throw new Error(`Source instance '${row.sourceName}' has no material or role assignment in the setup.`);
			if ("candidateName" in original && original.candidateName !== row.sourceName) throw new Error("The candidate lineage does not preserve source instance names.");
			const bodyId = "bodyId" in original ? original.bodyId : original.id;
			assigned.set(row.sourceIndex, { candidateIndex: row.candidateIndex, candidateName: row.candidateName,
				bodyId, role: original.role, material: original.material });
		}
		if (new Set([...assigned.values()].map(row => row.bodyId)).size !== bodies.length) {
			throw new Error("Some setup entries have no source instance after applying the original first-match assignments.");
		}
		if (step.schemaVersion === 4) {
			for (const index of step.operation.bodyIndices) affected.add(assigned.get(index)!.bodyId);
			for (const { bodyIndices: [a, b] } of [
				...step.verification.contacts, ...step.verification.overlapWindows, ...step.verification.naturalInterfaces ?? [],
			]) {
				const first = assigned.get(a)!;
				const second = assigned.get(b)!;
				if (first.role !== "ignore" && second.role !== "ignore") add(first.bodyId, second.bodyId);
			}
		} else if (step.schemaVersion === 3 || step.schemaVersion === 5) {
			affected.add(assigned.get(step.operation.bodyIndex)!.bodyId);
		} else {
			const keep = assigned.get(step.operation.retainBodyIndex)!;
			const trim = assigned.get(step.operation.trimBodyIndex)!;
			if (keep.role === "ignore" || trim.role === "ignore" || keep.bodyId === trim.bodyId) {
				throw new Error("To verify the repaired interface, assign the retained and trimmed instances to two active regions.");
			}
			add(keep.bodyId, trim.bodyId);
			if (step.schemaVersion === 2) {
				for (const pair of step.verification.neighbourContacts) {
					const other = assigned.get(pair.sourceIndex)!;
					if (other.role !== "ignore") add(trim.bodyId, other.bodyId);
				}
			}
			affected.add(keep.bodyId);
			affected.add(trim.bodyId);
		}
		prior = new Map([...assigned.values()].map(row => [row.candidateIndex, row]));
	}
	return {
		cadAssignments: [...prior!.values()].sort((a, b) => a.candidateIndex - b.candidateIndex),
		expectedInterfaces: [...pairs.values()],
		affectedSettings: {
			status: "review_required_before_adoption",
			// Geometry-wide selectors need review because their resolved faces can change after repair.
			boundaries: spec.boundaries.filter(item => !("body" in item.where) || affected.has(item.where.body)).map(item => item.id),
			heatSources: spec.heatSources.filter(item => affected.has(item.body)).map(item => item.id),
			interfaces: spec.interfaces.filter(item => item.between.some(id => affected.has(id))).map(item => item.between),
		} satisfies RepairSettingsReview,
	};
}
