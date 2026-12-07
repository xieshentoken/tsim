/** Run the built production entry and real IPC inside an empty, disposable application home. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _electron } from "playwright";

const root = realpathSync(join(import.meta.dirname, ".."));
const temp = realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");
const home = mkdtempSync(join(temp, "thermal-native-collaboration-"));
const agentDir = join(home, "data", "agent");
const modelsFile = join(agentDir, "models.json");
const models = JSON.stringify({ providers: { fixture: {
	api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture-only",
	models: [{ id: "offline-fixture", name: "Offline fixture" }],
} } });
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
writeFileSync(modelsFile, models, { mode: 0o600 });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
	defaultProvider: "fixture", defaultModel: "offline-fixture",
}), { mode: 0o600 });

let app;
try {
	app = await _electron.launch({
		args: [root],
		executablePath: join(root, "node_modules/electron/dist", process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron"),
		env: {
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, THERMAL_HOME: home,
			PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
		},
		timeout: 25_000,
	});
	const page = await app.firstWindow();
	await page.getByRole("button", { name: "ChatGPT collaboration", exact: true }).click();
	await page.getByText("Not configured", { exact: true }).waitFor();
	const authFile = join(agentDir, "auth.json");
	const authBaseline = readFileSync(authFile, "utf8");
	assert.deepEqual(JSON.parse(authBaseline), {});
	assert.equal(await page.title(), "ThermalSim");
	const state = await page.evaluate(async () => {
		const api = window.thermal;
		const before = await api.status();
		await api.collaboration.configure({ destination: "home" });
		const disconnected = await api.collaboration.disconnect();
		if (disconnected.status !== "disconnected") throw new Error("Expected a disconnected collaboration session.");
		const after = await api.status();
		return { before, after };
	});
	assert.equal(state.before.home, home);
	assert.equal(state.before.runtime.openfoam, undefined);
	assert.equal(state.before.model?.provider, "fixture");
	assert.equal(state.before.model?.id, "offline-fixture");
	assert.equal(state.after.taskId, state.before.taskId);
	assert.deepEqual(state.after.model, state.before.model);
	assert.equal(readFileSync(authFile, "utf8"), authBaseline);
	assert.equal(readFileSync(modelsFile, "utf8"), models);
	assert.deepEqual(JSON.parse(readFileSync(join(home, "data", "chatgpt", "connection.json"), "utf8")), {
		version: 1, config: { destination: "home" },
	});
	console.log("PASS production Electron launch, real IPC, unconfigured collaboration, and unchanged local task/model on disconnect");
} finally {
	try { await app?.close(); }
	finally { rmSync(home, { recursive: true, force: true }); }
}
