import type { IpcMain } from "electron";
import { REGISTRY_CHANNELS, type RegistryMaterialPreview, type RegistryMaterialTarget, type RegistrySettingsInput } from "../../shared/registry-materials.ts";
import type { EngineerSetup } from "../engineer-setup/service.ts";
import type { RegistryMaterials } from "./client.ts";

interface Lookup {
	id: string;
	target: RegistryMaterialTarget;
	controller: AbortController;
	preview?: RegistryMaterialPreview;
}

export function installRegistryMaterialsIpc(ipc: Pick<IpcMain, "handle">, registry: RegistryMaterials, activeSetup: (target: RegistryMaterialTarget) => EngineerSetup) {
	let lookup: Lookup | undefined;
	function cancel(id?: string) {
		if (lookup && (id === undefined || lookup.id === id)) {
			lookup.controller.abort();
			lookup = undefined;
		}
	}
	function validateTarget(target: RegistryMaterialTarget) {
		if (!target || !Number.isSafeInteger(target.revision) || typeof target.component !== "string" ||
			!/^[a-z][a-zA-Z0-9_]{0,99}$/.test(target.component) || typeof target.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(target.sha256)) {
			throw new Error("Select a component from the current STEP.");
		}
		return activeSetup(target);
	}
	function assertActive(current: Lookup, setup: EngineerSetup) {
		if (lookup !== current || current.controller.signal.aborted || activeSetup(current.target) !== setup) {
			throw new Error("The Registry lookup no longer belongs to the active component.");
		}
	}
	async function withLookup<T>(id: string, target: RegistryMaterialTarget, read: (current: Lookup) => Promise<T>): Promise<T> {
		if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid Registry lookup.");
		const setup = validateTarget(target);
		cancel();
		const current: Lookup = { id, target, controller: new AbortController() };
		lookup = current;
		await setup.checkRegistryTarget(target);
		assertActive(current, setup);
		const result = await read(current);
		assertActive(current, setup);
		await setup.checkRegistryTarget(target);
		assertActive(current, setup);
		return result;
	}

	ipc.handle(REGISTRY_CHANNELS.settings, () => registry.settings());
	ipc.handle(REGISTRY_CHANNELS.save, (_event, settings: RegistrySettingsInput) => { cancel(); return registry.save(settings); });
	ipc.handle(REGISTRY_CHANNELS.test, () => registry.test());
	ipc.handle(REGISTRY_CHANNELS.search, (_event, id: string, target: RegistryMaterialTarget, query: string) =>
		withLookup(id, target, current => registry.search(query, current.controller.signal)));
	ipc.handle(REGISTRY_CHANNELS.preview, (_event, id: string, target: RegistryMaterialTarget, ref: string) =>
		withLookup(id, target, async current => {
			const preview = await registry.card(ref, current.controller.signal);
			current.preview = preview;
			return preview;
		}));
	ipc.handle(REGISTRY_CHANNELS.apply, async (_event, id: string) => {
		const current = lookup;
		if (!current?.preview || current.id !== id) throw new Error("Preview the Registry material again.");
		const setup = activeSetup(current.target);
		const result = await setup.applyRegistryMaterial(current.target, current.preview, () => assertActive(current, setup));
		cancel(id);
		return result;
	});
	ipc.handle(REGISTRY_CHANNELS.cancel, (_event, id: string) => { if (typeof id === "string") cancel(id); });
}
