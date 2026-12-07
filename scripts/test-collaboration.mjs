/** Each group runs with a new disposable home and no provider or solver environment. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

const tempRoot = realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");
const root = mkdtempSync(join(tempRoot, "thermal-collaboration-tests-"));
const shellHome = join(root, "environment");
mkdirSync(shellHome, { mode: 0o700 });
const groups = [
	"collaboration-contracts", "collaboration-store", "collaboration-recovery",
	"collaboration-validation", "collaboration-validation-recovery", "collaboration-host", "collaboration-adoption",
	"collaboration-cad-adoption", "collaboration-auto-step", "browser-step-store", "browser-step-flow", "browser-cad-model",
	"chatgpt-connection", "chatgpt-mcp", "chatgpt-handoffs", "chatgpt-loopback", "chatgpt-external-ingress",
	"collaboration-continuation", "collaboration-simulation-tools", "solver-spawn-error",
];
try {
	for (const name of groups) {
		console.log(`\n${name}`);
		const home = mkdtempSync(join(tempRoot, "thermal-collaboration-tests-"));
		try {
			const result = spawnSync(process.execPath, [join(import.meta.dirname, `test-${name}.ts`)], {
				env: {
					PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: shellHome, TMPDIR: root, THERMAL_HOME: home,
					PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
				},
				stdio: "inherit",
			});
			if (result.error) throw result.error;
			if (result.status !== 0) process.exitCode = result.status ?? 1;
		} finally { rmSync(home, { recursive: true, force: true }); }
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
