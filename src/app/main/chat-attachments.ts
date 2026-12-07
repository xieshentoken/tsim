import { AttachmentStore } from "../../agent/attachments/store.ts";

/** Owns cancellation and task binding for attachments; file parsing lives outside Electron. */
export class ChatAttachments {
	private readonly context: () => { projectDir: string; taskId: string };
	private operation?: { controller: AbortController; done: Promise<unknown> };
	constructor(context: () => { projectDir: string; taskId: string }) { this.context = context; }
	get active(): boolean { return !!this.operation; }
	store(taskId: string): AttachmentStore {
		const current = this.context();
		if (typeof taskId !== "string" || taskId !== current.taskId) throw new Error("The task changed. Attach files again in the current task.");
		return new AttachmentStore(current.projectDir, taskId);
	}
	import(taskId: string, paths: string[]) {
		return this.run(taskId, (store, signal) => store.import(paths, signal));
	}
	prepare(taskId: string, ids: string[]) {
		return this.run(taskId, (store, signal) => store.prepare(ids, signal));
	}
	private async run<T>(taskId: string, read: (store: AttachmentStore, signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.operation) throw new Error("Wait for the current attachment operation to finish.");
		const store = this.store(taskId), controller = new AbortController();
		const done = read(store, controller.signal);
		this.operation = { controller, done };
		try { return await done; }
		finally { this.operation = undefined; }
	}
	async cancel(): Promise<void> {
		const operation = this.operation;
		if (!operation) return;
		operation.controller.abort(new Error("Attachment reading was cancelled. Completed files remain attached."));
		await operation.done.catch(() => undefined);
	}
}
