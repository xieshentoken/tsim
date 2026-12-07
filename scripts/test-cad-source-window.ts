import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { childEnv, homeLayout } from "../src/platform/home.ts";

const root = resolve(import.meta.dirname, "..");
const home = homeLayout(process.env.THERMAL_HOME ?? join(root, ".thermal-home"));
execFileSync(join(home.runtime, "python/bin/python3"), [
	"-I", "-B", join(root, "scripts/dev/check-cad-source-window.py"), join(root, "src/engine/cad"),
], { env: appCadEnvironment(home, childEnv(home)), stdio: "inherit" });
