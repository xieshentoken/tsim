/** Latest user view wins; cancelling a CAD preview never stops an agent or solver. */
export interface ViewTicket {
	signal: AbortSignal;
	current(): boolean;
	finish(): void;
}

export class ViewRequests {
	private version = 0;
	private count = 0;
	private model?: { controller: AbortController; done: Promise<void> };
	get active(): boolean { return this.count > 0; }

	begin(kind: "model" | "mesh" | "result", blocking = true): ViewTicket {
		this.model?.controller.abort();
		this.model = undefined;
		const version = ++this.version;
		const controller = new AbortController();
		let complete!: () => void;
		const done = new Promise<void>(resolve => { complete = resolve; });
		const model = kind === "model" ? { controller, done } : undefined;
		this.model = model;
		if (blocking) this.count++;
		let finished = false;
		return {
			signal: controller.signal,
			current: () => version === this.version && !controller.signal.aborted,
			finish: () => {
				if (finished) return;
				finished = true;
				if (blocking) this.count--;
				if (this.model === model) this.model = undefined;
				complete();
			},
		};
	}

	async cancelModel(): Promise<void> {
		const model = this.model;
		if (!model) return;
		this.model = undefined;
		++this.version;
		model.controller.abort();
		await model.done;
	}
}
