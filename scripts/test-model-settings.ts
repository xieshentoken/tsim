/** Real host/runtime preferences and context accounting, with an offline stream boundary. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { createThermalAgent } from "../src/agent/session.ts";

process.env.PI_OFFLINE = "1";
let requests=0;
globalThis.fetch=async()=>{requests++;throw new Error("Network is forbidden in model-settings tests");};
const connectionActions: string[] = [];
const home=homeLayout(mkdtempSync(join(tmpdir(),"thermal-model-settings-")));ensureHome(home);
writeFileSync(join(home.agent,"models.json"),JSON.stringify({providers:{fixture:{api:"openai-completions",baseUrl:"http://127.0.0.1:9/v1",apiKey:"offline-placeholder",models:[
	{id:"reasoner-a",name:"Reasoner A",reasoning:true,contextWindow:128000,maxTokens:4096,thinkingLevelMap:{off:null,minimal:null,low:"low",medium:"medium",high:"high",xhigh:null,max:null}},
	{id:"reasoner-b",name:"Reasoner B",reasoning:true,contextWindow:256000,maxTokens:4096,thinkingLevelMap:{off:null,minimal:null,low:null,medium:null,high:"high",xhigh:"xhigh",max:"max"}},
	{id:"plain",name:"Plain",reasoning:false,contextWindow:32768,maxTokens:4096},
]}}}));
const events:AgentEvent[]=[];
const resources=resolveResources(false,"",resolve("."));
const make=()=>new AgentHost(home,resources,{agentEvent:e=>events.push(e),view(){},reviewRequest(){},meshRequest(){},
	async chatGPTConnection(action) {
		connectionActions.push(action);
		return { status: "unconfigured", message: "Open ChatGPT collaboration to configure the connection.", openPanel: true };
	},
});
let host=make();await host.open("default");
let status=await host.status();
assert.deepEqual(status.models.find(m=>m.id==="reasoner-a")?.supportedEfforts,["low","medium","high"]);
assert.deepEqual(status.models.find(m=>m.id==="reasoner-b")?.supportedEfforts,["high","xhigh","max"]);
assert.deepEqual(status.models.find(m=>m.id==="plain")?.supportedEfforts,["off"]);
await host.selectModel("fixture","reasoner-a","low");
await host.selectModel("fixture","reasoner-b","max");
await host.selectModel("fixture","reasoner-a");assert.equal((await host.status()).model?.effort,"low");
await host.selectModel("fixture","plain");assert.equal((await host.status()).model?.effort,"off");
await host.selectModel("fixture","reasoner-a");
const settingsFile=join(home.agent,"settings.json"),before=readFileSync(settingsFile,"utf8");
await assert.rejects(host.selectModel("fixture","reasoner-a","max"),/not supported/);
await assert.rejects(host.selectModel("fixture","plain","high"),/not supported/);
await assert.rejects(host.selectModel("fixture","missing","high"),/Unknown model/);
assert.equal(readFileSync(settingsFile,"utf8"),before);
assert.equal((await host.status()).model?.id,"reasoner-a");
console.log("ok catalog capability detection, independent per-model effort and rejection without config mutation");

const taskId=status.taskId;await host.dispose();host=make();await host.open("default");status=await host.status();
assert.equal(status.model?.id,"reasoner-a");assert.equal(status.model?.effort,"low");assert.equal(status.taskId,taskId);assert.equal(host.history().length,0);
assert.equal(status.models.find(m=>m.id==="reasoner-b")?.effort,"max");
assert.equal(JSON.parse(readFileSync(settingsFile,"utf8")).modelThinkingLevels["fixture/reasoner-a"],"low");
console.log("ok model + effort survive an empty-conversation restart in the app's existing SDK settings");

const selecting=host.selectModel("fixture","reasoner-a","medium");
await assert.rejects(host.selectModel("fixture","reasoner-b","max"),/Wait/);
await selecting;await host.selectModel("fixture","reasoner-a","high");
// Replace only the external stream; run real session orchestration, persistence and usage estimation.
const agent=(host as unknown as {agent:Awaited<ReturnType<typeof createThermalAgent>>}).agent;
const requestedEfforts:unknown[]=[];
let inputTokens=12000;
agent.session.agent.streamFunction=(model,_context,options)=>{
	requestedEfforts.push(options?.reasoning);
	const stream=createAssistantMessageEventStream();
	const message:AssistantMessage={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"text",text:"Offline fixture response"}],stopReason:"stop",timestamp:Date.now(),usage:{input:inputTokens,output:100,cacheRead:2000,cacheWrite:500,totalTokens:inputTokens+2600,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
	queueMicrotask(()=>{stream.push({type:"start",partial:message});stream.push({type:"done",reason:"stop",message});stream.end();});return stream;
};
await host.prompt("Offline context check");status=await host.status();
assert.deepEqual(requestedEfforts,["high"]);
assert.equal(status.contextUsage?.tokens,14600);assert.equal(status.contextUsage?.contextWindow,128000);assert.equal(status.contextUsage?.percent,14600/128000*100);
assert.ok(events.some(e=>e.kind==="modelState"&&e.contextUsage?.tokens===14600&&e.taskId===taskId&&e.model?.effort==="high"));
inputTokens=5000;await host.prompt("Second offline context check");assert.equal((await host.status()).contextUsage?.tokens,7600,"context is the latest usage, not cumulative billing");
agent.session.sessionManager.appendCompaction("Offline compacted summary",null,7600);agent.session.refreshContext();
assert.equal((await host.status()).contextUsage?.tokens,null);assert.equal((await host.status()).contextUsage?.percent,null);
await host.prompt("Post-compaction offline check");assert.equal((await host.status()).contextUsage?.tokens,7600);
console.log("ok chosen effort reaches the request; live context includes cache tokens, avoids cumulative totals and handles compaction unknown state");

const historyLength=host.history().length;
await host.dispose();host=make();await host.open("default");
assert.equal((await host.status()).model?.effort,"high");assert.equal(host.history().length,historyLength);
await host.taskAction({kind:"create",title:"Independent context"});status=await host.status();
assert.equal(status.model?.effort,"high");assert.equal(status.contextUsage?.tokens,0);
await host.selectModel("fixture","reasoner-a","low");
await host.taskAction({kind:"switch",id:taskId!});assert.equal((await host.status()).contextUsage?.tokens,7600);
assert.equal((await host.status()).model?.effort,"low","the saved per-model preference supersedes an older conversation effort entry");
await host.taskAction({kind:"create",title:"Chat command test"});
const commandAgent=(host as unknown as {agent:Awaited<ReturnType<typeof createThermalAgent>>}).agent;
const commandSession=commandAgent.session;
const advertisedTools: number[] = [];
commandSession.agent.streamFunction=(model,context)=>{
	const tools = new Set<string>();
	for (const message of context.messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	}
	advertisedTools.push(tools.size);
	const stream=createAssistantMessageEventStream();
	const message:AssistantMessage={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"text",text:"Offline conversation summary"}],stopReason:"stop",timestamp:Date.now(),usage:{input:9000,output:100,cacheRead:0,cacheWrite:0,totalTokens:9100,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
	queueMicrotask(()=>{stream.push({type:"start",partial:message});stream.push({type:"done",reason:"stop",message});stream.end();});return stream;
};
await assert.rejects(host.prompt("/recap"),/Start a conversation/);
await assert.rejects(host.prompt("/compact"),/Nothing to compact/);
await assert.rejects(host.prompt("/recap",{taskId:host.tasks().activeId,ids:["fixture"]}),/separately/);
assert.deepEqual(advertisedTools,[]);
await host.prompt("Discuss the thermal boundary conditions.");
const beforeRecap=commandSession.getActiveToolNames();
await host.prompt("/recap");
assert.deepEqual(advertisedTools,[beforeRecap.length,0]);
assert.deepEqual(commandSession.getActiveToolNames(),beforeRecap);
assert.ok(host.history().some(item=>item.kind==="user"&&item.text==="/recap"));
assert.ok(host.history().some(item=>item.kind==="assistant"&&item.text==="Offline conversation summary"));
const historyBeforeCompact=host.history().filter(item=>item.kind==="user");
commandSession.settingsManager.applyOverrides({compaction:{keepRecentTokens:64}});
await host.prompt("/compact");
assert.equal(commandSession.sessionManager.getBranch().filter(entry=>entry.type==="compaction").length,1);
assert.deepEqual(host.history().filter(item=>item.kind==="user"),historyBeforeCompact);
assert.ok(host.history().some(item=>item.kind==="notice"&&item.text.startsWith("Context compacted.")));
console.log("ok native Pi compaction keeps complete history; recap uses the model without tools; commands reject attachments and empty sessions");
await host.taskAction({kind:"create",title:"ChatGPT connection tool"});
const connectionAgent = (host as unknown as {agent: Awaited<ReturnType<typeof createThermalAgent>>}).agent;
assert.ok(connectionAgent.session.getActiveToolNames().includes("manage_chatgpt_connection"));
let toolRequested = false;
connectionAgent.session.agent.streamFunction = model => {
	const stream = createAssistantMessageEventStream();
	const request = !toolRequested;
	toolRequested = true;
	const message: AssistantMessage = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id,
		content: request ? [{ type: "toolCall", name: "manage_chatgpt_connection", id: "fixture-connection", arguments: { action: "connect" } }]
			: [{ type: "text", text: "Configure ChatGPT collaboration in ThermalSim to continue." }],
		stopReason: request ? "toolUse" : "stop", timestamp: Date.now(),
		usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	queueMicrotask(() => { stream.push({type:"start", partial:message}); stream.push({type:"done", reason:request ? "toolUse" : "stop", message}); stream.end(); });
	return stream;
};
await assert.rejects(host.prompt("/chatgpt connect fixture-key"), /Use \/chatgpt/);
assert.deepEqual(connectionActions, []);
assert.equal(toolRequested, false);
await host.prompt("请帮我连接 ThermalSim 和 ChatGPT。");
assert.deepEqual(connectionActions, ["connect"]);
assert.ok(host.history().some(item => item.kind === "tool" && item.name === "manage_chatgpt_connection" &&
	item.summary?.includes("Open ChatGPT collaboration")));
console.log("ok real Pi session advertises and dispatches the narrow connection tool; malformed slash commands stay local");
await host.dispose();assert.equal(requests,0);
console.log("ok saved conversation + task switching restore the appropriate effort and context; zero network/model/solver requests");
