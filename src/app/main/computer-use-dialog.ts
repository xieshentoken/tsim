import { dialog, type BrowserWindow } from "electron";

/** Adapt the extension's setup choices to Electron; Stop closes the native sheet. */
export async function computerUseSelection(window: BrowserWindow | undefined, title: string, options: string[], signal?: AbortSignal): Promise<string | undefined> {
	if (!window || window.isDestroyed()) throw new Error("Open the application window to set up desktop control.");
	signal?.throwIfAborted();
	if (!options.length || options.length > 8) throw new Error("Desktop control returned an invalid setup choice list.");
	const buttons = [...options, "Cancel"];
	const { response } = await dialog.showMessageBox(window, {
		title: "ThermalSim desktop control", message: "Desktop control setup", detail: title,
		type: "info", buttons, cancelId: options.length, defaultId: options.length,
		noLink: true, signal,
	});
	if (signal?.aborted) return undefined;
	return options[response];
}
