import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout, isolateProcess } from "../src/platform/home.ts";

const notebooks = registerHooks({ load(url, context, nextLoad) {
	if (url.endsWith(".ipynb")) return { format: "module", source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};`, shortCircuit: true };
	return nextLoad(url, context);
} });
const { AgentHost } = await import("../src/app/main/agent-host.ts");
notebooks.deregister();

const scratch = mkdtempSync(join(tmpdir(), "thermal-project-selection-"));
const home = homeLayout(join(scratch, "home"));
ensureHome(home);
isolateProcess(home);
const preference = join(home.data, "project-selection.json");
const resources = { ...resolveResources(false, "", resolve(".")), computerUse: undefined };
const makeHost = () => new AgentHost(home, resources, { agentEvent() {}, reviewRequest() {}, meshRequest() {}, view() {} });
const stored = () => (JSON.parse(readFileSync(preference, "utf8")) as { lastProject: string }).lastProject;
let host = makeHost();
async function restart() {
	await host.dispose();
	host = makeHost();
	await host.restoreProject();
	return host.status();
}

try {
	await host.restoreProject();
	assert.equal((await host.status()).project, "default");
	assert.equal(stored(), "default");
	await host.open("Heat sink");
	assert.equal((await host.status()).project, "Heat-sink");
	const activeId = host.tasks().activeId;
	await host.taskAction({ kind: "rename", id: activeId, title: "Project-specific task" });
	const model = join(home.projects, "Heat-sink", "cad", "original.step");
	mkdirSync(resolve(model, ".."));
	writeFileSync(model, "synthetic CAD bytes");
	assert.equal(stored(), "Heat-sink");
	assert.equal((await restart()).project, "Heat-sink");
	assert.equal(host.tasks().activeId, activeId);
	assert.equal(host.tasks().tasks[0].title, "Project-specific task");
	assert.equal(readFileSync(model, "utf8"), "synthetic CAD bytes");
	console.log("ok last successful project and its original active task reopen after restart");

	const broken = join(home.projects, "broken", ".thermal");
	mkdirSync(broken, { recursive: true });
	const brokenIndex = join(broken, "tasks.json");
	writeFileSync(brokenIndex, "{");
	await assert.rejects(host.open("broken", true));
	await assert.rejects(host.open("disappeared", true), /no longer exists/);
	await assert.rejects(host.open("../Heat-sink", true), /Invalid project name/);
	assert.equal((await host.status()).project, "Heat-sink");
	assert.equal(host.tasks().activeId, activeId);
	await host.taskAction({ kind: "rename", id: activeId, title: "Still usable" });
	assert.equal(stored(), "Heat-sink");
	assert.equal(readFileSync(brokenIndex, "utf8"), "{");
	assert.equal(existsSync(join(home.projects, "disappeared")), false);
	console.log("ok failed activation keeps the old project usable and its preference intact");

	writeFileSync(preference, JSON.stringify({ lastProject: "broken" }));
	let status = await restart();
	assert.equal(status.project, "default");
	assert.match(status.projectNotice ?? "", /broken.*missing or unreadable.*default/);
	assert.equal(readFileSync(brokenIndex, "utf8"), "{");
	assert.equal(stored(), "default");

	writeFileSync(preference, JSON.stringify({ lastProject: "disappeared" }));
	status = await restart();
	assert.equal(status.project, "default");
	assert.match(status.projectNotice ?? "", /disappeared.*default/);
	assert.equal(existsSync(join(home.projects, "disappeared")), false);

	writeFileSync(preference, JSON.stringify({ lastProject: "../outside" }));
	status = await restart();
	assert.equal(status.project, "default");
	assert.match(status.projectNotice ?? "", /preference could not be read/);
	assert.equal(existsSync(join(home.root, "outside")), false);
	const destination = join(scratch, "elsewhere");
	mkdirSync(destination);
	symlinkSync(destination, join(home.projects, "linked-directory"));
	writeFileSync(preference, JSON.stringify({ lastProject: "linked-directory" }));
	status = await restart();
	assert.equal(status.project, "default");
	assert.match(status.projectNotice ?? "", /linked-directory.*default/);
	assert.equal(existsSync(join(destination, ".thermal")), false);
	console.log("ok missing, malformed, linked and unreadable remembered projects report a fallback without creating a replacement");

	renameSync(preference, preference + ".backup");
	mkdirSync(preference);
	await host.open("Heat-sink", true);
	status = await host.status();
	assert.equal(status.project, "Heat-sink");
	assert.match(status.projectNotice ?? "", /is open, but it could not be saved/);
	assert.equal(readFileSync(preference + ".backup", "utf8").includes("default"), true);
	console.log("ok a failed preference write reports the problem without misreporting the open project");
} finally {
	await host.dispose();
	rmSync(scratch, { recursive: true, force: true });
}
