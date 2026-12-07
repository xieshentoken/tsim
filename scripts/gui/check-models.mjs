import { chooseOption, optionsIn } from "./select.mjs";
import assert from "node:assert/strict";

export async function checkModels(page,capture,record) {
	const models=[
		{provider:"fixture",id:"reasoner-a",name:"Reasoner A with a deliberately long model name",reasoning:true,supportedEfforts:["low","medium","high"],effort:"low",contextWindow:128000},
		{provider:"fixture",id:"reasoner-b",name:"Reasoner B",reasoning:true,supportedEfforts:["high","xhigh","max"],effort:"max",contextWindow:256000},
		{provider:"fixture",id:"plain",name:"Plain model",reasoning:false,supportedEfforts:["off"],effort:"off",contextWindow:32768},
	];
	await page.evaluate(models=>window.__thermalQA.trigger("model-catalog",{models,model:models[0],contextUsage:{tokens:32000,contextWindow:128000,percent:25}}),models);
	await page.reload();
	const footer=page.getByRole("group",{name:"Model and context usage",exact:true});
	await footer.getByText(models[0].name,{exact:true}).waitFor();assert.match(await footer.textContent(),/Low.*Context ~25.0%.*32K \/ 128K/s);
	const draft=page.getByRole("textbox",{name:"Message the assistant",exact:true});await draft.fill("Keep this draft while model settings change");
	await page.getByRole("button",{name:"Open settings",exact:true}).click();
	const effort=page.getByRole("combobox",{name:"Thinking effort",exact:true});
	assert.deepEqual((await optionsIn(effort)).map(option=>option.value),["low","medium","high"]);
	await chooseOption(effort, "high");await page.waitForFunction(()=>document.querySelector('.composer-effort')?.textContent==='High');
	const calls=await page.evaluate(()=>window.__thermalQA.calls());assert.deepEqual(calls.filter(c=>c.name==="selectModel").at(-1).args,["fixture","reasoner-a","high"]);
	assert.equal(calls.filter(c=>c.name==="prompt").length,0);await capture("effort-settings.png");
	const selection=page.getByRole("combobox",{name:"Selected model",exact:true});
	await chooseOption(selection, "fixture/reasoner-b");await page.waitForFunction(()=>document.querySelector('[aria-label="Thinking effort"]').dataset.value==='max');
	assert.deepEqual((await optionsIn(effort)).map(option=>option.value),["high","xhigh","max"]);
	await chooseOption(selection, "fixture/reasoner-a");await page.waitForFunction(()=>document.querySelector('[aria-label="Thinking effort"]').dataset.value==='high');
	assert.match((await optionsIn(selection)).find(option => option.value === "fixture/reasoner-b").label, /Reasoner B · Max/);
	await chooseOption(selection, "fixture/plain");await page.waitForFunction(()=>document.querySelector('[aria-label="Thinking effort"]').disabled);
	assert.equal(await effort.getAttribute("data-value"),"off");await footer.getByText("No reasoning",{exact:true}).waitFor();
	await chooseOption(selection, "fixture/reasoner-a");await effort.waitFor();
	await page.evaluate(()=>window.__thermalQA.setFailure("selectModel"));await chooseOption(effort, "medium");await page.getByRole("alert").filter({hasText:"selectModel"}).waitFor();assert.equal(await effort.getAttribute("data-value"),"high");
	await page.evaluate(()=>window.__thermalQA.setFailure(""));await page.getByRole("button",{name:"Close settings",exact:true}).click();
	assert.equal(await draft.inputValue(),"Keep this draft while model settings change");
	record("capability-aware effort menus, per-model labels/restoration, non-reasoning fallback, save errors and draft preservation");
	const state=async(taskId,usage)=>page.evaluate(({taskId,usage,model})=>window.__thermalQA.trigger("agent",{kind:"modelState",project:"default",taskId,model,contextUsage:usage}),{taskId,usage,model:{...models[0],effort:"high"}});
	await state("fixture-a",{tokens:64000,contextWindow:128000,percent:50});await footer.getByText(/Context ~50.0%/).waitFor();
	await state("another-task",{tokens:120000,contextWindow:128000,percent:93.75});assert.match(await footer.textContent(),/~50.0%/);
	await state("fixture-a",{tokens:null,contextWindow:128000,percent:null});await footer.getByText("Context — / 128K",{exact:true}).waitFor();
	await state("fixture-a",{tokens:130000,contextWindow:128000,percent:101.5625});await footer.getByText(/Context ~101.6%/).waitFor();
	await state("fixture-a",{tokens:64000,contextWindow:128000,percent:50});await capture("composer-status.png");
	record("live context percentages/token counts, unknown usage after compaction, overflow and stale-task event rejection");
	const separator=page.getByRole("separator",{name:"Resize assistant and workspace",exact:true});await separator.focus();await page.keyboard.press("Home");
	const bounds=await footer.boundingBox(),send=await page.getByRole("button",{name:"Send",exact:true}).boundingBox();assert.ok(bounds.x+bounds.width<=send.x+1);
	assert.equal(await footer.evaluate(e=>e.scrollWidth<=e.clientWidth),true);await capture("composer-narrow.png");
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"user",text:"Offline busy fixture"}));
	await page.getByRole("button",{name:"Open settings",exact:true}).click();assert.ok(await effort.isDisabled());assert.ok(await selection.isDisabled());
	await page.getByRole("button",{name:"Close settings",exact:true}).click();await page.getByRole("button",{name:"Stop",exact:true}).waitFor();
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"settled",aborted:false}));
	record("compact footer fits beside Send at minimum panel width; busy responses disable model changes and retain status beside Stop");

	await page.evaluate(() => window.__thermalQA.trigger("model-catalog", {
		keys: ["openai", "deepseek", "opencode-go"], savedCatalogProviders: ["openai", "deepseek", "opencode-go"],
	}));
	await page.reload();
	await page.getByRole("button", { name: "Open settings", exact: true }).click();
	const credentials = page.locator("details").filter({ has: page.locator("summary").getByText("Cloud provider API key", { exact: true }) });
	await credentials.getByText("Cloud provider API key", { exact: true }).click();
	const provider = credentials.getByRole("combobox", { name: "Provider", exact: true });
	await chooseOption(provider, "anthropic");
	const refresh = credentials.getByRole("button", { name: "Refresh models", exact: true });
	await refresh.click();
	const results = credentials.getByRole("status", { name: "Model refresh results" });
	await results.getByText(/DeepSeek.*403/).waitFor();
	assert.match(await results.textContent(), /OpenAI.*Updated.*OpenCode Go.*Updated/s);
	assert.equal(await provider.getAttribute("data-value"), "anthropic");
	const refreshCalls = (await page.evaluate(() => window.__thermalQA.calls())).filter(call => call.name === "refreshModelCatalog");
	assert.deepEqual(refreshCalls.map(call => call.args), [["saved"]]);
	await chooseOption(provider, "openai");
	await credentials.getByText("Other model IDs (1)", { exact: true }).waitFor();
	record("one click refreshes all saved providers from an unrelated provider tab and shows partial failures");
}
