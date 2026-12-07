import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

process.env.PI_OFFLINE = "1";
const home = homeLayout(mkdtempSync(join(tmpdir(), "thermal-model-catalog-")));
ensureHome(home);
const authFile = join(home.agent, "auth.json");
const config = {
	openai: { type: "api_key", key: "saved-openai-test-key" },
	deepseek: { type: "api_key", key: "saved-deepseek-test-key" },
	"opencode-go": { type: "api_key", key: "saved-opencode-test-key" },
};
const auth = JSON.stringify(config);
writeFileSync(authFile, auth, { mode: 0o600 });
const requests: string[] = [];
let makeResponse: (url: string) => Response = () => Response.json({ data: [] });
const endpoints = new Map([
	["https://api.openai.com/v1/models", config.openai.key],
	["https://api.deepseek.com/models", config.deepseek.key],
	["https://opencode.ai/inference/go/v1/models", config["opencode-go"].key],
]);
globalThis.fetch = async (target, init) => {
	const url = String(target);
	requests.push(url);
	assert.ok(endpoints.has(url), "only the provider's catalog can be requested");
	assert.equal(init?.method, "GET");
	assert.equal(init?.redirect, "manual");
	assert.equal(init?.body, undefined);
	assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + endpoints.get(url));
	return makeResponse(url);
};
const host = new AgentHost(home, resolveResources(false, "", resolve(".")), {
	agentEvent() {}, view() {}, reviewRequest() {}, meshRequest() {},
});

try {
	await host.open("default");
	const before = await host.status();
	const openAIModels = before.models.filter(model => model.provider === "openai");
	assert.ok(openAIModels.length >= 3);
	const [inUse, stillListed] = openAIModels;
	await host.selectModel(inUse.provider, inUse.id);
	makeResponse = () => Response.json({ data: [stillListed.id, stillListed.id, "future-model", "embedding-only"].map(id => ({ id })) });
	await host.refreshModelCatalog("openai");
	const current = await host.status();
	assert.equal(current.model?.id, inUse.id);
	assert.deepEqual(current.models.filter(model => model.provider === "openai").map(model => model.id), [inUse.id, stillListed.id]);
	assert.deepEqual(current.models.filter(model => model.provider !== "openai"), before.models.filter(model => model.provider !== "openai"));
	assert.deepEqual(current.providerModelCatalogs?.openai, {
		refreshedAt: current.providerModelCatalogs?.openai?.refreshedAt,
		reportedCount: 3, selectableCount: 1, otherModelIds: ["embedding-only", "future-model"], retainedModelId: inUse.id,
	});
	for (const [provider, endpoint] of [["deepseek", "https://api.deepseek.com/models"], ["opencode-go", "https://opencode.ai/inference/go/v1/models"]] as const) {
		const model = before.models.find(m => m.provider === provider)!;
		assert.ok(model);
		makeResponse = () => Response.json({ data: [{ id: model.id }] });
		await host.refreshModelCatalog(provider);
		assert.equal(requests.at(-1), endpoint);
		assert.equal((await host.status()).providerModelCatalogs?.[provider]?.selectableCount, 1);
	}
	assert.equal(readFileSync(authFile, "utf8"), auth);
	assert.ok(!JSON.stringify(await host.status()).includes(config.openai.key));
	assert.deepEqual(host.history(), []);
	console.log("ok saved keys select the right catalog endpoint; matching updates only that provider; selection and history are retained");

	for (const [status, pattern] of [[401, /rejected.*401/], [403, /permission.*403/], [404, /does not offer/], [429, /rate limited/], [302, /redirected/]] as const) {
		makeResponse = () => new Response(config.openai.key, { status, headers: { Location: "https://elsewhere.example.test/" } });
		await assert.rejects(host.refreshModelCatalog("openai"), error => error instanceof Error && pattern.test(error.message) && !error.message.includes(config.openai.key));
	}
	makeResponse = () => Response.json({ data: [{ id: config.openai.key }] });
	await assert.rejects(host.refreshModelCatalog("openai"), /unexpected model list/);
	makeResponse = () => new Response("x".repeat(4 * 1024 * 1024 + 1));
	await assert.rejects(host.refreshModelCatalog("openai"), /larger than/);
	assert.deepEqual((await host.status()).providerModelCatalogs?.openai, current.providerModelCatalogs?.openai);
	const savedProviders = ["openai", "deepseek", "opencode-go"];
	assert.deepEqual((await host.status()).savedCatalogProviders, savedProviders);
	const availableByEndpoint = new Map([...endpoints.keys()].map((url, index) => [
		url, before.models.find(model => model.provider === savedProviders[index])!.id,
	]));
	makeResponse = url => Response.json({ data: [{ id: availableByEndpoint.get(url) }] });
	const startBatch = requests.length;
	assert.deepEqual(await host.refreshModelCatalog("saved"), savedProviders.map(provider => ({ provider, status: "updated" })));
	assert.deepEqual(requests.slice(startBatch).sort(), [...endpoints.keys()].sort());
	const catalogBeforePartial = (await host.status()).providerModelCatalogs;
	const rejected = "https://api.deepseek.com/models";
	makeResponse = url => url === rejected ? new Response(config.deepseek.key, { status: 403 })
		: Response.json({ data: [{ id: availableByEndpoint.get(url) }, { id: "new-reported-model" }] });
	const partial = await host.refreshModelCatalog("saved");
	assert.deepEqual(partial.map(result => [result.provider, result.status]), [
		["openai", "updated"], ["deepseek", "failed"], ["opencode-go", "updated"],
	]);
	assert.match(partial[1]?.status === "failed" ? partial[1].message : "", /permission.*403/);
	const afterPartial = await host.status();
	assert.deepEqual(afterPartial.providerModelCatalogs?.deepseek, catalogBeforePartial?.deepseek);
	assert.deepEqual(afterPartial.providerModelCatalogs?.openai?.otherModelIds, ["new-reported-model"]);
	assert.deepEqual(afterPartial.providerModelCatalogs?.["opencode-go"]?.otherModelIds, ["new-reported-model"]);
	assert.equal(afterPartial.model?.id, inUse.id);
	assert.equal(readFileSync(authFile, "utf8"), auth);
	assert.deepEqual(host.history(), []);
	assert.ok(!JSON.stringify(partial).includes(config.deepseek.key));

	const startSubset = requests.length;
	writeFileSync(authFile, JSON.stringify({ deepseek: config.deepseek, openai: { type: "oauth", key: "oauth-fixture" },
		"opencode-go": { type: "api_key", key: "  " }, unsupported: { type: "api_key", key: "unused-fixture" } }));
	assert.deepEqual((await host.status()).savedCatalogProviders, ["deepseek"]);
	assert.equal((await host.refreshModelCatalog("saved")).length, 1);
	assert.deepEqual(requests.slice(startSubset), [rejected]);
	writeFileSync(authFile, auth);
	console.log("ok batch refresh uses all saved keys, isolates failed providers and skips unavailable credentials");

	const callCount = requests.length;
	writeFileSync(authFile, "invalid credential document");
	await assert.rejects(host.refreshModelCatalog("openai"), /^Error: Could not read the saved provider credentials\.$/);
	writeFileSync(authFile, auth);
	await assert.rejects(host.refreshModelCatalog("https://unauthorized.example.test/models"), /supported for/);
	await host.addEndpoint({ provider: "openai", baseUrl: "https://custom.example.test/v1", modelId: "custom-chat", apiKey: "fixture-custom-key" });
	await assert.rejects(host.refreshModelCatalog("openai"), /custom endpoint/);
	assert.equal(requests.length, callCount);
	assert.equal((await host.status()).providerModelCatalogs?.openai, undefined);
	console.log("ok errors preserve the last good list; oversized and echoed-key results are rejected; custom endpoints receive no cloud discovery request");

	// Replace one provider's credential while its official model list is cached.
	await host.setApiKey("deepseek", "replacement-fixture-key");
	assert.equal((await host.status()).providerModelCatalogs?.deepseek, undefined);
	assert.equal((await host.status()).providerModelCatalogs?.["opencode-go"]?.selectableCount, 1);
	console.log("ok key replacement invalidates only that provider’s catalog");
} finally {
	await host.dispose();
	rmSync(home.root, { recursive: true, force: true });
}
