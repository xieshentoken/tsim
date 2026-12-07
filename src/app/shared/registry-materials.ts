import { Type, type Static } from "typebox";
import type { SolidMaterial } from "../../spec/schema.ts";
import type { WorkflowScope } from "./simulation-workflow.ts";

export const registryCardRef = Type.String({ maxLength: 150, pattern: "^[a-z0-9][a-z0-9-]{0,63}/[a-z0-9][a-z0-9-]{0,63}@[1-9][0-9]*$" });
export const registryMaterialSource = Type.Object({
	origin: Type.String({ maxLength: 200 }),
	ref: registryCardRef,
	hash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	provenance: Type.String({ maxLength: 64 }),
	fetchedAt: Type.String({ maxLength: 32 }),
}, { additionalProperties: false });

export type RegistryMaterialSource = Static<typeof registryMaterialSource>;
export type RegistrySettings = { url: string; configured: boolean };
export type RegistrySettingsInput = { url: string; token?: string; disconnect?: boolean };
export type RegistryMaterialTarget = WorkflowScope & { revision: number; sha256: string; component: string };
export type RegistryMaterialChoice = { ref: string; name: string; provenance: string };
export type RegistryMaterialPreview = {
	material: SolidMaterial;
	source: RegistryMaterialSource;
	warnings: string[];
};

export const REGISTRY_CHANNELS = {
	settings: "thermal:registryMaterials:settings",
	save: "thermal:registryMaterials:save",
	test: "thermal:registryMaterials:test",
	search: "thermal:registryMaterials:search",
	preview: "thermal:registryMaterials:preview",
	apply: "thermal:registryMaterials:apply",
	cancel: "thermal:registryMaterials:cancel",
} as const;

export function componentMaterialQuery(cadName: string, knownName?: string): string {
	if (knownName?.trim()) return knownName.trim();
	// A delimited alloy/steel grade is a search hint. Generic part names are kept local.
	const part = cadName.split(/[\s_.]+/).find(token =>
		/^(?:AL-?)?(?:6061|6063|7075|5052|1050)(?:-T\d+)?$|^(?:SUS|SS)-?(?:304L?|316L?)$|^C(?:10100|10200|11000|110)$/i.test(token));
	return part?.replace(/^(?:AL|SUS|SS)-?/i, "") ?? "";
}
