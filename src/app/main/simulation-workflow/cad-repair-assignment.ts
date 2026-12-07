import { Value } from "typebox/value";
import { CadGeometry, type SimulationSpec } from "../../../spec/schema.ts";
import type { CadRepairCandidate } from "../../../engine/cad/pcurve-repair.ts";
import { cadNameMatches, mapBodies } from "../../../engine/cad/plan.ts";
import { prepareRepairAssignments, type RepairSettingsReview } from "../../../engine/cad/repair-assignments.ts";
import type { InspectResult } from "../../../engine/cad/inspection-result.ts";

type Settings = Pick<SimulationSpec, "boundaries" | "heatSources" | "interfaces">;

export function draftCadSettings(draft: Record<string, unknown>): Settings {
	const records = <T>(list: unknown) => (Array.isArray(list) ? list.filter(item => !!item && typeof item === "object") : []) as T[];
	return {
		boundaries: records<Settings["boundaries"][number]>(draft.boundaries).filter(item => typeof item.id === "string" && !!item.where && typeof item.where === "object"),
		heatSources: records<Settings["heatSources"][number]>(draft.heatSources).filter(item => typeof item.id === "string"),
		interfaces: records<Settings["interfaces"][number]>(draft.interfaces).filter(item => Array.isArray(item.between) && item.between.length === 2),
	};
}

export function repairSettings(draft: Record<string, unknown>, names: string[]): RepairSettingsReview {
	const geometry = draft.geometry;
	const assignments = Value.Check(CadGeometry, geometry) ? geometry.bodies : [];
	const affected = new Set(names.flatMap(name => assignments.find(body => cadNameMatches(body.cadName, name))?.id ?? []));
	const { boundaries, heatSources, interfaces } = draftCadSettings(draft);
	return {
		status: "review_required_before_adoption",
		boundaries: boundaries.filter(item => !("body" in item.where) || affected.has(item.where.body)).map(item => item.id),
		heatSources: heatSources.filter(item => affected.has(item.body)).map(item => item.id),
		interfaces: interfaces.filter(item => item.between.some(id => affected.has(id))).map(item => item.between),
	};
}

export function adoptionAssignments(draft: Record<string, unknown>, sourceFile: string, candidate: CadRepairCandidate, inspection: InspectResult, earlier: CadRepairCandidate[] = []) {
	const geometry = draft.geometry;
	if (!Value.Check(CadGeometry, geometry) || geometry.format !== "step" || geometry.file !== sourceFile) {
		throw new Error("Set the source STEP and assign each source instance a material and role in the setup before adopting a repaired replacement.");
	}
	const settings = draftCadSettings(draft);
	if (candidate.schemaVersion === 3 || candidate.schemaVersion === 5) {
		const mesh = draft.mesh as Partial<SimulationSpec["mesh"]> | undefined;
		if ((candidate.schemaVersion === 3 && geometry.faceGroups?.length) || settings.interfaces.some(link => link.resistance?.kind === "faceContactResistance") ||
			mesh?.junctionRepairs?.length || mesh?.pairedReplacement || mesh?.cadBoundaryRefinement) {
			throw new Error("Face groups, per-face contacts or native CAD patches are bound to the original STEP. Verify their correspondence on the healed revision before adoption.");
		}
	}
	const source = { geometry, ...settings };
	const frozen = prepareRepairAssignments(source, candidate, earlier);
	if (inspection.overlapCheck?.complete !== true || inspection.overlaps.length || inspection.geometryIssues?.length) {
		throw new Error("The candidate needs a complete CAD inspection with no unresolved signed-volume or overlap findings.");
	}
	const next = structuredClone(geometry);
	next.file = candidate.outputFile;
	// Keep original selectors whenever they still resolve to the verified owners.
	// A renamed owner with one exact candidate name can carry its original region ID.
	for (const entry of next.bodies) {
		const names = [...new Set(frozen.cadAssignments.filter(row => row.bodyId === entry.id).map(row => row.candidateName))];
		if (names.length === 1 && !cadNameMatches(entry.cadName, names[0]) && !names[0].includes("*")) entry.cadName = names[0];
	}
	mapBodies(next, inspection, frozen.cadAssignments);
	for (const row of frozen.cadAssignments) {
		const owner = next.bodies.find(entry => cadNameMatches(entry.cadName, row.candidateName));
		if (owner?.id !== row.bodyId || owner.role !== row.role || owner.material !== row.material) {
			throw new Error(`Candidate instance '${row.candidateName}' cannot keep its original ownership with the current STEP selectors.`);
		}
	}
	return { ...frozen, geometry: next };
}
