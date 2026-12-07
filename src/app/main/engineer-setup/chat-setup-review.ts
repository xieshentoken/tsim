import { Value } from "typebox/value";
import { cadNameMatches } from "../../../engine/cad/plan.ts";
import type { GeometryReport } from "../../../engine/types.ts";
import { Body, Material, SolidMaterial } from "../../../spec/schema.ts";
import type { ChatSetupReview } from "../../shared/simulation-workflow.ts";
import type { SpecChange } from "../../../agent/project-state.ts";

export function draftStep(draft: Record<string, unknown>) {
	const geometry = draft.geometry as { kind?: unknown; format?: unknown; file?: unknown; bodies?: unknown } | undefined;
	return geometry?.kind === "cad" && geometry.format === "step" && typeof geometry.file === "string"
		? { file: geometry.file, bodies: Array.isArray(geometry.bodies) ? geometry.bodies : [] } : undefined;
}

/** The component table follows the same first-match rules as the native CAD mapper. */
export function chatSetupReview(draft: Record<string, unknown>, inspection?: GeometryReport): ChatSetupReview {
	const rules = draftStep(draft)?.bodies ?? [];
	const materials = draft.materials as Record<string, unknown> | undefined;
	const names = inspection?.bodies.map(body => body.cadName) ?? rules.filter(row => Value.Check(Body, row)).map(row => row.cadName);
	const components = names.map(cadName => {
		const rule = rules.find(row => typeof row?.cadName === "string" && cadNameMatches(row.cadName, cadName));
		if (!Value.Check(Body, rule)) return { cadName };
		const material = materials && Object.hasOwn(materials, rule.material) ? materials[rule.material] : undefined;
		return { cadName, role: rule.role, materialId: rule.material, material: Value.Check(Material, material) ? material : undefined };
	});
	return { draft, inspected: !!inspection && inspection.bodyCount === inspection.bodies.length, components };
}

export function materialReviewProblems(review: ChatSetupReview) {
	if (!review.inspected) return ["Run the read-only STEP inspection to obtain the complete component inventory."];
	const missing = review.components.filter(row =>
		row.role !== "ignore" && (!row.material || row.material.kind !== row.role));
	if (!missing.length) return [];
	const names = missing.slice(0, 8).map(row => row.cadName).join(", ");
	return [`Assign a compatible material or explicitly exclude these STEP components: ${names}${missing.length > 8 ? ` and ${missing.length - 8} more` : ""}.`];
}

export function nativeMaterialChanges(draft: Record<string, unknown>, inspection: GeometryReport, components: string[],
	materialPrefix: string, material: SolidMaterial): SpecChange[] {
	const bodies = draftStep(draft)?.bodies;
	if (!bodies?.length || !bodies.every(row => Value.Check(Body, row)) ||
		inspection.bodyCount !== inspection.bodies.length) throw new Error("Complete the native CAD body mapping before applying a material in chat.");
	const matches = inspection.bodies.map(body => bodies.findIndex(row => cadNameMatches(row.cadName, body.cadName)));
	const materials = draft.materials as Record<string, unknown>;
	const update = (path: string, value: unknown): SpecChange => ({ path, value, source: "user", rationale: "User-provided properties from /material." });
	return components.flatMap((name, i) => {
		const inspectedIndex = inspection.bodies.findIndex(body => body.cadName === name);
		const rule = matches[inspectedIndex];
		const body = rule === undefined ? undefined : bodies[rule];
		if (!body || body.role !== "solid" || inspection.bodies.filter(row => row.cadName === name).length !== 1 ||
			matches.filter(index => index === rule).length !== 1) {
			throw new Error(`'${name}' must resolve to one independent solid in the current native mapping. Refine the mapping in chat first.`);
		}
		const previous = materials?.[body.material];
		const id = `${materialPrefix}_${i + 1}`;
		return [update(`/materials/${id}`, Value.Check(SolidMaterial, previous) ? { ...previous, ...material } : material),
			update(`/geometry/bodies/${rule}/material`, id)];
	});
}
