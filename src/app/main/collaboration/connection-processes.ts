import { spawn } from "node:child_process";
import { join } from "node:path";

export interface ConnectionChild {
	send(message: object): void;
	onMessage(handler: (message: unknown) => void): void;
	exited: Promise<void>;
	stop(): Promise<void>;
}

export function connectionChildEnvironment(home: string): NodeJS.ProcessEnv {
	return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: join(home, "data", "home"), TMPDIR: join(home, "data", "tmp"),
		LANG: "en_US.UTF-8", ELECTRON_RUN_AS_NODE: "1" };
}

export function startConnectionChild(role: "mcp" | "tunnel", home: string, workerDir: string): ConnectionChild {
	const child = spawn(process.execPath, [join(workerDir, `chatgpt-${role}.mjs`)], {
		cwd: home, shell: false,
		env: connectionChildEnvironment(home),
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const exited = new Promise<void>(resolve => {
		child.once("error", () => resolve());
		child.once("exit", () => resolve());
	});
	const alive = () => child.exitCode === null && child.signalCode === null && child.pid !== undefined;
	const send = (message: object) => { if (child.connected) child.send(message, () => {}); };
	let stopping: Promise<void> | undefined;
	return {
		send,
		exited,
		onMessage(handler) { child.on("message", handler); },
		stop() {
			return stopping ??= (async () => {
				send({ type: "close" });
				if (child.connected) child.disconnect();
				const terminate = setTimeout(() => { if (alive()) child.kill("SIGTERM"); }, 3000);
				const kill = setTimeout(() => { if (alive()) child.kill("SIGKILL"); }, 5500);
				let deadline: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([exited, new Promise<never>((_, reject) => {
						deadline = setTimeout(() => reject(new Error("Could not confirm that the ChatGPT connection process exited.")), 6500);
					})]);
				} finally { clearTimeout(terminate); clearTimeout(kill); clearTimeout(deadline); }
			})();
		},
	};
}
