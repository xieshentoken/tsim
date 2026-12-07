/**
 * Numeric runtime of the topology optimiser: discovery, override and validation (offline), the
 * pinned lock's shape, and, when the runtime is installed (THERMAL_NUMERIC_PYTHON_DIR, or
 * THERMAL_HOME with runtime/numeric), the reduced-model checks in scripts/test-topology-model.py.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { homeLayout } from "../src/platform/home.ts";
import { appNumericEnvironment, NUMERIC_RUNTIME_VERSIONS } from "../src/engine/topology/runtime.ts";

const lock = JSON.parse(readFileSync(new URL("./setup/numeric-runtime-lock.json", import.meta.url), "utf8"));
assert.deepEqual(lock.python, [3, 12]);
for (const [name, version] of Object.entries(NUMERIC_RUNTIME_VERSIONS)) {
	const entry = lock.packages[name];
	assert.equal(entry.version, version, `${name} version matches the resolver`);
	assert.deepEqual(Object.keys(entry.wheels).sort(), ["darwin-arm64", "linux-aarch64", "linux-x86_64"]);
	for (const wheel of Object.values(entry.wheels) as Array<{ filename: string; url: string; sha256: string; bytes: number }>) {
		assert.ok(wheel.url.startsWith("https://files.pythonhosted.org/") && wheel.url.endsWith("/" + wheel.filename));
		assert.match(wheel.sha256, /^[0-9a-f]{64}$/);
		assert.ok(Number.isSafeInteger(wheel.bytes) && wheel.bytes > 0);
		assert.ok(wheel.filename.startsWith(`${name}-${version}-cp312-cp312-`));
	}
}
console.log("PASS numeric runtime lock: NumPy and SciPy pinned by size and SHA-256 for macOS arm64 and Linux");

const root = mkdtempSync(join(tmpdir(), "thermal-numeric-runtime-"));
try {
	const home = homeLayout(join(root, "app"));
	const env = { PATH: "/usr/bin" };
	assert.equal(appNumericEnvironment(home, env), env, "the app runs without the optional numeric runtime");
	const runtime = join(home.runtime, "numeric");
	for (const pkg of ["numpy", "scipy"]) {
		mkdirSync(join(runtime, "pinned/python", pkg), { recursive: true });
		writeFileSync(join(runtime, "pinned/python", pkg, "__init__.py"), "");
	}
	const file = join(runtime, "runtime.json");
	const manifest = { schemaVersion: 1, versions: NUMERIC_RUNTIME_VERSIONS, python: [3, 12], sitePackages: "pinned/python" };
	writeFileSync(file, JSON.stringify(manifest));
	assert.equal(appNumericEnvironment(home, env).THERMAL_NUMERIC_PYTHON_DIR, realpathSync(join(runtime, "pinned/python")));
	assert.deepEqual(env, { PATH: "/usr/bin" }, "resolving does not mutate the caller's environment");
	const override = { ...env, THERMAL_NUMERIC_PYTHON_DIR: "/explicit/test/runtime" };
	assert.equal(appNumericEnvironment(home, override), override);
	for (const patch of [{ sitePackages: "../../outside" }, { sitePackages: "/outside" }, { versions: { numpy: "2.0.0", scipy: "1.18.1" } }, { python: [3, 13] }]) {
		writeFileSync(file, JSON.stringify({ ...manifest, ...patch }));
		const found = appNumericEnvironment(home, env);
		assert.equal(found.THERMAL_NUMERIC_PYTHON_DIR, undefined);
		assert.match(found.THERMAL_NUMERIC_RUNTIME_ERROR!, /invalid/);
	}
	mkdirSync(join(root, "outside/numpy"), { recursive: true });
	symlinkSync(join(root, "outside"), join(runtime, "escape"));
	writeFileSync(file, JSON.stringify({ ...manifest, sitePackages: "escape" }));
	assert.match(appNumericEnvironment(home, env).THERMAL_NUMERIC_RUNTIME_ERROR!, /invalid/);
	console.log("PASS app-owned numeric runtime discovery, explicit override, version/path validation and isolation");
} finally { rmSync(root, { recursive: true, force: true }); }

const installed = process.env.THERMAL_HOME ? appNumericEnvironment(homeLayout(process.env.THERMAL_HOME), process.env) : process.env;
const site = installed.THERMAL_NUMERIC_PYTHON_DIR;
if (!site) console.log("SKIP reduced-model checks: install the numeric runtime (scripts/setup/numeric-runtime.py) and set THERMAL_HOME, or set THERMAL_NUMERIC_PYTHON_DIR");
else {
	const python = process.env.THERMAL_PYTHON ?? (process.env.THERMAL_HOME ? join(process.env.THERMAL_HOME, "runtime/python/bin/python3") : "python3");
	for (const script of ["./test-topology-model.py", "./test-topology-optimiser.py", "./test-topology-cad.py"])
		execFileSync(python, ["-I", fileURLToPath(new URL(script, import.meta.url))], {
			stdio: "inherit", env: { ...process.env, THERMAL_NUMERIC_PYTHON_DIR: site }, timeout: 30 * 60_000,
		});
}

// The STEP loop also needs the OCP runtime and gmsh (THERMAL_OCP_PYTHON_DIR, GMSH_PYTHON_DIR).
if (site && process.env.THERMAL_OCP_PYTHON_DIR && process.env.GMSH_PYTHON_DIR) {
	const python = process.env.THERMAL_PYTHON ?? (process.env.THERMAL_HOME ? join(process.env.THERMAL_HOME, "runtime/python/bin/python3") : "python3");
	for (const script of ["./test-topology-heat.py", "./test-topology-step.py"])
		execFileSync(python, ["-I", "-B", fileURLToPath(new URL(script, import.meta.url))], {
			stdio: "inherit", env: { ...process.env, THERMAL_NUMERIC_PYTHON_DIR: site }, timeout: 30 * 60_000,
		});
} else if (site) console.log("SKIP STEP loop: set THERMAL_OCP_PYTHON_DIR and GMSH_PYTHON_DIR (scripts/test-topology-step.py)");
