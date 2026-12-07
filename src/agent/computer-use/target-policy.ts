import { isRecord } from "./protocol.ts";

type Target = { pid: number } | { browser: true };

/** Reject observations and actions whose recorded target is the host application's PID. */
export class ComputerUseTargetPolicy {
	private readonly roots = new Map<string, Target>();
	private readonly states = new Map<string, Target>();
	private readonly forbidden: Set<number>;

	constructor(forbiddenPids: readonly number[] = []) {
		this.forbidden = new Set(forbiddenPids.filter(pid => Number.isSafeInteger(pid) && pid > 0));
	}

	private check(target: Target | undefined): void {
		if (target && "pid" in target && this.forbidden.has(target.pid)) throw new Error("Desktop tools cannot observe or operate ThermalSim itself. Use the simulation tools and the user's review controls.");
	}

	before(tool: string, args: unknown): void {
		if (!isRecord(args)) return;
		if (typeof args.root === "string") this.check(this.roots.get(args.root));
		if (typeof args.stateId === "string") this.check(this.states.get(args.stateId));
		if (["act_ui", "navigate_browser", "evaluate_browser"].includes(tool) && (typeof args.stateId !== "string" || !this.states.has(args.stateId))) {
			throw new Error("Observe the target in this computer-use session before operating it.");
		}
	}

	after(tool: string, args: unknown, result: unknown): void {
		if (!isRecord(result) || !isRecord(result.details)) return;
		const details = result.details;
		if (tool === "find_roots" && Array.isArray(details.windows)) {
			for (const window of details.windows) {
				if (!isRecord(window) || typeof window.windowRef !== "string") continue;
				if (Number.isSafeInteger(window.pid) && Number(window.pid) > 0) this.roots.set(window.windowRef, { pid: Number(window.pid) });
				else if (window.kind === "browser_page") this.roots.set(window.windowRef, { browser: true });
			}
			return;
		}
		const source = isRecord(args) && typeof args.stateId === "string" ? this.states.get(args.stateId) : undefined;
		let target = source;
		if (isRecord(details.target) && Number.isSafeInteger(details.target.pid) && Number(details.target.pid) > 0) target = { pid: Number(details.target.pid) };
		else if (details.kind === "browser_page") target = { browser: true };
		const stateId = isRecord(details.capture) && typeof details.capture.stateId === "string" ? details.capture.stateId : details.stateId;
		if (typeof stateId === "string" && target) this.states.set(stateId, target);
		if (isRecord(details.root) && typeof details.root.ref === "string" && target) this.roots.set(details.root.ref, target);
		this.check(target);
	}
}
