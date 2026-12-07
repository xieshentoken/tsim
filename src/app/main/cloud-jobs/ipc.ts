import { join } from "node:path";
import { app, dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { CLOUD_JOB_CHANNELS } from "../../shared/cloud-solve.ts";
import type { CloudJobApproval, CloudJobRequest } from "../../shared/cloud-job.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { colabSetupScript, saveCloudColabSetup } from "../cloud-colab-notebook.ts";
import type { AgentHost } from "../agent-host.ts";
import type { ColabTargetSettings } from "./target-settings.ts";

export function installCloudJobIpc(ipc: IpcMain, host: AgentHost, settings: ColabTargetSettings, activeWindow: () => BrowserWindow | undefined) {
	const checkedWindow = (event: IpcMainInvokeEvent) => {
		const window = activeWindow();
		if (!window || event.sender !== window.webContents || event.senderFrame?.parent !== null) {
			throw new Error("Open the cloud job from the ThermalSim window.");
		}
		return window;
	};
	ipc.handle(CLOUD_JOB_CHANNELS.saveSetup, async event => {
		const result = await dialog.showSaveDialog(checkedWindow(event), {
			title: "Save Colab OpenFOAM v2512 setup script",
			buttonLabel: "Save setup script",
			defaultPath: join(app.getPath("downloads"), "thermal-colab-setup.py"),
			filters: [{ name: "Python script", extensions: ["py"] }],
		});
		return result.canceled || !result.filePath ? undefined : saveCloudColabSetup(result.filePath);
	});
	const snapshot = (scope: WorkflowScope) => ({
		...host.cloudJobStatus(scope),
		configurationMessage: settings.problem,
		colabCliChosen: settings.hasCli,
		colabRuntime: settings.runtime(),
		colabPendingCreations: settings.pendingCreations(),
	});
	const chooseCli = (window: BrowserWindow, buttonLabel: string) => async () => {
		const selection = await dialog.showOpenDialog(window, {
			title: "Select the installed Google Colab CLI executable",
			buttonLabel,
			message: "Choose the absolute path returned by command -v colab in Terminal.",
			properties: ["openFile", "showHiddenFiles"],
		});
		return selection.canceled ? undefined : selection.filePaths[0];
	};
	const confirm = (window: BrowserWindow) => async (message: string, detail: string, button: string) => {
		const answer = await dialog.showMessageBox(window, {
			type: "warning", message, detail, buttons: ["Cancel", button], defaultId: 0, cancelId: 0, noLink: true,
		});
		return answer.response === 1;
	};
	const configure = (scope: WorkflowScope, operation: () => Promise<boolean>) =>
		host.configureCloudJobTarget(scope, async () => await operation() ? snapshot(scope) : undefined);
	ipc.handle(CLOUD_JOB_CHANNELS.status, (event, scope: WorkflowScope) => {
		checkedWindow(event);
		return snapshot(scope);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.connect, (event, scope: WorkflowScope, session: string) => {
		const window = checkedWindow(event);
		return configure(scope, () => settings.connect(session, chooseCli(window, "Connect existing runtime")));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.listColab, (event, scope: WorkflowScope, choose: unknown) => {
		const window = checkedWindow(event);
		if (typeof choose !== "boolean") throw new Error("Choose whether to use a new CLI executable.");
		return host.configureCloudJobTarget(scope, () => settings.list(choose ? chooseCli(window, "Use Colab CLI") : undefined));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.connectListed, (event, scope: WorkflowScope, choice: unknown) => {
		checkedWindow(event);
		return configure(scope, () => settings.connectListed(choice));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.createColab, (event, scope: WorkflowScope, request: unknown) => {
		const window = checkedWindow(event);
		return configure(scope, () => settings.create(request, confirm(window)));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.reconcileColab, (event, scope: WorkflowScope, session: unknown) => {
		checkedWindow(event);
		return configure(scope, () => settings.reconcile(session));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.checkColab, (event, scope: WorkflowScope, targetId: unknown) => {
		checkedWindow(event);
		return configure(scope, () => settings.check(targetId));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.installColabOpenFoam, (event, scope: WorkflowScope, targetId: unknown, observedAt: unknown) => {
		const window = checkedWindow(event);
		return configure(scope, () => settings.install(targetId, observedAt, confirm(window), colabSetupScript));
	});
	ipc.handle(CLOUD_JOB_CHANNELS.mpiRecommendation, (event, scope: WorkflowScope, targetId: string, attemptId: string) => {
		checkedWindow(event);
		return host.cloudMpiRecommendation(scope, targetId, attemptId);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.prepare, (event, scope: WorkflowScope, request: CloudJobRequest) => {
		checkedWindow(event);
		return host.prepareCloudJob(scope, request);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.approve, (event, scope: WorkflowScope, approval: CloudJobApproval) => {
		checkedWindow(event);
		return host.approveCloudJob(scope, approval);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.reconnect, (event, scope: WorkflowScope, jobId: string) => {
		checkedWindow(event);
		return host.reconnectCloudJob(scope, jobId);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.resume, (event, scope: WorkflowScope, jobId: string) => {
		checkedWindow(event);
		return host.resumeCloudJob(scope, jobId);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.cancel, (event, scope: WorkflowScope, jobId: string) => {
		checkedWindow(event);
		return host.cancelCloudJob(scope, jobId);
	});
	ipc.handle(CLOUD_JOB_CHANNELS.retrieve, (event, scope: WorkflowScope, jobId: string) => {
		checkedWindow(event);
		return host.retrieveCloudJob(scope, jobId);
	});
}
