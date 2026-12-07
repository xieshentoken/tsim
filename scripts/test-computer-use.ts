/** Real extension schemas and isolated process/permission/Stop boundaries; no desktop or provider calls. */
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createJiti } from "jiti";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { ComputerUseClient, type ComputerUseOptions } from "../src/agent/computer-use/client.ts";
import { createComputerUseTools, COMPUTER_USE_TOOL_NAMES } from "../src/agent/computer-use/tools.ts";
import { ComputerUseTargetPolicy } from "../src/agent/computer-use/target-policy.ts";
import { guardHelperCancellation, stopOwnedHelper } from "../src/agent/computer-use/helper-transport.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "thermal-cu-test-"));
const workerPath = join(scratch, "worker.mjs");
symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"), "dir");
await build({ entryPoints: [join(root, "src/agent/computer-use/worker.ts")], outfile: workerPath, bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", logLevel: "silent" });
const projectDir = join(scratch, "project"); mkdirSync(projectDir);
const options: ComputerUseOptions = { projectDir, agentDir: join(scratch, "data", "agent"), homeRoot: scratch, workerPath, helperPath: join(scratch, "absent-helper.app"), forbiddenPids: [99991] };
const real = await createComputerUseTools(options);
writeFileSync(join(scratch, "real-tool-descriptions.json"), JSON.stringify(real.tools.map(({ name, label, description, parameters, promptSnippet, promptGuidelines }) => ({ name, label, description, parameters, promptSnippet, promptGuidelines }))));
try {
	assert.deepEqual(real.tools.map(tool => tool.name).sort(), [...COMPUTER_USE_TOOL_NAMES].sort());
	assert.ok(real.tools.every(tool => tool.executionMode === "sequential"));
	const act = real.tools.find(tool => tool.name === "act_ui")!;
	const args = { stateId: "unobserved", actions: [{ action: "click", x: 1, y: 2 }] };
	assert.deepEqual(validateToolArguments(act, { type: "toolCall", id: "validation", name: act.name, arguments: args }), args);
	assert.throws(() => validateToolArguments(act, { type: "toolCall", id: "invalid", name: act.name, arguments: { actions: [] } }), /Validation failed/);
	await assert.rejects(act.execute("unobserved", args, undefined, undefined, {} as Parameters<typeof act.execute>[4]), /Observe the target/);
	assert.equal(existsSync(options.helperPath), false, "schema loading must not install or launch a native helper");
} finally { await real.dispose(); }
console.log("ok app-owned upstream package loads all 11 real schemas; JSON schemas validate and no helper/model starts");

const policy = new ComputerUseTargetPolicy([99991]);
policy.after("find_roots", {}, { details: { windows: [{ windowRef: "@r1", pid: 99991 }, { windowRef: "@r2", pid: 99992 }] } });
assert.throws(() => policy.before("observe_ui", { root: "@r1" }), /ThermalSim itself/);
assert.throws(() => policy.after("observe_ui", {}, { details: { target: { pid: 99991 }, capture: { stateId: "self" } } }), /ThermalSim itself/);
assert.throws(() => policy.before("act_ui", { stateId: "self" }), /ThermalSim itself/);
assert.throws(() => policy.before("act_ui", { stateId: "unknown" }), /Observe the target/);
policy.after("observe_ui", { root: "@r2" }, { details: { target: { pid: 99992 }, capture: { stateId: "external" } } });
policy.before("act_ui", { stateId: "external" });
policy.after("wait_for", { stateId: "external" }, { details: { stateId: "successor" } });
policy.before("act_ui", { stateId: "successor" });
policy.after("launch_browser", {}, { details: { kind: "browser_page", stateId: "managed-browser", root: { ref: "@r3" } } });
policy.before("navigate_browser", { stateId: "managed-browser" });
console.log("ok protected host roots, frontmost host observations, guessed states and successor-state policy");

let nativeRequests = 0;
const oldSocket = process.env.PI_CU_SOCKET_PATH;
process.env.PI_CU_SOCKET_PATH = join(scratch, "unconnected-private-test.sock");
try {
	const require = createRequire(import.meta.url);
	const jiti = createJiti(import.meta.url, { moduleCache: true, fsCache: false });
	const backend = await jiti.import<{ macosBackend: { act(request: unknown, options: { signal: AbortSignal }): Promise<unknown> } }>(require.resolve("@injaneity/pi-computer-use/src/platform/macos/backend.ts"));
	const native = await jiti.import<{ macosHelper: Parameters<typeof guardHelperCancellation>[0] & { launchDaemon(signal?: AbortSignal): Promise<void>; restart(signal?: AbortSignal): Promise<void> } }>(require.resolve("@injaneity/pi-computer-use/src/platform/macos/helper.ts"));
	// Replace only the external transport: exercise the real upstream backend and its shared helper.
	let nativeRunning = true;
	let nativeLaunches = 0;
	native.macosHelper.daemonCommand = async <T>(command: string) => {
		if (!nativeRunning) throw new Error("fixture daemon stopped");
		if (command === "act") nativeRequests++;
		if (command === "shutdown") nativeRunning = false;
		return { outcome: "worked" } as T;
	};
	native.macosHelper.launchDaemon = async signal => { signal?.throwIfAborted(); nativeLaunches++; nativeRunning = true; };
	guardHelperCancellation(native.macosHelper);
	const firstRequest = new AbortController();
	const request = { lookId: "fixture", pid: 99992, action: "click", target: { x: 1, y: 2 }, params: {} };
	await backend.macosBackend.act(request, { signal: firstRequest.signal });
	firstRequest.abort(new Error("cancelled before the next native action"));
	await assert.rejects(backend.macosBackend.act(request, { signal: firstRequest.signal }), /cancelled before/);
	await native.macosHelper.restart();
	assert.equal(nativeLaunches, 1); assert.equal(nativeRunning, true, "Recheck must relaunch only the application's native helper");
} finally { if (oldSocket === undefined) delete process.env.PI_CU_SOCKET_PATH; else process.env.PI_CU_SOCKET_PATH = oldSocket; }
assert.equal(nativeRequests, 1, "cancelled retries must not reach the native transport");
console.log("ok real upstream backend shares the guarded helper and blocks cancelled native retries");

const fixturePath = join(scratch, "fixture.mjs");
writeFileSync(fixturePath, `import {appendFileSync,readFileSync} from 'node:fs';
const config=JSON.parse(process.env.THERMAL_COMPUTER_USE_WORKER_CONFIG);
const log=(event)=>appendFileSync(config.homeRoot+'/events.jsonl',JSON.stringify(event)+'\\n');
const selections=new Map();
const send=(m)=>process.connected&&process.send(m);
process.on('message',(m)=>{
 if(m.type==='describe'){send({type:'result',id:m.id,value:JSON.parse(readFileSync(config.homeRoot+'/real-tool-descriptions.json','utf8'))});return;}
 if(m.type==='cancel'){log({type:'cancel',id:m.id});return;}
 if(m.type==='selectResult'){const request=selections.get(m.id);if(request){send({type:'result',id:request,value:{content:[{type:'text',text:m.value??'cancelled'}]}});selections.delete(m.id);}return;}
 if(m.type==='shutdown'){log({type:'shutdown'});process.exit(0);}
 if(m.type==='execute'){
  log({type:'execute',tool:m.tool,id:m.id});
  if(m.tool==='crash')process.exit(7);
  if(m.tool==='wait')return;
  if(m.tool==='select'){const id='select-'+m.id;selections.set(id,m.id);send({type:'select',id,requestId:m.id,title:'Permission fixture',options:['Recheck','Cancel']});return;}
  if(m.tool==='act_ui'){send({type:'result',id:m.id,value:{content:[{type:'text',text:'Executed fixture action'}],details:{tool:'act_ui',capture:{stateId:m.args.stateId+'-successor'},execution:{outcome:m.args.stateId==='not-applied'?'didnt':'worked'}}}});return;}
  send({type:'result',id:m.id,value:{content:[{type:'text',text:JSON.stringify({home:process.env.HOME,agent:process.env.PI_CODING_AGENT_DIR,socket:process.env.PI_CU_SOCKET_PATH,helper:process.env.PI_COMPUTER_USE_HELPER_APP_PATH,secretPresent:process.env.THERMAL_TEST_SECRET!==undefined,foreignConfig:process.env.PI_COMPUTER_USE_CURSOR_OVERLAY,config})}]}});
 }
});
`);

function events(): Array<{ type: string; tool?: string }> {
	return existsSync(join(scratch, "events.jsonl")) ? readFileSync(join(scratch, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}
async function until(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (!predicate()) { if (Date.now() > deadline) throw new Error("Timed out waiting for fixture"); await new Promise(resolve => setTimeout(resolve, 10)); }
}
const previous = { secret: process.env.THERMAL_TEST_SECRET, overlay: process.env.PI_COMPUTER_USE_CURSOR_OVERLAY, socket: process.env.PI_CU_SOCKET_PATH };
process.env.THERMAL_TEST_SECRET = "fixture-must-not-be-inherited";
process.env.PI_COMPUTER_USE_CURSOR_OVERLAY = "foreign-config";
process.env.PI_CU_SOCKET_PATH = "/tmp/foreign-pi.sock";
const fixtureOptions = { ...options, workerPath: fixturePath };
let selected = 0;
const client = new ComputerUseClient({ ...fixtureOptions, onSelect: async (title, choices, signal) => { selected++; assert.equal(title, "Permission fixture"); assert.deepEqual(choices, ["Recheck", "Cancel"]); assert.equal(signal.aborted, false); return "Recheck"; } });
let socketDirectory = "";
try {
	const response = await client.execute("environment", {});
	const text = response.content.find(part => part.type === "text"); assert.ok(text?.type === "text");
	const observed = JSON.parse(text.text);
	assert.equal(observed.home, join(scratch, "data", "computer-use", "home"));
	assert.equal(observed.agent, options.agentDir); assert.equal(observed.helper, options.helperPath);
	assert.equal(observed.secretPresent, false); assert.equal(observed.foreignConfig, undefined);
	assert.notEqual(observed.socket, "/tmp/foreign-pi.sock");
	socketDirectory = resolve(observed.socket, "..");
	assert.equal(lstatSync(socketDirectory).mode & 0o777, 0o700);
	assert.ok(Buffer.byteLength(observed.socket) < 104);
	const choice = await client.execute("select", {});
	assert.deepEqual(choice.content, [{ type: "text", text: "Recheck" }]); assert.equal(selected, 1);
	const controller = new AbortController();
	const cancelled = assert.rejects(client.execute("wait", {}, controller.signal), /aborted/);
	await until(() => events().some(event => event.tool === "wait")); controller.abort(); await cancelled;
	await until(() => events().some(event => event.type === "cancel"));
	const closed = assert.rejects(client.execute("wait", {}), /session closed/);
	await client.dispose(); await closed;
	assert.equal(existsSync(socketDirectory), false);
	assert.ok(events().some(event => event.type === "shutdown"));
	await assert.rejects(client.execute("environment", {}), /closed/);
} finally {
	await client.dispose();
	for (const [key, value] of [["THERMAL_TEST_SECRET", previous.secret], ["PI_COMPUTER_USE_CURSOR_OVERLAY", previous.overlay], ["PI_CU_SOCKET_PATH", previous.socket]] as const) {
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
}
console.log("ok private HOME/agent/helper/socket, environment isolation, permission choice, Stop and orderly cleanup");

const publicTools = await createComputerUseTools(fixtureOptions);
try {
	const act = publicTools.tools.find(tool => tool.name === "act_ui")!;
	const actions = [{ action: "click", x: 1, y: 2 }];
	await assert.rejects(act.execute("not-applied", { stateId: "not-applied", actions }, undefined, undefined, {} as never), /Desktop action was not applied.*act_ui.*not-applied-successor.*Observe the target again/);
	const applied = await act.execute("applied", { stateId: "applied", actions }, undefined, undefined, {} as never);
	assert.deepEqual(applied.details, { tool: "act_ui", capture: { stateId: "applied-successor" }, execution: { outcome: "worked" } });
	const observe = publicTools.tools.find(tool => tool.name === "observe_ui")!;
	const ordinary = await observe.execute("ordinary", {}, undefined, undefined, {} as never);
	assert.ok(ordinary.content.some(item => item.type === "text" && JSON.parse(item.text).agent === options.agentDir));
} finally { await publicTools.dispose(); }
console.log("ok public tool factory reports native didnt actions as failures with state context; successful actions and observations retain their results");

const crash = new ComputerUseClient(fixtureOptions);
await assert.rejects(crash.execute("crash", {}), /worker exited \(7\)/);
await crash.dispose();
const absentWorker = new ComputerUseClient({ ...fixtureOptions, projectDir: join(scratch, "missing-project") });
await assert.rejects(absentWorker.describe(), /ENOENT|worker exited/); await absentWorker.dispose();
console.log("ok worker crash and spawn failure reject pending calls and close without hanging");

const helper = join(scratch, "owned.app"); mkdirSync(join(helper, "Contents", "MacOS"), { recursive: true });
const executable = join(helper, "Contents", "MacOS", "bridge"); writeFileSync(executable, "fixture executable, never run\n");
const socket = join(scratch, "helper.sock");
let shutdowns = 0;
let rejectShutdown = false;
let pathReturned = join(scratch, "foreign-helper"); writeFileSync(pathReturned, "foreign fixture\n");
const server = net.createServer(connection => {
	let buffer = ""; connection.setEncoding("utf8"); connection.on("data", chunk => {
		buffer += chunk; if (!buffer.includes("\n")) return;
		const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
		if (request.cmd === "shutdown") shutdowns++;
		if (request.cmd === "shutdown" && rejectShutdown) { connection.end(`${JSON.stringify({ ok: false, error: { message: "fixture shutdown failure" } })}\n`); return; }
		connection.end(`${JSON.stringify({ ok: true, result: request.cmd === "diagnostics" ? { executablePath: pathReturned } : {} })}\n`);
	});
});
await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
try {
	assert.equal(await stopOwnedHelper(socket, helper), false); assert.equal(shutdowns, 0);
	pathReturned = executable;
	rejectShutdown = true;
	assert.equal(await stopOwnedHelper(socket, helper), false); assert.equal(shutdowns, 1, "a live daemon's shutdown failure must not count as cleanup");
	rejectShutdown = false;
	assert.equal(await stopOwnedHelper(socket, helper), true); assert.equal(shutdowns, 2);
} finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
console.log("ok native shutdown requires the exact application-owned helper executable; foreign helper untouched");
console.log(`computer-use evidence: ${scratch}`);
