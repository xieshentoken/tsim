/** Runtime helpers used only after a recipient invokes the exported scripts. */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import { EnvScriptRuntime } from "../runtime.ts";

export interface RemoteState { version: 1; signature: string; caseDir: string; cores: number }

export function contained(root: string, name: string): string {
	if (isAbsolute(name) || !name || name.split(/[\\/]/).some(p => !p || p === "..")) throw new Error("Invalid relative package path.");
	const path = resolve(root, name);
	if (!path.startsWith(root + sep)) throw new Error("Package path escapes its root.");
	let next = root;
	for (const part of relative(root, path).split(sep)) {
		next = join(next, part);
		if (existsSync(next) && lstatSync(next).isSymbolicLink()) throw new Error("Linked package paths are not supported: " + name);
	}
	return path;
}

export async function inputSignature(root: string, spec: SimulationSpec): Promise<string> {
	const hash = createHash("sha256").update(JSON.stringify(spec));
	if (spec.geometry.kind === "cad") {
		const file = contained(root, spec.geometry.file);
		if (!lstatSync(file).isFile()) throw new Error("Packaged STEP is not a regular file.");
		for await (const chunk of createReadStream(file)) hash.update(chunk);
	}
	return hash.digest("hex");
}

export function readState(root: string): RemoteState | undefined {
	const file = contained(root, ".remote-state.json");
	if (!existsSync(file)) return undefined;
	const value = JSON.parse(readFileSync(file, "utf8")) as RemoteState;
	if (value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.signature) || !Number.isInteger(value.cores) || value.cores < 1 || typeof value.caseDir !== "string" || !/^cases\/[a-z0-9][a-z0-9-]*$/.test(value.caseDir)) throw new Error("Invalid remote state. Keep its generated cases and inspect the record before retrying.");
	contained(root, value.caseDir);
	return value;
}

export function remoteEnvironment(root: string): NodeJS.ProcessEnv {
	for (const name of [".remote-home", ".remote-tmp"]) mkdirSync(contained(root, name), { recursive: true });
	return { ...process.env, HOME: join(root, ".remote-home"), TMPDIR: join(root, ".remote-tmp"), XDG_CACHE_HOME: join(root, ".remote-home", ".cache"), XDG_CONFIG_HOME: join(root, ".remote-home", ".config"), PYTHONDONTWRITEBYTECODE: "1" };
}

export function remoteRuntime(env: NodeJS.ProcessEnv) {
	return new EnvScriptRuntime(env.THERMAL_OPENFOAM_ENV || "/dev/null", env);
}

export async function checkOpenFoam(root: string, runtime: EnvScriptRuntime, cores: number, signal: AbortSignal) {
	const tools = ["chtMultiRegionSimpleFoam", "blockMesh", "gmshToFoam", "splitMeshRegions", "checkMesh", ...(cores > 1 ? ["mpirun", "decomposePar", "reconstructPar"] : [])];
	const command = 'test "${WM_PROJECT_VERSION#v}" = "2512" && ' + tools.map(tool => `command -v ${tool} >/dev/null`).join(" && ");
	const result = await runtime.run(command, { cwd: root, signal });
	if (result.code !== 0) throw new Error("Load the ESI/OpenCFD OpenFOAM v2512 environment with its mesh/solver tools before running this package. Parallel mode also needs working MPI.");
}

/** Target cores are an explicit user choice, not a source-machine calibration. */
export function configureCores(caseDir: string, cores: number) {
	const file = join(caseDir, ".thermal", "case.json");
	const meta = JSON.parse(readFileSync(file, "utf8"));
	meta.cores = cores;
	if (cores > 1) {
		const dict = 'FoamFile\n{\n version 2.0;\n format ascii;\n class dictionary;\n object decomposeParDict;\n}\n' + `numberOfSubdomains ${cores};\nmethod scotch;\n`;
		for (const folder of ["system", ...meta.plan.regions.map((r: {name:string}) => "system/" + r.name)]) {
			mkdirSync(join(caseDir, folder), { recursive: true });
			writeFileSync(join(caseDir, folder, "decomposeParDict"), dict);
		}
	}
	writeFileSync(file, JSON.stringify(meta, null, 2) + "\n");
}
