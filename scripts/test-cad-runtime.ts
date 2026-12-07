import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { homeLayout } from "../src/platform/home.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "thermal-cad-runtime-"));
try {
	const home = homeLayout(join(root, "app"));
	const env = { PATH: "/usr/bin" };
	assert.equal(appCadEnvironment(home, env), env, "ordinary CAD remains available without optional OCP");
	const runtime = join(home.runtime, "ocp");
	mkdirSync(join(runtime, "pinned/python/OCP"), { recursive: true });
	writeFileSync(join(runtime, "pinned/python/OCP/__init__.py"), "");
	const file = join(runtime, "runtime.json");
	const manifest = { schemaVersion: 1, version: "8.0.1.1.0", python: [3, 12], sitePackages: "pinned/python" };
	writeFileSync(file, JSON.stringify(manifest));
	assert.equal(appCadEnvironment(home, env).THERMAL_OCP_PYTHON_DIR, realpathSync(join(runtime, "pinned/python")));
	assert.deepEqual(env, { PATH: "/usr/bin" }, "resolving a dependency does not mutate caller environment");
	const override = { ...env, THERMAL_OCP_PYTHON_DIR: "/explicit/test/runtime" };
	assert.equal(appCadEnvironment(home, override), override);
	for (const patch of [{ sitePackages: "../../outside" }, { sitePackages: "/outside" }, { version: "9.0" }, { python: [3, 13] }]) {
		writeFileSync(file, JSON.stringify({ ...manifest, ...patch }));
		const found = appCadEnvironment(home, env);
		assert.equal(found.THERMAL_OCP_PYTHON_DIR, undefined);
		assert.match(found.THERMAL_OCP_RUNTIME_ERROR!, /invalid/);
		assert.equal(found.PATH, env.PATH);
	}
	mkdirSync(join(root, "outside/OCP"), { recursive: true });
	writeFileSync(join(root, "outside/OCP/__init__.py"), "");
	symlinkSync(join(root, "outside"), join(runtime, "escape"));
	writeFileSync(file, JSON.stringify({ ...manifest, sitePackages: "escape" }));
	assert.match(appCadEnvironment(home, env).THERMAL_OCP_RUNTIME_ERROR!, /invalid/);
	writeFileSync(file, "not-json");
	assert.match(appCadEnvironment(home, env).THERMAL_OCP_RUNTIME_ERROR!, /invalid/);
	console.log("PASS app-owned CAD discovery, explicit override, version/path validation and optional-runtime isolation");
} finally { rmSync(root, { recursive: true, force: true }); }
