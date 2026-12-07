/**
 * The app lives in one folder (THERMAL_HOME) and writes nowhere else:
 *
 *   <home>/runtime/   OpenFOAM, gmsh, Python (scripts/setup/setup-runtime.sh)
 *   <home>/data/      agent config and sessions, Electron profile, logs, temp
 *   <home>/projects/  the user's projects and simulation cases
 *   <home>/cache/     verified downloads, reusable on an offline machine
 *
 * Copying the folder to another machine of the same OS moves everything.
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface Home {
	root: string;
	runtime: string;
	data: string;
	/** Pi: models.json, auth.json, settings.json */
	agent: string;
	/** Chromium profile, caches, logs and crash dumps */
	electron: string;
	tmp: string;
	/** HOME for OpenFOAM, gmsh and Python, so they cannot write to the user's home */
	childHome: string;
	projects: string;
	downloads: string;
}

export function homeLayout(root: string): Home {
	const r = resolve(root);
	const data = join(r, "data");
	return {
		root: r,
		runtime: join(r, "runtime"),
		data,
		agent: join(data, "agent"),
		electron: join(data, "electron"),
		tmp: join(data, "tmp"),
		childHome: join(data, "home"),
		projects: join(r, "projects"),
		downloads: join(r, "cache", "downloads"),
	};
}

/**
 * THERMAL_HOME if set; else the folder that contains the installed app
 * (the .app bundle on macOS, the executable's folder on Linux); else, when
 * running from source, <repo>/.thermal-home.
 */
export function resolveHomeRoot(opts: { executable?: string; repoRoot?: string }): string {
	if (process.env.THERMAL_HOME) return resolve(process.env.THERMAL_HOME);
	if (opts.executable) {
		const appBundle = opts.executable.split("/").findLastIndex((p) => p.endsWith(".app"));
		if (appBundle >= 0) return dirname(opts.executable.split("/").slice(0, appBundle + 1).join("/"));
		return dirname(opts.executable);
	}
	if (opts.repoRoot) return join(opts.repoRoot, ".thermal-home");
	throw new Error("Cannot locate the app folder; set THERMAL_HOME.");
}

export function ensureHome(home: Home): void {
	for (const dir of [home.agent, join(home.agent, "skills"), home.electron, home.tmp, home.childHome, home.projects]) mkdirSync(dir, { recursive: true });
}

/**
 * OpenFOAM cannot run a case whose path contains whitespace or quotes: it strips
 * them from the case name (fileName::stripInvalid) and then looks in a folder
 * that does not exist. Tested: spaces, ' and " fail; ; and non-ASCII letters work.
 */
export function openfoamPathProblem(path: string): string | undefined {
	if (!/[\s'"]/.test(path)) return undefined;
	return `OpenFOAM cannot run cases in a folder whose path contains spaces or quotes (${path}). Move the app folder to a path without them, for example ~/ThermalSim, or set THERMAL_HOME to such a folder.`;
}

/** Points libraries running in this process at the home folder. Call before loading Pi. */
export function isolateProcess(home: Home): void {
	process.env.PI_CODING_AGENT_DIR = home.agent;
	process.env.PI_TELEMETRY = "0";
	process.env.PI_SKIP_VERSION_CHECK = "1";
	process.env.TMPDIR = home.tmp;
}

/** Environment for OpenFOAM, gmsh and Python child processes. */
export function childEnv(home: Home): NodeJS.ProcessEnv {
	return {
		...process.env,
		HOME: home.childHome,
		TMPDIR: home.tmp,
		XDG_CACHE_HOME: join(home.childHome, ".cache"),
		XDG_CONFIG_HOME: join(home.childHome, ".config"),
		PYTHONDONTWRITEBYTECODE: "1",
	};
}

/** What is installed under <home>/runtime, for the settings screen and first-run checks. */
export function runtimeStatus(home: Home, openfoamVersion = "2512") {
	const linuxFoam = join(home.runtime, "openfoam", "openfoam-env.sh");
	const macFoam = join(home.runtime, `OpenFOAM-v${openfoamVersion}.app`, "Contents", "Resources", "etc", "openfoam");
	const gmsh = join(home.runtime, "gmsh", "gmsh-env.sh");
	const python = join(home.runtime, "python", "bin", "python3");
	const calculix = join(home.runtime, "calculix", "calculix-env.sh");
	const found = (p: string) => (existsSync(p) ? p : undefined);
	return {
		home: home.root,
		openfoam: found(macFoam) ?? found(linuxFoam),
		gmsh: found(gmsh),
		python: found(python),
		calculix: found(calculix),
		setupCommand: `scripts/setup/setup-runtime.sh "${home.root}"`,
		folderName: basename(home.root),
	};
}
