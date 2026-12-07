import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import { ProjectState, type SpecChange } from "../../../agent/project-state.ts";
import { CollaborationError, type CandidateResult, type FingerprintBasis, type JsonValue } from "../../../collaboration/contracts.ts";
import { draftConstants, entry, object, sameConstants } from "../../../collaboration/validation/targets.ts";
import type { Difference } from "../../../collaboration/validation/contracts.ts";
import { SolidMaterial } from "../../../spec/schema.ts";

function locate(list: JsonValue | undefined, id: string) {
	const matches = (Array.isArray(list) ? list : []).flatMap((entry, index) => {
		const item = object(entry);
		return item?.id === id ? [{ item, index }] : [];
	});
	if (matches.length !== 1) throw new CollaborationError("REVISION_CONFLICT");
	return matches[0];
}

function solid(value: JsonValue | undefined) {
	if (!Value.Check(SolidMaterial, value) || value.conductivity.kind !== "isotropic") {
		throw new Error("Only solid materials with constant isotropic conductivity can be adopted.");
	}
	return value;
}

type LocalEdit = Omit<SpecChange, "source" | "rationale">;
type ThermalValues = NonNullable<ReturnType<typeof draftConstants>>;

function thermalEdits(path: string, before: ThermalValues, after: ThermalValues): LocalEdit[] {
	const edits: LocalEdit[] = [];
	if (before.conductivityWPerMK !== after.conductivityWPerMK) edits.push({ path: `${path}/conductivity/wPerMK`, value: after.conductivityWPerMK });
	if (before.densityKgPerM3 !== after.densityKgPerM3) edits.push({ path: `${path}/densityKgPerM3`, value: after.densityKgPerM3 });
	if (before.specificHeatJPerKgK !== after.specificHeatJPerKgK) edits.push({ path: `${path}/specificHeatJPerKgK`, value: after.specificHeatJPerKgK });
	return edits;
}

function materialChanges(change: Extract<Difference, { kind: "materialConstants" | "materialSlot" }>,
	basis: FingerprintBasis, resultId: string): LocalEdit[] {
	const path = `/materials/${change.slotId}`;
	const currentValue = entry(basis.draft.materials, change.slotId);
	const current = solid(currentValue);
	const before = draftConstants(currentValue)!;
	if (change.kind === "materialConstants") {
		if (!sameConstants(before, change.before)) throw new CollaborationError("REVISION_CONFLICT");
		const retainedSource = current.source.kind === "collaboration" ? current.source.retainedSource : current.source;
		return [
			...thermalEdits(path, before, change.after),
			{ path: `${path}/source`, value: {
				kind: "collaboration", resultId,
				...((current.mechanical !== undefined || current.emissivity !== undefined) && retainedSource ? { retainedSource } : {}),
			} },
		];
	}
	if (change.before !== change.slotId && (current.source.kind !== "library" || current.source.libraryId !== change.before)) {
		throw new CollaborationError("REVISION_CONFLICT");
	}
	const libraryMaterial = entry(basis.relatedMaterials, change.after);
	const taskMaterial = entry(basis.draft.materials, change.after);
	if (libraryMaterial !== undefined && taskMaterial !== undefined && !isDeepStrictEqual(libraryMaterial, taskMaterial)) {
		throw new Error("This material ID refers to different values in the task and the library. Share a distinct task material ID.");
	}
	const selectedValue = libraryMaterial ?? taskMaterial;
	const selected = solid(selectedValue);
	if (!isDeepStrictEqual(current.mechanical, selected.mechanical) || current.emissivity !== selected.emissivity) {
		throw new Error("This material replacement would change mechanical properties or emissivity. Apply thermal constants only, or edit the material in the task.");
	}
	return [
		...thermalEdits(path, before, draftConstants(selectedValue)!),
		...(current.name !== selected.name ? [{ path: `${path}/name`, value: selected.name }] : []),
		{ path: `${path}/source`, value: selected.source },
	];
}

function edits(difference: Difference, basis: FingerprintBasis, resultId: string): Omit<SpecChange, "source" | "rationale">[] {
	switch (difference.kind) {
		case "heatSourcePower": {
			const { item, index } = locate(basis.draft.heatSources, difference.heatSourceId);
			if (item.powerW !== difference.before) throw new CollaborationError("REVISION_CONFLICT");
			return [{ path: `/heatSources/${index}/powerW`, value: difference.after }];
		}
		case "boundaryTemperature": {
			const { item, index } = locate(basis.draft.boundaries, difference.boundaryId);
			const condition = object(item.condition);
			if (condition?.kind !== difference.condition || condition.temperatureC !== difference.before) throw new CollaborationError("REVISION_CONFLICT");
			return [{ path: `/boundaries/${index}/condition/temperatureC`, value: difference.after }];
		}
		case "materialConstants":
		case "materialSlot":
			return materialChanges(difference, basis, resultId);
		case "cadRevision":
			throw new CollaborationError("VALIDATION_FAILED");
	}
}

/** Apply only typed differences from the validator, preserving unrelated fields and assumptions. */
export function adoptedDraft(
	state: ProjectState, basis: FingerprintBasis, differences: readonly Difference[], candidate: CandidateResult,
): Record<string, unknown> {
	const next = new ProjectState(state.projectDir, "v2512");
	next.restoreDraft(basis.draft, state.caseDir);
	const before = new Set(next.issues().filter(issue => issue.level === "error").map(issue => JSON.stringify(issue)));
	const rationale = `ChatGPT candidate ${candidate.resultId} was adopted locally. Review the saved explanation, sources and assumptions before confirming the simulation spec.`;
	next.applyChanges(differences.flatMap(difference => edits(difference, basis, candidate.resultId).map(change => ({
		...change, source: "inferred" as const, rationale,
	}))));
	const introduced = next.issues().find(issue => issue.level === "error" && !before.has(JSON.stringify(issue)));
	if (introduced) throw new Error(`The adopted values introduce a specification error at ${introduced.path}. Review the candidate before adopting.`);
	return next.draft;
}
