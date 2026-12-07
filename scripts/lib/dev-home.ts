/** Tests and dev tools run against the repo's own isolated home, <repo>/.thermal-home. */
import { join } from "node:path";
import { ensureHome, homeLayout, isolateProcess, resolveHomeRoot } from "../../src/platform/home.ts";

export const home = homeLayout(resolveHomeRoot({ repoRoot: join(import.meta.dirname, "..", "..") }));
ensureHome(home);
isolateProcess(home);

/** Shell snippet that runs the synthetic STEP generator on the home's Python and gmsh. */
export const syntheticStepCommand = (envScript: string, outDir: string) =>
	`. '${envScript}'; "\${GMSH_PYTHON:-python3}" -I -B '${join(import.meta.dirname, "..", "dev", "synthetic_step.py")}' '${outDir}' >/dev/null 2>&1`;
