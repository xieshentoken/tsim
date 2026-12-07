import { app, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { join } from "node:path";
import { CAD_EXPORT_CHANNELS } from "../shared/cad-export.ts";
import type { WorkflowScope } from "../shared/simulation-workflow.ts";
import type { AgentHost } from "./agent-host.ts";

export function installCadExportIpc(host: AgentHost, window: () => BrowserWindow | undefined) {
	ipcMain.handle(CAD_EXPORT_CHANNELS.save, (_event, scope: WorkflowScope, request: unknown) => {
		const owner = window();
		if (!owner) throw new Error("Open the ThermalSim workbench before exporting CAD.");
		return host.exportCad(scope, request, {
			async choose({ name, extensions }) {
				const selected = await dialog.showSaveDialog(owner, {
					title: "Export CAD", buttonLabel: "Export",
					defaultPath: join(app.getPath("downloads"), name),
					filters: [{ name: extensions[0] === "brep" ? "Native BREP" : "STEP assembly", extensions }],
				});
				return selected.canceled ? undefined : selected.filePath;
			},
			async confirmEditingCopy() {
				const choice = await dialog.showMessageBox(owner, {
					type: "warning", message: "Save STEP for CAD editing?",
					detail: "The assembly passed standard readback. A repaired solid failed the exact geometry check. For precise editing, export the native BREP.",
					buttons: ["Cancel", "Save for CAD editing"], defaultId: 0, cancelId: 0,
				});
				return choice.response === 1;
			},
		});
	});
	ipcMain.handle(CAD_EXPORT_CHANNELS.cancel, (_event, scope: WorkflowScope) => host.cancelCadExport(scope));
	ipcMain.handle(CAD_EXPORT_CHANNELS.reveal, (_event, scope: WorkflowScope, id: string) => {
		shell.showItemInFolder(host.cadExportFile(scope, id));
	});
}
