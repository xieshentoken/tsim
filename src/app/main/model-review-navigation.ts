import { createHash } from "node:crypto";
import type { ModelReviewStep } from "../shared/model-operation-review.ts";
import type { WorkflowAction } from "../shared/simulation-workflow.ts";

type Fingerprint = Record<ModelReviewStep, string>;
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
	return value ?? null;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

/** Keep five small hashes rather than retaining complete potentially private drafts for UI routing. */
export function modelReviewFingerprint(draft: Record<string, unknown>): Fingerprint {
	const { bodies, faceGroups, ...geometry } = object(draft.geometry);
	const { ports, ...fluid } = object(draft.fluidDomain);
	const boundaries = Array.isArray(draft.boundaries) ? draft.boundaries.map(value => {
		const row = object(value), condition = object(row.condition);
		return { id: row.id, where: row.where, kind: condition.kind, flow: condition.flow, gaugePressurePa: condition.gaugePressurePa };
	}) : draft.boundaries;
	return {
		inspection: hash(geometry),
		domains: hash({ bodies, materials: draft.materials, fluid, exteriorAir: draft.exteriorAir }),
		ports: hash({ ports, faceGroups, boundaries }),
		interfaces: hash(draft.interfaces),
		mesh: hash(draft.mesh),
	};
}

/** An earlier dependency is reviewed first when one operation changes several categories. */
export function changedModelReviewStep(before: Fingerprint, after: Fingerprint): ModelReviewStep | undefined {
	return (["inspection", "domains", "ports", "interfaces", "mesh"] as ModelReviewStep[]).find(step => before[step] !== after[step]);
}

export function nativeActionReviewStep(action: WorkflowAction): ModelReviewStep | undefined {
	if(action.kind==="local-interface-open")return ({junction:"inspection",contacts:"interfaces",refinement:"mesh"} as const)[action.operation];
	if (action.kind === "cad-adopt" || action.kind === "cad-occt-restore") return "domains";
	if (action.kind === "model-review-edit") return action.edit.kind === "region" ? "domains" : "ports";
	if (["prepare", "case-preparation-approve-mesh", "cad-prepare-mesh"].includes(action.kind)) return "mesh";
}
