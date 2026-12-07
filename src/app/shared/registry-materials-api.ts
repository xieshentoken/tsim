import type { EngineerAssignment } from "./engineer-setup.ts";
import type { RegistryMaterialChoice, RegistryMaterialPreview, RegistryMaterialTarget, RegistrySettings, RegistrySettingsInput } from "./registry-materials.ts";

export interface RegistryMaterialsApi {
	settings(): Promise<RegistrySettings>;
	save(input: RegistrySettingsInput): Promise<RegistrySettings>;
	test(): Promise<void>;
	search(id: string, target: RegistryMaterialTarget, query: string): Promise<RegistryMaterialChoice[]>;
	preview(id: string, target: RegistryMaterialTarget, ref: string): Promise<RegistryMaterialPreview>;
	apply(id: string): Promise<EngineerAssignment>;
	cancel(id: string): Promise<void>;
}
