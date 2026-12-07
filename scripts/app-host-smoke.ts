/**
 * The Electron main process minus the window: the agent host with a recording
 * sink, in a scratch home whose runtime folder links to the dev runtimes.
 * Checks status, the no-model message, API-key storage, tutorials, and the
 * results payload the 3D viewer receives. No LLM calls are made.
 *
 * Usage: node scripts/app-host-smoke.ts <scratchHome>
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { loadTutorials, resolveResources, tutorialPrompt } from "../src/app/main/resources.ts";
import type { AgentEvent, ViewPayload } from "../src/app/shared/api.ts";
import { defaultVisible } from "../src/app/shared/visibility.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { renderSnapshot } from "../src/engine/snapshot.ts";
import { ensureHome, homeLayout, isolateProcess } from "../src/platform/home.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { home as devHome, syntheticStepCommand } from "./lib/dev-home.ts";

// A home of its own (its fake API key must not reach the dev home), inside the dev home's data folder.
const root = resolve(process.argv[2] || join(devHome.data, "test-homes", "app-host"));
const home = homeLayout(root);
ensureHome(home);
isolateProcess(home);
if (!existsSync(home.runtime)) symlinkSync(devHome.runtime, home.runtime);
// Start from an empty conversation: the history check below counts the messages it writes.
rmSync(join(home.projects, "smoke-test", ".thermal", "sessions"), { recursive: true, force: true });

const repo = join(import.meta.dirname, "..");
const resources = resolveResources(false, "", repo);
const events: AgentEvent[] = [];
const views: ViewPayload[] = [];
const host = new AgentHost(home, resources, { agentEvent: (e) => events.push(e), reviewRequest: () => {}, meshRequest: () => {}, view: (v) => views.push(v) });
const ok = (msg: string) => console.log(`ok  ${msg}`);

await host.open("smoke test");
let status = await host.status();
assert.equal(status.project, "smoke-test");
assert.ok(status.runtime.openfoam && status.runtime.gmsh && status.runtime.python, JSON.stringify(status.runtime));
assert.equal(status.home, home.root);
ok(`project 'smoke-test' opened; runtimes found under ${status.home}/runtime`);

if (!status.model) {
	await host.prompt("hello");
	assert.match(events.find((e) => e.kind === "error")?.kind === "error" ? (events.find((e) => e.kind === "error") as { message: string }).message : "", /No AI model/);
	ok("a prompt without a model explains how to set one up");
}

await host.setApiKey("anthropic", "sk-ant-test-not-a-real-key");
const authFile = join(home.agent, "auth.json");
assert.equal(statSync(authFile).mode & 0o777, 0o600);
assert.equal(JSON.parse(readFileSync(authFile, "utf8")).anthropic.type, "api_key");
status = await host.status();
assert.deepEqual(status.keys, ["anthropic"]);
assert.equal(status.model?.provider, "anthropic");
ok(`API key stored owner-only in data/agent/auth.json; model picked: ${status.model?.provider}/${status.model?.id}`);
writeFileSync(authFile, "{}\n", { mode: 0o600 });

const tutorials = loadTutorials(resources.tutorials);
assert.equal(tutorials.filter(tutorial => !tutorial.reference).length, 3);
assert.equal(tutorials.find(tutorial => tutorial.id === "04-registry-materials")?.reference, true);
assert.match(tutorialPrompt(tutorials[0]), /Guided mode[\s\S]*100 W chip, 20 × 20 mm/);
ok(`tutorials: ${tutorials.map((t) => t.title).join(" | ")}`);

// A restart keeps the visible conversation: write one into the session, reopen, rebuild the chat.
const sm = (host as unknown as { agent: { session: { sessionManager: { appendMessage(m: unknown): string } } } }).agent.session.sessionManager;
const now = Date.now();
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
sm.appendMessage({ role: "user", content: "How hot does the chip get?", timestamp: now });
sm.appendMessage({
	role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test", usage, stopReason: "toolUse", timestamp: now + 1,
	content: [{ type: "text", text: "Let me look at the setup." }, { type: "toolCall", id: "call-1", name: "get_spec", arguments: {} }],
});
sm.appendMessage({ role: "toolResult", toolCallId: "call-1", toolName: "get_spec", content: [{ type: "text", text: "ERROR /geometry: missing" }], isError: true, timestamp: now + 2 });
sm.appendMessage({ role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test", usage, stopReason: "error", errorMessage: "400 bad schema", timestamp: now + 3, content: [] });
await host.open("smoke test");
const history = host.history();
assert.deepEqual(history.map((h) => h.kind), ["user", "assistant", "tool", "error"]);
assert.equal((history[2] as { state: string }).state, "failed");
assert.match((history[3] as { text: string }).text, /400 bad schema/);
ok("after reopening, the saved conversation is rebuilt for the chat (user, reply, failed tool, provider error)");

// Results: run tutorial 1 in this project with a separate engine, then ask the host to show it.
const runtime = findRuntime(home)!;
const engine = new LocalEngine({ projectDir: join(home.projects, "smoke-test"), runtime, localModelBytes: async () => 0 });
for (const name of ["01-tim-stack", "02-heated-plate"]) {
	const spec = JSON.parse(readFileSync(join(repo, "tutorials", name, "spec.json"), "utf8"));
	const { caseDir } = await engine.generateCase(spec);
	await engine.mesh(caseDir);
	const runId = await engine.startRun(caseDir);
	await engine.waitForRun(runId);
	await host.showRun(runId);
	const view = views.at(-1)!;
	const clone = structuredClone(view); // what Electron IPC does to the payload
	assert.equal(clone.bundle.patches.length, view.bundle.patches.length);
	assert.ok(clone.bundle.patches[0].positionsMm instanceof Float32Array);
	const shown = view.bundle.patches.filter((p) => defaultVisible(p, (r) => view.regionKinds[r]));
	const triangles = shown.reduce((s, p) => s + p.triangles.length / 3, 0);
	writeFileSync(join(root, `${name}.png`), renderSnapshot(view.bundle, { title: spec.title, visible: (p) => defaultVisible(p, (r) => view.regionKinds[r]) }));
	ok(`${name}: viewer payload with ${shown.length} visible surfaces, ${triangles} triangles, ${view.bundle.rangeC.map((t) => t.toFixed(2)).join("–")} °C; survives structured clone`);
}

// Importing: a STEP file through the same path the dialog and drag-and-drop use, and the two
// finished tutorial runs above as "earlier results" into a second project.
rmSync(join(home.projects, "smoke-import"), { recursive: true, force: true });
await host.open("smoke import");
const incoming = join(root, "incoming");
rmSync(incoming, { recursive: true, force: true });
mkdirSync(incoming, { recursive: true });
const worker = findGeometryWorker(devHome);
if (worker) {
	execFileSync("bash", ["-c", syntheticStepCommand(worker.envScript, incoming)]);
	cpSync(join(incoming, "pinfin-coldplate.step"), join(incoming, "my plate.step"));
	const first = host.importModels([join(incoming, "my plate.step")]);
	assert.deepEqual(first.paths, ["cad/my_plate.step"]);
	assert.match(host.importModels([join(incoming, "my plate.step")]).message, /already in the project/);
	writeFileSync(join(incoming, "other.step"), readFileSync(join(incoming, "rod.step")));
	cpSync(join(incoming, "rod.step"), join(incoming, "my_plate.step"));
	assert.deepEqual(host.importModels([join(incoming, "my_plate.step")]).paths, ["cad/my_plate-2.step"]);
	assert.throws(() => host.importModels([join(repo, "README.md")]), /not a STEP file/);
	ok("STEP import: copied into cad/ with a plain name, identical files reused, same name different content numbered, other files refused");
}
const imported = host.importResults([join(home.projects, "smoke-test")]);
assert.match(imported.message, /Imported 2 runs/);
assert.match(host.importResults([join(home.projects, "smoke-test")]).message, /Imported 0 runs.*2 already here/);
assert.throws(() => host.importResults([incoming]), /holds no results/);
const contents = await host.projectContents();
assert.equal(contents.runs.length, 2);
assert.ok(contents.runs.every((r) => r.headline.some((h) => h.label === "max")), JSON.stringify(contents.runs.map((r) => r.headline)));
if (worker) assert.deepEqual(contents.models.map((m) => m.path).sort(), ["cad/my_plate-2.step", "cad/my_plate.step"]);
const before = views.length;
const opened = await host.openRun(contents.runs[0].runId);
assert.equal(views.length, before + 1);
assert.ok(opened.checks.length > 0 && opened.metrics.length > 0);
assert.ok(opened.checks.every((c) => c.status !== "fail"), JSON.stringify(opened.checks));
ok(`results import: 2 runs from another project (again: skipped), listed with headline numbers, reopened with ${opened.checks.length} checks, ${opened.metrics.length} metrics and the 3D view`);

// Previews: the model's surface before a run, and a finished case's mesh.
if (worker) {
	const beforeModel = views.length;
	await host.previewModel("cad/my_plate.step");
	const model = views.at(-1)!;
	assert.equal(views.length, beforeModel + 1);
	assert.equal(model.bundle.preview, "geometry");
	assert.ok(model.bundle.patches.length > 0 && model.bundle.patches[0].triangles.length > 0);
	assert.match(model.bundle.previewNote ?? "", /\d+ bod(y|ies), [\d,]+ surface triangles/);
	const beforeMesh = views.length;
	await host.previewMesh(contents.runs[0].runId);
	const mesh = views.at(-1)!;
	assert.equal(views.length, beforeMesh + 1);
	assert.equal(mesh.bundle.preview, "mesh");
	assert.ok(mesh.bundle.patches.length > 0);
	assert.match(mesh.bundle.previewNote ?? "", /[\d,]+ cells, [\d,]+ boundary triangles/);
	ok(`previews: ${model.bundle.patches.length} model surface(s) and ${mesh.bundle.patches.length} mesh patch(es), no field to colour by`);
}

// The model hears about imports with the user's next message; the chat shows only what they typed.
const notes = (host as unknown as { appNotes: string[] }).appNotes;
assert.ok(notes.some((n) => /imported cad\/my_plate\.step/.test(n)) || !worker);
assert.ok(notes.some((n) => /opened the earlier run/.test(n)));
const sm2 = (host as unknown as { agent: { session: { sessionManager: { appendMessage(m: unknown): string } } } }).agent.session.sessionManager;
sm2.appendMessage({ role: "user", content: "[App note: The user imported cad/my_plate.step.]\n\nWhat is in my file?", timestamp: Date.now() });
await host.open("smoke import");
assert.equal((host.history()[0] as { text: string }).text, "What is in my file?");
ok("import notes reach the model with the next message and stay out of the visible chat");

// The Materials panel: one library in the home's data folder, warnings confirmed once, the model told.
const tim = { kind: "solid" as const, name: "Smoke TIM", densityKgPerM3: 2600, specificHeatJPerKgK: 1.2, conductivity: { kind: "isotropic" as const, wPerMK: 7 }, source: { kind: "measured" as const, method: "LFA" } };
const entry = { id: "smokeTim", names: [], material: tim, provenance: { method: "LFA" } };
host.deleteMaterial("smokeTim"); // left over from an interrupted run
const refused = host.saveMaterial(entry, true);
assert.ok(!refused.saved && refused.issues.some((i) => i.level === "error" && /J\/\(g·K\)/.test(i.message)));
assert.ok(host.saveMaterial({ ...entry, material: { ...tim, specificHeatJPerKgK: 1200 } }, false).saved);
const lib = host.materialLibrary();
assert.equal(lib.file, join(home.data, "materials.json"));
assert.deepEqual(lib.user.map((m) => m.id), ["smokeTim"]);
assert.ok(lib.builtin.length > 10);
assert.ok((host as unknown as { appNotes: string[] }).appNotes.some((n) => /added 'smokeTim'/.test(n)));
host.deleteMaterial("smokeTim");
assert.deepEqual(host.materialLibrary().user, []);
ok("materials: saved to data/materials.json after the check (cp in J/(g·K) refused), listed with the typical values, deleted; the model is told");
await host.dispose();
