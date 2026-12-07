import { app, clipboard, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { join } from "node:path";
import { collaborationChannels, type CollaborationApi } from "../../shared/collaboration.ts";
import { collaborationCoordinator, collaborationMessage, type LocalCadHost } from "./coordinator.ts";
import { chatGPTConnection } from "./connection.ts";
import { startConnectionChild } from "./connection-processes.ts";
import type { CollaborationHost } from "./host.ts";
import type { LocalContinuationHost } from "./continuation.ts";
import { remoteHandoffs } from "./remote.ts";
import { collaborationSession } from "./session.ts";
import { connectionActions } from "./connection-actions.ts";
import { confirmConnectionAction } from "./connection-dialog.ts";
import { browserJobState, browserStepHost } from "./browser-step.ts";
import { receiveBrowserStep } from "./browser-step-return.ts";
import { createOAuthVerifier } from "../../../integrations/chatgpt/oauth.ts";

type Handlers = {
	[K in keyof CollaborationApi]: (...args: Parameters<CollaborationApi[K]>) =>
		Awaited<ReturnType<CollaborationApi[K]>> | ReturnType<CollaborationApi[K]>;
};

export function installCollaborationIpc(homeRoot: string, host: CollaborationHost, continuation: LocalContinuationHost, window: () => BrowserWindow | undefined, engine: LocalCadHost["engine"], workerDir: string) {
	const filters = [{ name: "STEP model", extensions: ["step", "stp"] }];
	const coordinator = collaborationCoordinator(host, undefined, continuation, {
		engine,
		async pick() {
			const current = window();
			if (!current) throw new Error("Open the ThermalSim workbench before importing a STEP.");
			const result = await dialog.showOpenDialog(current, {
				title: "Import downloaded STEP", properties: ["openFile"], filters,
			});
			return result.canceled ? undefined : result.filePaths[0];
		},
		async save() {
			const current = window();
			if (!current) throw new Error("Open the ThermalSim workbench before saving a STEP.");
			const result = await dialog.showSaveDialog(current, {
				title: "Save original STEP for ChatGPT",
				defaultPath: join(app.getPath("downloads"), "thermalsim-original.step"), filters,
			});
			return result.canceled ? undefined : result.filePath;
		},
	});
	const browser = browserStepHost(host, binding => {
		const { status, shared } = transport.state();
		return status === "connected" && shared?.requestId === binding.requestId && shared.requestRevision === binding.requestRevision;
	});
	const transport: ReturnType<typeof chatGPTConnection> = chatGPTConnection({
		startChild: role => startConnectionChild(role, homeRoot, workerDir),
		authorize: createOAuthVerifier,
		grant: remoteHandoffs(host).grant,
		browserStep: receiveBrowserStep(browser),
		onClearShare: browser.revoke,
		onShare: browser.claim,
	});
	const session = collaborationSession(homeRoot, url => shell.openExternal(url), transport);
	const runConnectionAction = connectionActions(session);
	const handlers: Handlers = {
		overview: () => ({ ...coordinator.overview(), connection: session.state() }),
		connectionState: session.state,
		connectionCommand: action => runConnectionAction(action),
		browserStepPreview: browser.preview,
		browserStepState: (target, binding) => { const job = browser.state(target, binding); return job && browserJobState(job); },
		startBrowserStep: browser.start,
		cancelBrowserStep: browser.cancel,
		configure: session.configure,
		connect: session.connect,
		disconnect: session.disconnect,
		shareConnection: (target, binding, allowAutomaticStep) => { transport.share(target, binding, allowAutomaticStep); return session.state(); },
		clearConnectionShare: () => { transport.clearShare(); return session.state(); },
		openChatGPT: session.openChatGPT,
		preview: coordinator.preview,
		publishSavedDraft: coordinator.publishSavedDraft,
		publish: previewId => {
			const binding = coordinator.publish(previewId);
			if (binding.requestRevision > 1) transport.clearShare({
				requestId: binding.requestId, requestRevision: binding.requestRevision - 1,
			});
			return binding;
		},
		list: coordinator.list,
		details: coordinator.details,
		result: coordinator.result,
		validate: coordinator.validate,
		importCad: coordinator.importCad,
		importBrowserCadModel: coordinator.importBrowserCadModel,
		saveCadSource: coordinator.saveCadSource,
		reject: coordinator.reject,
		adopt: coordinator.adopt,
		adoptAndContinue: coordinator.adoptAndContinue,
		continueSimulation: coordinator.continueSimulation,
		revoke: (target, binding) => {
			coordinator.revoke(target, binding);
			transport.clearShare(binding);
		},
		copyInstructions: (target, binding) => {
			const shared = transport.state().shared;
			const automatic = shared?.requestId === binding.requestId && shared.requestRevision === binding.requestRevision && !!shared.autoStep;
			clipboard.writeText(coordinator.instructions(target, binding, automatic));
		},
	};
	for (const key of Object.keys(handlers) as (keyof Handlers)[]) {
		const invoke = handlers[key] as (...args: unknown[]) => unknown;
		ipcMain.handle(collaborationChannels[key], async (event, ...args) => {
			const contents = window()?.webContents;
			if (!contents || event.sender !== contents || !event.senderFrame || event.senderFrame.parent !== null) {
				throw new Error("Collaboration is available only in the ThermalSim workbench.");
			}
			try { return await invoke(...args); }
			catch (error) { throw new Error(collaborationMessage(error), { cause: error }); }
		});
	}
	return {
		runAgentConnectionAction: (action: Parameters<CollaborationApi["connectionCommand"]>[0], signal?: AbortSignal) =>
			runConnectionAction(action, signal, (selected, requestSignal) => confirmConnectionAction(window(), selected, requestSignal)),
		assertProjectCanChange() {
			if (browser.transferring() || coordinator.processingCad()) {
				throw new Error("Wait for the current ChatGPT STEP transfer or validation before switching projects.");
			}
		},
		async dispose() { await Promise.all([browser.dispose(), session.dispose()]); },
	};
}
