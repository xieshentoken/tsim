/** Exercise real OCCT copy encodings, fault rejection, and reconstruction gates. */
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { childEnv, homeLayout, resolveHomeRoot } from "../src/platform/home.ts";

const root = resolve(import.meta.dirname, "..");
const home = homeLayout(resolveHomeRoot({ repoRoot: root }));
const env = appNumericEnvironment(home, appCadEnvironment(home, childEnv(home)));
for (const fixture of ["topology-copy-check.py", "wire-closure-check.py", "spline-terminal-check.py", "cad-reconstruction-check.py"]) {
	const result = execFileSync(join(home.runtime, "python/bin/python3"), ["-I", "-B", "-c",
		'import os,runpy,sys; sys.path[:0]=[os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]; p=os.environ.get("THERMAL_NUMERIC_PYTHON_DIR"); sys.path[:0]=[p] if p else []; runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(root, "src/engine/cad"), join(root, "scripts/dev", fixture)], { env, encoding: "utf8", timeout: 180_000 });
	process.stdout.write(result);
}
