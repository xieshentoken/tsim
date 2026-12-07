/** Resolve the pinned app-owned NumPy/SciPy runtime of the topology optimiser, without installing or network access. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Home } from "../../platform/home.ts";

/** The versions scripts/setup/numeric-runtime-lock.json pins. */
export const NUMERIC_RUNTIME_VERSIONS = { numpy: "2.5.5", scipy: "1.18.1" } as const;

export function appNumericEnvironment(home: Home, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (env.THERMAL_NUMERIC_PYTHON_DIR) return env;
	const root = join(home.runtime, "numeric");
	const file = join(root, "runtime.json");
	if (!existsSync(file)) return env;
	try {
		if (statSync(file).size > 16 * 1024) throw new Error("manifest is too large");
		const value = JSON.parse(readFileSync(file, "utf8"));
		if (value?.schemaVersion !== 1 || JSON.stringify(value.versions) !== JSON.stringify(NUMERIC_RUNTIME_VERSIONS) ||
			JSON.stringify(value.python) !== "[3,12]" || typeof value.sitePackages !== "string" ||
			isAbsolute(value.sitePackages) || value.sitePackages.split(/[\\/]/).includes("..")) throw new Error("unsupported manifest");
		const path = realpathSync(resolve(root, value.sitePackages));
		const rel = relative(realpathSync(root), path);
		if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) ||
			!existsSync(join(path, "numpy", "__init__.py")) || !existsSync(join(path, "scipy", "__init__.py"))) throw new Error("runtime location is invalid");
		return { ...env, THERMAL_NUMERIC_PYTHON_DIR: path };
	} catch (error) {
		// Topology optimisation is optional: an invalid runtime must not affect anything else.
		return { ...env, THERMAL_NUMERIC_RUNTIME_ERROR: `Application numeric runtime is invalid: ${error instanceof Error ? error.message : String(error)}. Run scripts/setup/numeric-runtime.py with --verify-only for this application home.` };
	}
}
