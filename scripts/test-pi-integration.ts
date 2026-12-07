/** Real embedded Pi + worker lifecycle and a movable package layout. No desktop, model or solver requests. */
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync, type ChildProcess, type ForkOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { mock } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createThermalAgent } from "../src/agent/session.ts";
import { createComputerUseTools, COMPUTER_USE_TOOL_NAMES } from "../src/agent/computer-use/tools.ts";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import type { SimulationEngine } from "../src/engine/types.ts";

const repo = resolve(import.meta.dirname, "..");
const workerPath = join(repo, "dist/app/computer-use-worker.mjs");
const helperPath = join(repo, "dist/app/computer-use/pi-computer-use.app");
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
function addSkill(path: string, name: string, body: string) { put(join(path, name, "SKILL.md"), `---\nname: ${name}\ndescription: Integration fixture ${name}\n---\n${body}\n`); }
function snapshot(paths: string[]): Record<string, string> {
	const result: Record<string, string> = {};
	function visit(path: string) {
		if (!existsSync(path)) { result[path] = "absent"; return; }
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) { result[path] = `symlink:${fs.readlinkSync(path)}`; return; }
		if (stat.isDirectory()) { for (const name of readdirSync(path).sort()) visit(join(path, name)); }
		else if (stat.isFile()) result[path] = sha(path);
	}
	for (const path of paths) visit(path);
	return result;
}

if (process.argv[2] !== "--isolated-child") {
	assert.ok(existsSync(workerPath), "Build the application before integration acceptance.");
	assert.ok(existsSync(join(helperPath, "Contents/MacOS/bridge")), "Stage the application-owned helper before acceptance.");
	const scratch = mkdtempSync("/private/tmp/thermal-pi-integration-");
	const protectedPaths = [join(homedir(), ".pi/agent/settings.json"), join(homedir(), "Applications/pi-computer-use.app"), "/Applications/pi-computer-use.app"];
	if (process.env.PI_COMPUTER_USE_HELPER_APP_PATH) protectedPaths.push(process.env.PI_COMPUTER_USE_HELPER_APP_PATH);
	const before = snapshot(protectedPaths);
	try {
		const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--isolated-child", scratch], {
			encoding: "utf8", timeout: 180_000, maxBuffer: 1024 * 1024,
			env: { HOME: join(scratch, "ambient"), PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1" },
		});
		process.stdout.write(child.stdout ?? ""); process.stderr.write(child.stderr ?? "");
		assert.equal(child.error, undefined); assert.equal(child.status, 0, "embedded Pi integration checks must pass");
		assert.deepEqual(snapshot(protectedPaths), before, "machine Pi settings and existing helper files must stay byte-identical");
		console.log(`ok machine Pi settings and global helper hashes unchanged (${Object.keys(before).length} protected files/absences)`);
		console.log(`pi integration evidence: ${scratch}`);
	} catch (error) { console.error(`Failed integration fixture retained: ${scratch}`); throw error; }
} else {
	const scratch = resolve(process.argv[3]!);
	const ambient = join(scratch, "ambient"), foreign = join(scratch, "foreign");
	mkdirSync(ambient, { recursive: true });
	addSkill(join(ambient, ".agents/skills"), "ambient-global", "MUST NOT LOAD GLOBAL SKILL");
	addSkill(join(ambient, ".pi/agent/skills"), "ambient-pi", "MUST NOT LOAD PI SKILL");
	addSkill(join(ambient, ".claude/skills"), "ambient-claude", "MUST NOT LOAD CLAUDE SKILL");
	addSkill(foreign, "foreign-skill", "MUST NOT LOAD EXPLICIT EXTERNAL SKILL");
	const resourceSettings = { packages: ["npm:nonexistent-thermal-integration-fixture@999.0.0"], skills: [foreign], extensions: [join(foreign, "foreign.mjs")], defaultTools: ["read", "bash", "edit", "write"] };
	put(join(ambient, ".pi/agent/settings.json"), JSON.stringify(resourceSettings));
	put(join(foreign, "foreign.mjs"), "throw new Error('Foreign extension must not execute');");
	let solverCalls = 0, networkCalls = 0, forbiddenCommands = 0;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => { networkCalls++; throw new Error("No model or network request is allowed in integration acceptance."); };
	const forks: Array<{ child: ChildProcess; path: string; options: ForkOptions; messages: string[]; helperStarted: boolean; closed: boolean }> = [];
	const originalFork = childProcess.fork, realCopyCommand = childProcess.execFileSync;
	mock.method(childProcess, "fork", (...args: any[]) => {
		const child = Reflect.apply(originalFork, childProcess, args) as ChildProcess;
		const record = { child, path: resolve(args[0]), options: args[2] as ForkOptions, messages: [] as string[], helperStarted: false, closed: false };
		forks.push(record);
		const send = child.send;
		child.send = function (...messageArgs: any[]) {
			const type = messageArgs[0]?.type;
			assert.ok(type === "describe" || type === "shutdown", `Integration acceptance must never execute desktop tools (${type}).`);
			record.messages.push(type);
			return Reflect.apply(send, child, messageArgs);
		} as typeof child.send;
		child.on("message", message => { if ((message as { type?: string }).type === "helperLaunch") record.helperStarted = true; });
		child.once("close", () => { record.closed = true; });
		return child;
	});
	// The only permitted subprocess here is the explicitly owned worker; dependency copies use the captured unmocked execFileSync.
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"] as const) mock.method(childProcess, method, () => { forbiddenCommands++; throw new Error("No solver, installer, native helper or arbitrary command is permitted in integration acceptance."); });
	syncBuiltinESMExports();
	const fsReads = fs.readFileSync, fsDirs = fs.readdirSync;
	const forbiddenReads: string[] = [];
	function guardAmbient(value: unknown) {
		if (typeof value !== "string") return;
		const path = resolve(value);
		if (path === ambient || path.startsWith(`${ambient}/`) || path === foreign || path.startsWith(`${foreign}/`) || path.includes("/.agents/")) { forbiddenReads.push(path); throw new Error(`No ambient resource read: ${path}`); }
	}
	mock.method(fs, "readFileSync", (...args: any[]) => { guardAmbient(args[0]); return Reflect.apply(fsReads, fs, args); });
	mock.method(fs, "readdirSync", (...args: any[]) => { guardAmbient(args[0]); return Reflect.apply(fsDirs, fs, args); });
	syncBuiltinESMExports();
	const engine = new Proxy({}, { get: () => async () => { solverCalls++; throw new Error("No solver or mesh operation is allowed."); } }) as SimulationEngine;
	let agent: Awaited<ReturnType<typeof createThermalAgent>> | undefined;
	let host: AgentHost | undefined;
	let relocatedTools: Awaited<ReturnType<typeof createComputerUseTools>> | undefined;
	try {
		const home = homeLayout(join(scratch, "direct")); ensureHome(home);
		const projectDir = join(home.projects, "default"), skillsDir = join(home.root, "skills"); mkdirSync(projectDir, { recursive: true });
		addSkill(skillsDir, "embedded-local", "APP LOCAL INSTRUCTIONS");
		addSkill(join(home.agent, "skills"), "user-local", "APP CUSTOM INSTRUCTIONS");
		addSkill(join(home.root, ".agents/skills"), "ancestor-foreign", "MUST NOT LOAD ANCESTOR");
		addSkill(join(projectDir, ".pi/skills"), "project-foreign", "MUST NOT LOAD PROJECT");
		put(join(home.agent, "settings.json"), JSON.stringify(resourceSettings));
		put(join(projectDir, ".pi/settings.json"), JSON.stringify(resourceSettings));
		agent = await createThermalAgent({ projectDir, agentDir: home.agent, skillsDir, engine, runtimeVersion: "v2512", sessionManager: SessionManager.inMemory(projectDir), ui: { async reviewSpec() { return { confirmed: false, feedback: "Offline fixture" }; }, async showView() {}, async chooseMesh() { return { cancelled: true } as never; } }, computerUse: { homeRoot: home.root, workerPath, helperPath, forbiddenPids: [process.pid] } });
		assert.equal(agent.computerUse, true);
		const names = agent.session.getActiveToolNames();
		const cncTools = [
			"list_topology_cases", "run_topology_study", "topology_study_status", "show_topology_candidate",
			"cancel_topology_study", "resume_topology_study", "validate_topology_candidates",
			"topology_validation_status", "cancel_topology_validation", "topology_calibration_reference",
		];
		const accelerationTools = [
			"acceleration_status", "configure_acceleration", "capture_simulation_snapshot", "export_acceleration_dataset",
			"train_acceleration_model", "validate_acceleration_model", "run_acceleration_benchmark",
		];
		const expectedTools = [
			...COMPUTER_USE_TOOL_NAMES, ...cncTools, ...accelerationTools,
			"adopt_geometry_candidate", "advise_setup", "calibrate", "check_acceptance",
			"cad_preprocessing", "check_case_export", "choose_mesh", "close_gaps", "compare_materials",
			"compute_metrics", "create_geometry_revision", "diagnose_case", "draft_report",
			"estimate_resources", "explain_case_file", "export_mapping", "find_channel_ports",
			"find_faces", "find_features", "find_gaps", "generate_case",
			"generate_report", "geometry_lineage", "get_spec", "import_mapping",
			"import_stl", "inspect_geometry", "inspect_stl", "list_case_files",
			"list_cases", "lookup_material", "measure_feature_envelope", "mesh_case",
			"mesh_study", "open_model_review", "optimize", "preflight_model", "prepare_conformal_mesh", "propose_local_interface",
			"preview_geometry_split", "preview_surface_patch", "probe_geometry", "quick_estimate",
			"read_case_file", "read_sensors", "read_skill", "read_web_source",
			"record_decision", "review_spec", "run_solver", "rve_study",
			"save_face_group", "save_fluid_material", "save_material", "search_web",
			"set_analysis_plan", "show_view", "simplify_geometry", "start_study",
			"study_status", "uncertainty_study", "update_spec", "verify_results",
			"workflow_status",
		];
		assert.deepEqual([...names].sort(), expectedTools.sort(), "The embedded session must expose exactly the reviewed tools");
		assert.deepEqual([...agent.session.getCallableToolNames()].sort(), [...names].sort());
		for (const name of ["read", "bash", "edit", "write"]) assert.ok(!names.includes(name), `Builtin ${name} must stay disabled`);
		assert.deepEqual(agent.session.resourceLoader.getSkills().skills.map(item => item.name).sort(), ["embedded-local", "user-local"]);
		assert.match(agent.session.systemPrompt, /read_skill/); assert.match(agent.session.systemPrompt, /embedded-local/);
		assert.doesNotMatch(agent.session.systemPrompt, /ambient-global|project-foreign|ancestor-foreign|foreign-skill/);
		const reader = agent.session.getToolDefinition("read_skill")!; assert.ok(reader);
		const allowed = await agent.session.extensionRunner.emitToolCall({ type: "tool_call", toolCallId: "fixture-read", toolName: "read_skill", input: { name: "embedded-local" } } as Parameters<typeof agent.session.extensionRunner.emitToolCall>[0]);
		assert.ok(!allowed?.block);
		const read = await reader.execute("fixture-read", { name: "embedded-local" }, undefined, undefined, agent.session.extensionRunner.createToolContext("fixture-read", undefined));
		assert.ok(read.content.some(item => item.type === "text" && /APP LOCAL INSTRUCTIONS/.test(item.text)));
		for (const [name, input] of [["generate_case", {}], ["run_solver", { action: "start" }], ["bash", { command: "true" }]] as const) {
			const blocked = await agent.session.extensionRunner.emitToolCall({ type: "tool_call", toolCallId: `blocked-${name}`, toolName: name, input } as Parameters<typeof agent.session.extensionRunner.emitToolCall>[0]);
			assert.equal(blocked?.block, true, `${name} must remain gated`);
		}
		assert.equal(solverCalls, 0);
		const directWorker = forks.at(-1)!; assert.ok(directWorker.child.pid); assert.equal(directWorker.closed, false);
		await agent.dispose(); agent = undefined; assert.equal(directWorker.closed, true);
		console.log(`ok actual embedded Pi registers ${names.length} tools including computer-use, read_skill and the CNC study tools; thermal approval/run gates remain closed`);

		const hostHome = homeLayout(join(scratch, "host")); ensureHome(hostHome);
		const resources = { ...resolveResources(false, "", repo), skills: skillsDir };
		host = new AgentHost(hostHome, resources, { agentEvent() {}, reviewRequest() {}, meshRequest() {}, view() {} });
		await host.open("default");
		assert.equal((await host.status()).computerUse?.available, true);
		const firstTask = host.tasks().activeId, firstWorker = forks.at(-1)!;
		await host.taskAction({ kind: "create", title: "Independent integration task" });
		assert.equal(firstWorker.closed, true); const secondWorker = forks.at(-1)!; assert.notEqual(secondWorker.child.pid, firstWorker.child.pid);
		await host.taskAction({ kind: "switch", id: firstTask }); assert.equal(secondWorker.closed, true); const thirdWorker = forks.at(-1)!;
		await host.open("other-project"); assert.equal(thirdWorker.closed, true); const fourthWorker = forks.at(-1)!;
		await host.dispose(); host = undefined; assert.equal(fourthWorker.closed, true);
		assert.ok(forks.every(item => item.closed));
		console.log("ok actual AgentHost task creation/switch, project change and disposal close each replaced worker without touching production");

		const bundle = join(scratch, "relocated", "ThermalSim.app"), resourcesRoot = join(bundle, "Contents", "Resources"), appRoot = join(resourcesRoot, "app");
		mkdirSync(join(appRoot, "dist", "app"), { recursive: true }); copyFileSync(workerPath, join(appRoot, "dist", "app", "computer-use-worker.mjs"));
		cpSync(join(repo, "dist/app/computer-use"), join(resourcesRoot, "computer-use"), { recursive: true });
		addSkill(join(resourcesRoot, "skills"), "packaged-local", "MOVED APPLICATION SKILL");
		const copy = copyRuntimeDependencies(appRoot, realCopyCommand);
		const movedHome = homeLayout(join(scratch, "relocated", "app-data")); ensureHome(movedHome);
		const movedProject = join(movedHome.projects, "default"); mkdirSync(movedProject, { recursive: true });
		const packaged = resolveResources(true, resourcesRoot, appRoot); assert.ok(packaged.computerUse);
		for (const path of [packaged.computerUse.workerPath, packaged.computerUse.helperPath, packaged.skills]) { assert.ok(path.startsWith(join(scratch, "relocated"))); assert.ok(existsSync(path)); assert.ok(!lstatSync(path).isSymbolicLink()); }
		assert.ok(!readFileSync(packaged.computerUse.workerPath, "utf8").includes(repo), "Worker bundle must contain no original checkout path.");
		relocatedTools = await createComputerUseTools({ ...packaged.computerUse, projectDir: movedProject, agentDir: movedHome.agent, homeRoot: movedHome.root, forbiddenPids: [process.pid] });
		assert.deepEqual(relocatedTools.tools.map(tool => tool.name).sort(), [...COMPUTER_USE_TOOL_NAMES].sort());
		const movedWorker = forks.at(-1)!;
		assert.equal(movedWorker.path, packaged.computerUse.workerPath);
		assert.equal(movedWorker.options.cwd, movedProject);
		assert.equal(movedWorker.options.env?.HOME, join(movedHome.root, "data", "computer-use", "home"));
		assert.equal(movedWorker.options.env?.NODE_PATH, undefined);
		assert.ok(!JSON.stringify(movedWorker.options).includes(repo), "Moved worker cwd/config/environment must not refer to the source checkout.");
		assert.ok(movedWorker.options.env?.HOME !== ambient);
		await relocatedTools.dispose(); relocatedTools = undefined; assert.equal(movedWorker.closed, true);
		assert.ok(forks.every(item => item.closed && !item.helperStarted && item.messages.every(message => message === "describe" || message === "shutdown")));
		assert.equal(networkCalls, 0); assert.equal(solverCalls, 0); assert.equal(forbiddenCommands, 0); assert.deepEqual(forbiddenReads, []);
		console.log(`ok actual moved .app Resources layout describes all 11 upstream tools using ${copy.packages} private dependency packages (${(copy.bytes / 1024 / 1024).toFixed(1)} MiB, ${copy.cloned ? "APFS clone" : "plain-copy fallback"}); no source symlinks, helper launch, desktop/model/network/solver calls`);
		put(join(scratch, "acceptance.json"), JSON.stringify({ toolCount: names.length, computerUseTools: COMPUTER_USE_TOOL_NAMES.length, workerCount: forks.length, allWorkersClosed: forks.every(item => item.closed), packageCopy: copy, networkCalls, solverCalls, forbiddenCommands, forbiddenReads, helperLaunches: forks.filter(item => item.helperStarted).length }, null, 2));
	} finally {
		await relocatedTools?.dispose(); await agent?.dispose(); await host?.dispose();
		globalThis.fetch = originalFetch; mock.restoreAll(); syncBuiltinESMExports();
	}
}

/** Clone installed production dependency closure, excluding docs/types/maps/native helper copies. No install scripts run. */
function copyRuntimeDependencies(appRoot: string, copyCommand: typeof execFileSync): { packages: number; bytes: number; cloned: boolean } {
	const modules = join(repo, "node_modules"), destinations = join(appRoot, "node_modules");
	const pending = ["@injaneity/pi-computer-use", "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "jiti", "typebox"].map(name => join(modules, name));
	const packages = new Set<string>();
	while (pending.length) {
		const directory = pending.pop()!; if (packages.has(directory)) continue; packages.add(directory);
		const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
		const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies } as Record<string, string>;
		for (const name of Object.keys(dependencies)) {
			let base = directory, found: string | undefined;
			while (true) { const candidate = join(base, "node_modules", name); if (existsSync(join(candidate, "package.json"))) { found = candidate; break; } const parent = dirname(base); if (parent === base) break; base = parent; }
			if (found) { assert.ok(found.startsWith(`${modules}/`), "All copied dependencies must belong to this application's installed node_modules."); pending.push(found); }
			else if (!(name in (manifest.optionalDependencies ?? {}))) throw new Error(`Missing installed production dependency ${name}`);
		}
	}
	let cloned = process.platform === "darwin", bytes = 0;
	const excluded = new Set(["node_modules", "docs", "examples", "tests", "test", "native", "prebuilt", ".git"]);
	function trim(directory: string): void {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (excluded.has(entry.name) || /(?:\.map|\.d\.[cm]?ts)$/.test(entry.name)) { rmSync(path, { recursive: true, force: true }); continue; }
			assert.ok(!entry.isSymbolicLink(), `Copied runtime dependency must not point to the original checkout: ${path}`);
			if (entry.isDirectory()) trim(path); else if (entry.isFile()) bytes += statSync(path).size;
		}
	}
	for (const source of [...packages].sort((a, b) => a.split(sep).length - b.split(sep).length)) {
		const target = join(destinations, relative(modules, source)); mkdirSync(dirname(target), { recursive: true });
		if (cloned) {
			try { copyCommand("/bin/cp", ["-cR", source, target], { stdio: "pipe", timeout: 15_000 }); }
			catch { rmSync(target, { recursive: true, force: true }); cloned = false; cpSync(source, target, { recursive: true }); }
		} else cpSync(source, target, { recursive: true });
		trim(target);
	}
	return { packages: packages.size, bytes, cloned };
}
