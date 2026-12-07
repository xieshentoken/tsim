/** Resolve the pinned app-owned OCP runtime without installing or accessing the network. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Home } from "../../platform/home.ts";

export function appCadEnvironment(home: Home, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (env.THERMAL_OCP_PYTHON_DIR) return env;
	const root = join(home.runtime, "ocp");
	const file = join(root, "runtime.json");
	if (!existsSync(file)) return env;
	try {
		if (statSync(file).size > 16 * 1024) throw new Error("manifest is too large");
		const value = JSON.parse(readFileSync(file, "utf8"));
		if (value?.schemaVersion !== 1 || value.version !== "8.0.1.1.0" ||
			JSON.stringify(value.python) !== "[3,12]" || typeof value.sitePackages !== "string" ||
			isAbsolute(value.sitePackages) || value.sitePackages.split(/[\\/]/).includes("..")) throw new Error("unsupported manifest");
		const path = realpathSync(resolve(root, value.sitePackages));
		const rel = relative(realpathSync(root), path);
		if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !existsSync(join(path, "OCP", "__init__.py"))) throw new Error("runtime location is invalid");
		return { ...env, THERMAL_OCP_PYTHON_DIR: path };
	} catch (error) {
		// An optional repair dependency must not disable ordinary Gmsh inspection or app startup.
		return { ...env, THERMAL_OCP_RUNTIME_ERROR: `Application CAD runtime is invalid: ${error instanceof Error ? error.message : String(error)}. Run scripts/setup/cad-runtime.py with --verify-only for this application home.` };
	}
}
