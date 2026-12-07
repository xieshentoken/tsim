import { app, dialog, ipcMain, type BrowserWindow } from "electron";
import { CHECKPOINT_CHANNELS } from "../shared/review-grid-checkpoint.ts";
import type { AgentHost } from "./agent-host.ts";
import type { WorkflowScope } from "../shared/simulation-workflow.ts";

export function installReviewCheckpointIpc(host: AgentHost, window:()=>BrowserWindow) {
	ipcMain.handle(CHECKPOINT_CHANNELS.status, (_e,s:WorkflowScope,mesh?:string) => host.checkpointStatus(s,mesh));
	ipcMain.handle(CHECKPOINT_CHANNELS.continuous, (_e,scope:WorkflowScope,id:string) => host.checkpointContinuousSurface(scope,id));
	ipcMain.handle(CHECKPOINT_CHANNELS.open, (_e,s:WorkflowScope,id:string) => host.openCheckpoint(s,id));
	ipcMain.handle(CHECKPOINT_CHANNELS.destination, (_e,s:WorkflowScope,mesh?:string,reset?:boolean) =>
		host.checkpointDestination(s,mesh,reset === true,async path => {
			const r = await dialog.showOpenDialog(window(),{title:"Choose local Colab results folder",defaultPath:path,
				properties:["openDirectory","createDirectory"],buttonLabel:"Use this folder"});
			return r.canceled ? undefined : r.filePaths[0];
		}));
	ipcMain.handle(CHECKPOINT_CHANNELS.import, (_e,s:WorkflowScope,mesh:string) =>
		host.importCheckpoint(s,mesh,app.getPath("downloads"),async (kind,defaultPath) => {
			const title = kind === "grid" ? "Choose the original thermal-review-grid.zip" : "Choose returned Colab checkpoint";
			const r = await dialog.showOpenDialog(window(),{title,defaultPath,properties:["openFile"],
				buttonLabel:kind === "grid" ? "Use grid archive" : "Import checkpoint",filters:[{name:"ZIP archives",extensions:["zip"]}]});
			return r.canceled ? undefined : r.filePaths[0];
		}));
}
