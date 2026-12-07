/**
 * Runs OpenFOAM commands. The rest of the engine only sees RuntimeAdapter, so
 * the same code drives the Linux install and OpenFOAM.app on macOS. OpenFOAM
 * is looked up only under <home>/runtime (or an explicit override), never in
 * system locations, so the app stays inside its folder.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { childEnv, type Home } from "../platform/home.ts";

export interface CommandResult {
	code: number;
	output: string;
}

export interface RuntimeAdapter {
	readonly description: string;
	/** Runs a command line in caseDir and waits. Output is also written to logFile. */
	run(command: string, opts: { cwd: string; logFile?: string; signal?: AbortSignal }): Promise<CommandResult>;
	/** Starts a long-running command (the solver) and returns the process. */
	start(command: string, opts: { cwd: string; logFile: string }): ChildProcess;
	/** Releases what the runtime holds, e.g. OpenFOAM.app's mounted volume. */
	dispose?(): Promise<void>;
}

export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Spawns `program args...` where args carry the command line; subclasses decide how. */
abstract class SpawnRuntime implements RuntimeAdapter {
	abstract readonly description: string;
	protected readonly env: NodeJS.ProcessEnv;

	constructor(env: NodeJS.ProcessEnv) {
		this.env = env;
	}

	protected abstract argv(command: string, cwd: string): [string, string[]];

	start(command: string, opts: { cwd: string; logFile: string }): ChildProcess {
		const [program, args] = this.argv(command, opts.cwd);
		const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], env: this.env });
		const log = createWriteStream(opts.logFile);
		child.stdout!.pipe(log);
		child.stderr!.pipe(log);
		return child;
	}

	run(command: string, opts: { cwd: string; logFile?: string; signal?: AbortSignal }): Promise<CommandResult> {
		const [program, args] = this.argv(command, opts.cwd);
		return new Promise((resolve, reject) => {
			const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], signal: opts.signal, env: this.env });
			const log = opts.logFile ? createWriteStream(opts.logFile) : undefined;
			let output = "";
			const collect = (chunk: Buffer) => {
				output += chunk.toString();
				log?.write(chunk);
			};
			child.stdout!.on("data", collect);
			child.stderr!.on("data", collect);
			child.on("error", reject);
			child.on("close", (code) => {
				log?.end();
				resolve({ code: code ?? 1, output });
			});
		});
	}
}

/** Linux: sources the environment script written by scripts/setup/linux/openfoam.sh. */
export class EnvScriptRuntime extends SpawnRuntime {
	readonly description: string;
	private readonly envScript: string;

	constructor(envScript: string, env: NodeJS.ProcessEnv = process.env) {
		super(env);
		this.envScript = envScript;
		this.description = `OpenFOAM via ${envScript}`;
	}

	protected argv(command: string, cwd: string): [string, string[]] {
		// The OpenFOAM env scripts can return non-zero even when they succeed, so don't chain on them.
		return ["bash", ["-c", `. ${shellQuote(this.envScript)} >/dev/null 2>&1; cd ${shellQuote(cwd)} && ${command}`]];
	}
}

/**
 * macOS: OpenFOAM.app's launcher (Contents/Resources/etc/openfoam) mounts the
 * app's read-only OpenFOAM volume and runs `-c <commands>` in its environment.
 * NOT YET TESTED ON A MAC.
 */
export class LauncherRuntime extends SpawnRuntime {
	readonly description: string;
	private readonly launcher: string;

	constructor(launcher: string, env: NodeJS.ProcessEnv = process.env) {
		super(env);
		this.launcher = launcher;
		this.description = `OpenFOAM via ${launcher}`;
	}

	protected argv(command: string, cwd: string): [string, string[]] {
		return [this.launcher, ["-c", `cd ${shellQuote(cwd)} && ${command}`]];
	}

	/**
	 * Ejects the read-only OpenFOAM volume (/Volumes/OpenFOAM-v2512) the launcher
	 * mounted. Without -force, so it declines while anything else still uses it.
	 */
	dispose(): Promise<void> {
		const volume = join(dirname(dirname(this.launcher)), "volume");
		return new Promise((resolve) => {
			const child = spawn(volume, ["-quiet", "eject"], { stdio: "ignore", env: this.env });
			child.on("error", () => resolve());
			child.on("close", () => resolve());
		});
	}
}

/**
 * CalculiX: <home>/runtime/calculix/calculix-env.sh sets CCX (the solver) and its library path;
 * THERMAL_CALCULIX_ENV overrides. Commands run as `"$CCX" -i job` in the case folder.
 */
export function findCalculix(home: Home): RuntimeAdapter | undefined {
	const env = childEnv(home);
	const found = [process.env.THERMAL_CALCULIX_ENV, join(home.runtime, "calculix", "calculix-env.sh")].find((p): p is string => !!p && existsSync(p));
	return found ? new EnvScriptRuntime(found, env) : undefined;
}

/** THERMAL_OPENFOAM_ENV overrides; otherwise OpenFOAM must be installed under <home>/runtime. */
export function findRuntime(home: Home, version = "2512"): RuntimeAdapter | undefined {
	const env = childEnv(home);
	const override = process.env.THERMAL_OPENFOAM_ENV;
	if (override && existsSync(override)) return new EnvScriptRuntime(override, env);
	const launcher = join(home.runtime, `OpenFOAM-v${version}.app`, "Contents", "Resources", "etc", "openfoam");
	if (existsSync(launcher)) return new LauncherRuntime(launcher, env);
	const envScript = join(home.runtime, "openfoam", "openfoam-env.sh");
	if (existsSync(envScript)) return new EnvScriptRuntime(envScript, env);
	return undefined;
}
