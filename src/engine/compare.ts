/**
 * Material comparisons: the confirmed spec with one material slot (e.g. the TIM, the cover insert,
 * the cold plate's alloy) filled with each candidate in turn. The baseline runs first, unchanged,
 * so every number is compared on the same mesh and setup.
 *
 * The finish decides emissivity more than the material does, so a candidate keeps the baseline's
 * emissivity; otherwise a black-painted copper cover would be compared with a bare aluminium one.
 */
import { bodiesOf } from "../spec/bodies.ts";
import type { SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import type { MaterialHit } from "../spec/user-library.ts";
import type { QuickResult, QuickValue } from "./quick.ts";
import type { VariantInput, VariantResult } from "./study.ts";

export interface MaterialComparison {
	variants: VariantInput[];
	/** Material name per variant (baseline first). */
	materials: string[];
	notes: string[];
}

export function materialVariants(spec: SimulationSpec, slot: string, candidates: MaterialHit[]): MaterialComparison {
	const current = spec.materials[slot];
	if (!current) throw new Error(`The spec has no material '${slot}'. Its materials: ${Object.keys(spec.materials).join(", ")}.`);
	if (current.kind !== "solid") throw new Error(`'${slot}' is a fluid; compare coolants with start_study (/materials/${slot}/preset).`);
	const parts = bodiesOf(spec.geometry).filter((b) => b.material === slot).map((b) => b.id);
	if (parts.length === 0) throw new Error(`No part is made of '${slot}'.`);
	if (candidates.length === 0) throw new Error("Give at least one candidate material.");
	const notes: string[] = [];
	const variants: VariantInput[] = [{ label: `baseline: ${current.name}`, changes: [] }];
	const materials = [current.name];
	const seen = new Set([current.name]);
	for (const c of candidates) {
		if (c.material.kind !== "solid") throw new Error(`${c.material.name} is a fluid and cannot replace solid '${slot}'. Use start_study to compare fluid slots.`);
		const m: SolidMaterial = structuredClone(c.material);
		if (current.emissivity !== undefined && m.emissivity !== current.emissivity) {
			m.emissivity = current.emissivity;
			if (spec.physics.radiation !== "none") notes.push(`${m.name} keeps the baseline's emissivity ${current.emissivity} (the surface finish, not the material, sets it).`);
		}
		if (spec.mechanics && !m.mechanical) throw new Error(`${m.name} has no mechanical properties (E, ν, CTE), which this warpage/stress setup needs. Add them to the library entry first.`);
		let label = m.name;
		for (let n = 2; seen.has(label); n++) label = `${m.name} (${n})`;
		seen.add(label);
		variants.push({ label, changes: [{ path: `/materials/${slot}`, value: m }] });
		materials.push(m.name);
	}
	notes.unshift(`The slot '${slot}' is used by ${parts.join(", ")}.`);
	return { variants, materials, notes };
}

/** A variant's hand-estimate headline for the study table. */
export function headline(e: QuickResult): VariantResult["estimate"] {
	if (!e.applicable) return undefined;
	const v: QuickValue = e.values[0];
	return { label: v.label, value: v.value, unit: v.unit, low: v.low, high: v.high };
}

/** The candidates ranked by their hand estimate, as text for the assistant and the confirmation. */
export function rankingText(cmp: MaterialComparison, estimates: Array<VariantResult["estimate"]>): string {
	const base = estimates[0];
	if (!base) return "No hand estimate for this geometry; the runs will rank them.";
	const rows = cmp.variants.map((v, i) => ({ label: v.label, e: estimates[i] }));
	const order = [rows[0], ...rows.slice(1).sort((a, b) => (a.e?.value ?? Infinity) - (b.e?.value ?? Infinity))];
	const f = (x: number) => String(Number(x.toPrecision(4)));
	return [
		`Hand estimate of the ${base.label} per material (range from the network's band):`,
		...order.map((r) =>
			r.e ? `- ${r.label}: ${f(r.e.value)} ${r.e.unit} (${f(r.e.low)}–${f(r.e.high)})${r === rows[0] ? "" : `, ${r.e.value - base.value >= 0 ? "+" : "−"}${f(Math.abs(r.e.value - base.value))} K against the baseline`}` : `- ${r.label}: no estimate`,
		),
		"Differences between candidates are more certain than the absolute values: the network's error is mostly the same for all.",
	].join("\n");
}
