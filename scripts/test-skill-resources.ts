/** Actual SDK inline resource loading, with no model, desktop bridge, package resolution or production data. */
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mock } from "node:test";
import { Type } from "typebox";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createAppResourceLoader, SKILL_READER_TOOL_NAME, SKILL_TEXT_BYTES } from "../src/agent/skill-resources.ts";

function put(path: string, content: string | Buffer) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
function skill(root: string, name: string, body = "Local instructions", extra = "") {
	put(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture ${name}\n${extra}---\n${body}\n`);
}

if (process.argv[2] !== "--isolated-child") {
	const root = mkdtempSync(join(tmpdir(), "thermal-app-skills-"));
	try {
		const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--isolated-child", root], {
			encoding: "utf8", timeout: 45_000,
			env: { ...process.env, HOME: join(root, "ambient"), PI_CODING_AGENT_DIR: join(root, "ambient", ".pi", "agent") },
		});
		process.stdout.write(result.stdout ?? ""); process.stderr.write(result.stderr ?? "");
		assert.equal(result.error, undefined); assert.equal(result.status, 0, "isolated app skill checks must pass");
	} finally { rmSync(root, { recursive: true, force: true }); }
} else {
	const root = resolve(process.argv[3]!);
	const app = join(root, "app"), cwd = join(app, "project"), skillsDir = join(app, "skills"), agentDir = join(app, "data", "agent");
	const ambient = join(root, "ambient"), outside = join(root, "outside"), forbiddenSettings = [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")];
	mkdirSync(cwd, { recursive: true });
	skill(skillsDir, "bundled", "Bundled skill instructions");
	skill(join(agentDir, "skills"), "custom", "App-local custom instructions");
	skill(join(agentDir, "skills"), "bundled", "Unapproved shadow of bundled skill");
	skill(skillsDir, "manual-only", "Only explicit invocation", "disable-model-invocation: true\n");
	put(join(skillsDir, "README.md"), "This is documentation, not a skill.");
	put(join(skillsDir, "bundled", "references", "local.md"), "first\nsecond\nthird");
	put(join(skillsDir, "broken", "SKILL.md"), "---\nname: broken\n---\nMissing description");
	for (const dir of [join(ambient, ".agents", "skills"), join(ambient, ".pi", "agent", "skills"), join(ambient, ".claude", "skills"), join(app, ".agents", "skills"), join(cwd, ".pi", "skills"), outside]) skill(dir, "foreign", "External content must never be loaded");
	const resources = { skills: [outside, join(ambient, ".claude", "skills")], extensions: [join(outside, "extension.js")], packages: ["npm:nonexistent-app-resource-fixture@999.0.0"] };
	for (const file of [...forbiddenSettings, join(ambient, ".pi", "agent", "settings.json")]) put(file, JSON.stringify(resources));
	put(join(outside, "extension.js"), "throw new Error('Foreign extension executed');");
	symlinkSync(outside, join(skillsDir, "linked-foreign"), "dir");
	symlinkSync(join(outside, "foreign", "SKILL.md"), join(skillsDir, "bundled", "reference-link.md"));
	symlinkSync(outside, join(skillsDir, "bundled", "linked-directory"), "dir");
	const forbiddenRoots = [ambient, outside, join(app, ".agents"), join(cwd, ".pi")];
	const forbiddenAccesses: string[] = [];
	function guard(value: unknown) {
		if (typeof value !== "string" && !(value instanceof URL)) return;
		const path = resolve(value instanceof URL ? fileURLToPath(value) : value);
		if (forbiddenSettings.includes(path) || forbiddenRoots.some(dir => path === dir || path.startsWith(`${dir}/`))) { forbiddenAccesses.push(path); throw new Error(`Ambient resource access is forbidden: ${path}`); }
	}
	let subprocesses = 0, network = 0;
	const originalRead = fs.readFileSync, originalReaddir = fs.readdirSync, originalOpen = fs.openSync, originalFetch = globalThis.fetch;
	mock.method(fs, "readFileSync", (...args: any[]) => { guard(args[0]); return Reflect.apply(originalRead, fs, args); });
	mock.method(fs, "readdirSync", (...args: any[]) => { guard(args[0]); return Reflect.apply(originalReaddir, fs, args); });
	mock.method(fs, "openSync", (...args: any[]) => { guard(args[0]); return Reflect.apply(originalOpen, fs, args); });
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"] as const) mock.method(childProcess, method, () => { subprocesses++; throw new Error("Resource loading must not start subprocesses or installers."); });
	globalThis.fetch = async () => { network++; throw new Error("Resource loading must not make network requests."); };
	syncBuiltinESMExports();
	try {
		let loader: ReturnType<typeof createAppResourceLoader>;
		const factory: ExtensionFactory = pi => {
			for (const tool of loader.skillTools()) pi.registerTool(tool);
			pi.registerTool(defineTool({ name: "local_marker", label: "Fixture", description: "Offline test", parameters: Type.Object({}), async execute() { return { content: [{ type: "text", text: "local" }], details: {} }; } }));
		};
		loader = createAppResourceLoader({ cwd, agentDir, skillsDir, systemPrompt: "App fixture", extensionFactories: [factory] });
		const earlyReader = loader.skillTools()[0]!;
		assert.equal(earlyReader.name, SKILL_READER_TOOL_NAME);
		await loader.reload();
		assert.deepEqual(loader.getSkills().skills.map(entry => entry.name).sort(), ["bundled", "custom", "manual-only"]);
		assert.equal(loader.getExtensions().errors.length, 0);
		assert.equal(loader.getExtensions().extensions.length, 1);
		assert.deepEqual([...loader.getExtensions().extensions[0]!.tools.keys()].sort(), ["local_marker", "read_skill"]);
		assert.deepEqual(loader.getPrompts(), { prompts: [], diagnostics: [] });
		assert.deepEqual(loader.getThemes(), { themes: [], diagnostics: [] });
		assert.deepEqual(loader.getAgentsFiles(), { agentsFiles: [] });
		assert.equal(loader.getSystemPrompt(), "App fixture");
		assert.equal(loader.getSystemPromptSource(), undefined);
		assert.deepEqual(loader.getAppendSystemPromptSources(), []);
		assert.ok(loader.getSkills().diagnostics.some(item => item.type === "collision"));
		assert.ok(loader.getSkills().diagnostics.some(item => /description/.test(item.message)));
		const prompt = loader.getAppendSystemPrompt().join("\n");
		assert.match(prompt, /Use read_skill/); assert.match(prompt, /<name>bundled<\/name>/);
		assert.doesNotMatch(prompt, /manual-only|foreign|\.claude|\.agents/);
		assert.match(loader.readSkill("bundled").text, /Bundled skill instructions/);
		assert.match(loader.readSkill("custom").text, /App-local custom instructions/);
		assert.match(loader.readSkill("manual-only").text, /Only explicit invocation/);
		assert.deepEqual(loader.readSkill("bundled", "references/local.md", 2, 1), { name: "bundled", path: "references/local.md", text: "2: second\n", totalLines: 3, nextOffset: 3 });
		console.log("ok real Pi SDK inline factories and app-only skill discovery; settings/packages/global and project discovery never run");

		for (const file of ["../custom/SKILL.md", "/etc/passwd", "references/../../settings.json", ".hidden.md", "references\\local.md", "reference-link.md", "linked-directory/foreign/SKILL.md"]) assert.throws(() => loader.readSkill("bundled", file), /relative|Symbolic|directory/);
		assert.throws(() => loader.readSkill("foreign"), /Unknown application skill/);
		assert.throws(() => loader.readSkill("bundled", "SKILL.md", 0), /offset/);
		assert.throws(() => loader.readSkill("bundled", "SKILL.md", 1, 1001), /limit/);
		put(join(skillsDir, "bundled", "image.png"), Buffer.from([0, 1]));
		put(join(skillsDir, "bundled", "binary.txt"), Buffer.from([0, 1]));
		put(join(skillsDir, "bundled", "bad-utf8.txt"), Buffer.from([0xff, 0xfe]));
		assert.throws(() => loader.readSkill("bundled", "image.png"), /text reference/);
		assert.throws(() => loader.readSkill("bundled", "binary.txt"), /UTF-8 text/);
		assert.throws(() => loader.readSkill("bundled", "bad-utf8.txt"), /UTF-8 text/);
		put(join(skillsDir, "bundled", "large.md"), Array.from({ length: 200 }, () => "x".repeat(1024)).join("\n"));
		const page = loader.readSkill("bundled", "large.md", 1, 1000);
		assert.ok(Buffer.byteLength(page.text) < SKILL_TEXT_BYTES); assert.ok(page.nextOffset && page.nextOffset > 1);
		put(join(skillsDir, "bundled", "one-line.md"), "x".repeat(SKILL_TEXT_BYTES));
		assert.throws(() => loader.readSkill("bundled", "one-line.md"), /64 KiB/);
		put(join(skillsDir, "bundled", "too-large.md"), "x".repeat(1024 * 1024 + 1));
		assert.throws(() => loader.readSkill("bundled", "too-large.md"), /exceeds/);
		const cancelled = new AbortController(); cancelled.abort();
		await assert.rejects(earlyReader.execute("cancelled", { name: "bundled" }, cancelled.signal, undefined, {} as never));
		const reply = await earlyReader.execute("read", { name: "bundled", path: "large.md", limit: 1000 }, undefined, undefined, {} as never);
		assert.ok(Buffer.byteLength(reply.content.map(item => item.type === "text" ? item.text : "").join("")) <= SKILL_TEXT_BYTES);
		console.log("ok bounded UTF-8 skill instructions/references, pagination, cancellation and restricted tool behavior");

		put(join(skillsDir, "bundled", "replaced.md"), "Originally local");
		rmSync(join(skillsDir, "bundled", "replaced.md")); symlinkSync(join(outside, "foreign", "SKILL.md"), join(skillsDir, "bundled", "replaced.md"));
		assert.throws(() => loader.readSkill("bundled", "replaced.md"), /Symbolic/);
		const moved = join(app, "retained-skills"); renameSync(skillsDir, moved); symlinkSync(outside, skillsDir, "dir");
		assert.throws(() => loader.readSkill("bundled"), /root changed/);
		await loader.reload(); assert.deepEqual(loader.getSkills().skills.map(entry => entry.name).sort(), ["bundled", "custom"]);
		assert.match(loader.readSkill("bundled").text, /Unapproved shadow/, "local skill is available when no bundled skill exists");
		rmSync(skillsDir); renameSync(moved, skillsDir); await loader.reload();
		loader.extendResources({}); assert.throws(() => loader.extendResources({ skillPaths: [{ path: outside, metadata: { source: "external", scope: "user", origin: "top-level" } }] }), /sealed/);
		const linkedAgent = join(app, "linked-agent"); symlinkSync(ambient, linkedAgent, "dir");
		const linked = createAppResourceLoader({ cwd, agentDir: linkedAgent, skillsDir, systemPrompt: "Linked roots rejected" });
		await linked.reload(); assert.deepEqual(linked.getSkills().skills.map(entry => entry.name).sort(), ["bundled", "manual-only"]);
		console.log("ok symlink files, directories, swapped roots, linked agent directories and extension-supplied paths cannot cross the app boundary");

		const portable = join(root, "portable-copy");
		skill(join(portable, "Resources", "skills"), "portable", "Copied bundled skill");
		skill(join(portable, "data", "agent", "skills"), "portable-custom", "Copied local skill");
		const relocated = createAppResourceLoader({ cwd: join(portable, "projects", "default"), agentDir: join(portable, "data", "agent"), skillsDir: join(portable, "Resources", "skills"), systemPrompt: "Relocated fixture", extensionFactories: [() => { throw new Error("Fixture extension failure"); }] });
		await relocated.reload(); assert.deepEqual(relocated.getSkills().skills.map(entry => entry.name), ["portable", "portable-custom"]);
		assert.match(relocated.readSkill("portable-custom").text, /Copied local/);
		assert.match(relocated.getExtensions().errors[0]!.error, /Fixture extension failure/);
		assert.equal(forbiddenAccesses.length, 0, `No ambient directories/settings may be read: ${forbiddenAccesses.join(", ")}`);
		assert.equal(subprocesses, 0); assert.equal(network, 0);
		console.log("ok relocated app layout and extension diagnostics; zero external resource reads, subprocesses, installs, network or model calls");
	} finally {
		globalThis.fetch = originalFetch; mock.restoreAll(); syncBuiltinESMExports();
	}
}
