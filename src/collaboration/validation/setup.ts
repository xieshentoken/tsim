import { Value } from "typebox/value";
import { HeatSource } from "../../spec/schema.ts";
import type { FingerprintBasis, JsonValue, RequestSnapshot } from "../contracts.ts";
import type { Difference, Proposal, ValidationIssue } from "./contracts.ts";
import { checkConstants, draftConstants, entry, object, sameConstants, scopedTarget } from "./targets.ts";

type SetupProposal = Extract<Proposal, { kind: "setup" }>;
type SetupChange = SetupProposal["changes"][number];
type SharedSettings = RequestSnapshot["shared"]["settings"];

function idOf(change: SetupChange): string {
	switch (change.kind) {
		case "heatSourcePower": return change.heatSourceId;
		case "boundaryTemperature": return change.boundaryId;
		case "materialSlot": return change.slotId;
	}
}

function existingEntities(value: JsonValue | undefined, id: string): Record<string, JsonValue>[] {
	return Array.isArray(value) ? value.flatMap(item => {
		const record = object(item);
		return record?.id === id ? [record] : [];
	}) : [];
}

function mismatch(field: string, issues: ValidationIssue[], message: string): void {
	issues.push({ severity: "conflict", code: "BASELINE_MISMATCH", field, message });
}

function checkSlot(
	proposed: Extract<SetupChange, { kind: "materialSlot" }>, shared: SharedSettings, request: RequestSnapshot,
	basis: FingerprintBasis, field: string, issues: ValidationIssue[],
): Difference | undefined {
	const selected = scopedTarget(shared.filter((item): item is Extract<SetupChange, { kind: "materialSlot" }> => item.kind === "materialSlot" && item.slotId === proposed.slotId), field, issues, "shared");
	if (!selected) return;
	const current = entry(basis.draft.materials, proposed.slotId);
	const before = draftConstants(current);
	if (!before) {
		issues.push({
			severity: "conflict", code: "UNSUPPORTED_MATERIAL", field,
			message: "The existing draft slot must contain a solid with isotropic constant thermal properties.",
		});
		return;
	}

	const source = object(object(current)?.source);
	const beforeId = selected.materialId;
	if (beforeId !== proposed.slotId && (source?.kind !== "library" || source.libraryId !== beforeId)) {
		mismatch(field, issues, "The current draft slot does not match the material ID in the frozen shared settings.");
		return;
	}
	if (beforeId === proposed.materialId) {
		checkConstants(before, field, issues);
		return;
	}

	// IDs are visible only if the frozen snapshot selected them. The private basis is never a catalog for discovery.
	const named = request.shared.materials.filter(item => item.slotId === proposed.materialId);
	const sharedChoice = shared.some(item => item.kind === "materialSlot" && item.materialId === proposed.materialId);
	if (!named.length && !sharedChoice) {
		issues.push({ severity: "error", code: "NOT_SHARED", field: `${field}.materialId`, message: "Choose a material ID present in the frozen shared selection." });
		return;
	}
	const related = entry(basis.relatedMaterials, proposed.materialId);
	const referencedSlot = entry(basis.draft.materials, proposed.materialId);
	const after = draftConstants(related === undefined ? referencedSlot : related);
	if (!after) {
		issues.push({
			severity: "error", code: "UNSUPPORTED_MATERIAL", field: `${field}.materialId`,
			message: "The selected material must resolve to a solid with isotropic constant thermal properties in the supplied local basis.",
		});
		return;
	}
	const sameDraft = draftConstants(referencedSlot);
	if (named.length > 1 || (named[0] && !sameConstants(named[0], after)) ||
		(related !== undefined && referencedSlot !== undefined && (!sameDraft || !sameConstants(sameDraft, after)))) {
		mismatch(`${field}.materialId`, issues, "The selected material ID resolves to inconsistent constants in the frozen selection or local basis.");
		return;
	}
	const firstIssue = issues.length;
	checkConstants(after, `${field}.materialId`, issues);
	if (issues.slice(firstIssue).some(issue => issue.severity === "error")) return;
	return { kind: "materialSlot", slotId: proposed.slotId, before: beforeId, after: proposed.materialId };
}

export function checkSettings(
	request: RequestSnapshot, proposal: SetupProposal, basis: FingerprintBasis,
	issues: ValidationIssue[], changes: Difference[],
): void {
	const shared = request.shared.settings;
	const seen = new Set<string>();
	for (const [index, change] of proposal.changes.entries()) {
		const id = idOf(change);
		const key = `${change.kind}:${id}`;
		const field = `proposal.changes[${index}]`;
		if (seen.has(key)) {
			issues.push({ severity: "error", code: "DUPLICATE_TARGET", field, message: "Propose only one change per target and field." });
			continue;
		}
		seen.add(key);

		switch (change.kind) {
			case "heatSourcePower": {
				const selected = scopedTarget(shared.filter((item): item is Extract<SetupChange, { kind: "heatSourcePower" }> => item.kind === "heatSourcePower" && item.heatSourceId === id),
					`${field}.heatSourceId`, issues, "shared");
				if (!selected) break;
				const current = scopedTarget(existingEntities(basis.draft.heatSources, id), `${field}.heatSourceId`, issues, "draft");
				if (!current) break;
				if (current.powerW !== selected.powerW) {
					mismatch(`${field}.powerW`, issues, "The current heat source power does not match the frozen shared value.");
				} else if (!Value.Check(HeatSource.properties.powerW, change.powerW)) {
					issues.push({ severity: "error", code: "INVALID_POWER", field: `${field}.powerW`, message: "Heat source power must be positive and stated in W." });
				} else if (selected.powerW !== change.powerW) {
					changes.push({ kind: change.kind, heatSourceId: id, unit: "W", before: selected.powerW, after: change.powerW });
				}
				break;
			}
			case "boundaryTemperature": {
				const selected = scopedTarget(shared.filter((item): item is Extract<SetupChange, { kind: "boundaryTemperature" }> => item.kind === "boundaryTemperature" && item.boundaryId === id),
					`${field}.boundaryId`, issues, "shared");
				if (!selected) break;
				if (change.condition !== selected.condition) {
					issues.push({ severity: "error", code: "NOT_SHARED", field: `${field}.condition`, message: "Only the frozen inlet or fixed-temperature field may be edited." });
					break;
				}
				const current = scopedTarget(existingEntities(basis.draft.boundaries, id), `${field}.boundaryId`, issues, "draft");
				if (!current) break;
				const condition = object(current.condition);
				if (condition?.kind !== selected.condition || condition.temperatureC !== selected.temperatureC) {
					mismatch(`${field}.temperatureC`, issues, "The boundary condition or temperature does not match the frozen shared value.");
				} else if (change.temperatureC < -273.15) {
					issues.push({ severity: "error", code: "INVALID_TEMPERATURE", field: `${field}.temperatureC`, message: "Use °C at or above absolute zero." });
				} else if (selected.temperatureC !== change.temperatureC) {
					changes.push({
						kind: change.kind, boundaryId: id, condition: change.condition, unit: "°C",
						before: selected.temperatureC, after: change.temperatureC,
					});
				}
				break;
			}
			case "materialSlot": {
				const diff = checkSlot(change, shared, request, basis, field, issues);
				if (diff) changes.push(diff);
				break;
			}
		}
	}
}
