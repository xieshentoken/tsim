import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { CadPreprocessingBinding, CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import { digestPattern, readNativeJson } from "./execution-store.ts";

const region = Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" });
const bodyIndex = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const ownership = Type.Object({
	schemaVersion: Type.Literal(1),
	contract: Type.Literal("two-solid-source-ownership"),
	status: Type.Literal("verified"),
	approximation: Type.Literal(false),
	source: Type.Object({ sha256: Type.String({ pattern: digestPattern.source }), preserved: Type.Literal(true) }),
	scope: Type.Object({
		bodyIndices: Type.Tuple([bodyIndex, bodyIndex]),
		regionNames: Type.Tuple([region, region]),
		overlapOwnerBodyIndex: bodyIndex,
	}),
});
const windowReceipt = /^[a-f0-9]{64}\/[a-f0-9-]{36}\/candidate\/ownership-result\.json$/;

export interface PairedRepairPlan {
	bodyIndices: [number, number];
	regionNames: [string, string];
	overlapOwnerBodyIndex: number;
	selections: Array<{ receiptFile: string; receiptSha256: string }>;
}

/** Only the active task's already reviewed finite ownership selections can seed a paired run. */
export function pairedCadRepairPlans(project: string, taskId: string, basis: CandidateBasis, issues: CadPreprocessingIssue[]) {
	const result = new Map<string, PairedRepairPlan>();
	const activeSelections = basis.spec.mesh.junctionRepairs ?? [];
	if (!activeSelections.length) return result;
	const prefix = `.thermal/simulation-workflow/${taskId}/local-interfaces/`;
	const groups = new Map<string, PairedRepairPlan>();
	for (const selection of activeSelections) {
		if (!selection.receiptFile.startsWith(prefix) || !windowReceipt.test(selection.receiptFile.slice(prefix.length))) continue;
		const path = join(project, selection.receiptFile);
		if (!existsSync(path)) continue;
		const entry = readNativeJson(path);
		if (entry.hash !== selection.receiptSha256 || !Value.Check(ownership, entry.value) || entry.value.source.sha256 !== basis.sourceSha256) continue;
		const scope = entry.value.scope;
		const owner = scope.bodyIndices.indexOf(scope.overlapOwnerBodyIndex);
		if (owner < 0 || new Set(scope.bodyIndices).size !== 2 || new Set(scope.regionNames).size !== 2) continue;
		const other = 1 - owner;
		const bodyIndices: [number, number] = [scope.bodyIndices[owner]!, scope.bodyIndices[other]!];
		const regionNames: [string, string] = [scope.regionNames[owner]!, scope.regionNames[other]!];
		const key = JSON.stringify([bodyIndices, regionNames]);
		const group = groups.get(key);
		if (group) group.selections.push(selection);
		else groups.set(key, { bodyIndices, regionNames, overlapOwnerBodyIndex: bodyIndices[0], selections: [selection] });
	}
	for (const issue of issues) {
		if (issue.kind !== "material-conflict" || issue.regions.length !== 2) continue;
		const matching = [...groups.values()].filter(group => issue.expectedMaterial === group.regionNames[0] &&
			group.regionNames.every(name => issue.regions.includes(name) && issue.actualMaterials?.includes(name)));
		if (matching.length === 1) result.set(issue.id, matching[0]!);
	}
	return result;
}

export function pairedMaterialLabels(basis: CandidateBasis, bindings: CadPreprocessingBinding[]) {
	const geometry = basis.spec.geometry;
	if (geometry.kind !== "cad") return bindings;
	return bindings.map(binding => {
		if (!binding.id.startsWith("region:")) return binding;
		const owner = geometry.bodies.find(body => body.id === binding.sourceRegion && body.role === "solid");
		const material = owner && basis.spec.materials[owner.material];
		return material ? { ...binding, label: `Material region · ${binding.sourceRegion} · ${material.name}` } : binding;
	});
}
