/** Real Electron chat → native confirmation → app-owned Python/OCP → original-chat STEP preview. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = realpathSync(process.argv[2] ?? resolve(import.meta.dirname, ".."));
const runtimeHome = realpathSync(process.env.THERMAL_RUNTIME_HOME ?? join(root, ".thermal-home"));
const home = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cnc-desktop-")));
const evidence = resolve(process.env.THERMAL_GUI_EVIDENCE ?? join(root, ".scratch", `cnc-desktop-${Date.now()}`));
mkdirSync(evidence, { recursive: true });
mkdirSync(join(home, "runtime"), { recursive: true });
for (const name of ["python", "numeric", "ocp", "gmsh"]) {
	assert.ok(existsSync(join(runtimeHome, "runtime", name)), `Missing app runtime ${name}`);
	symlinkSync(join(runtimeHome, "runtime", name), join(home, "runtime", name), "dir");
}
const project = join(home, "projects", "default");
const params = { selection: "demo:pin-fin-35", toolMm: 2, ribMm: 1, pressureDropLimitPa: 12 };
const textOf = content => typeof content === "string" ? content : Array.isArray(content) ? content.map(part => part.text ?? "").join("\n") : "";
let app, page, runId, providerError;
let requests = 0;
const toolCalls = [];
const provider = createServer(async (request, response) => {
	try {
		let input = "";
		for await (const bytes of request) input += bytes;
		const body = JSON.parse(input);
		requests++;
		assert.equal(request.url, "/v1/chat/completions");
		const lastUser = body.messages.findLastIndex(message => message.role === "user");
		const question = textOf(body.messages[lastUser]?.content);
		const results = body.messages.slice(lastUser + 1).filter(message => message.role === "tool");
		for (const result of results) runId ??= /"runId"\s*:\s*"([a-f0-9]{32})"/.exec(textOf(result.content))?.[1];
		let name, args, content;
		if (question.includes("先列出")) {
			if (!results.length) { name = "list_topology_cases"; args = {}; }
			else content = "可选择内置 35 针肋冷板示例。请提供刀径（mm）、最小肋厚（mm）和压降上限（Pa）。";
		} else if (question.includes("使用内置")) {
			if (!results.length) { name = "run_topology_study"; args = { ...params, pressureDropLimitPa: 10 }; }
			else content = "本次研究已取消，尚未启动计算。已记下压降上限改为 12 Pa，等待你继续。";
		} else if (question.includes("压降改为")) {
			if (!results.length) { name = "run_topology_study"; args = params; }
			else content = "已确认并开始本地后台 CNC 候选研究。结果会回到当前会话。";
		} else if (question.includes("打开刚生成")) {
			assert.ok(runId, "The current conversation has the original study ID");
			if (!results.length) { name = "show_topology_candidate"; args = { runId }; }
			else content = "已在普通模型窗口打开本次 CNC 候选 STEP。三维热性能尚未验证。";
		} else throw new Error(`Unexpected fixture prompt: ${question.slice(-300)}`);
		let delta;
		if (name) {
			assert.ok(body.tools.find(tool => tool.function.name === name), `Actual desktop registration: ${name}`);
			toolCalls.push({ name, args });
			delta = { role: "assistant", tool_calls: [{ index: 0, id: `fixture-cnc-${requests}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
		} else delta = { role: "assistant", content };
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-cnc", choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
	} catch (error) {
		providerError = error;
		response.writeHead(500); response.end();
	}
});
try {
	await new Promise((done, fail) => provider.once("error", fail).listen({ host: "127.0.0.1", port: 0 }, done));
	const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
	const entry = join(home, "launch.mjs");
	writeFileSync(entry, `
		const localFetch = globalThis.fetch;
		globalThis.fetch = (url, init) => {
			if (String(url.url ?? url.href ?? url) === ${JSON.stringify(baseUrl + "/chat/completions")}) return localFetch(url, init);
			throw new Error("Only the local model fixture may receive requests.");
		};
		await import(${JSON.stringify(pathToFileURL(join(root, "dist/app/main.mjs")).href)});
	`);
	const { _electron } = await import(process.env.THERMAL_PLAYWRIGHT_MODULE ?? "playwright");
	app = await _electron.launch({
		args: [entry], executablePath: join(root, "node_modules/electron/dist", process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron"),
		env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, THERMAL_HOME: home, PI_OFFLINE: "1" }, timeout: 30_000,
	});
	page = await app.firstWindow();
	page.on("pageerror", error => console.error("Renderer:", error.message));
	await page.evaluate(async baseUrl => {
		await window.thermal.addEndpoint({ provider: "fixture", baseUrl, modelId: "fixture-cnc" });
		await window.thermal.selectModel("fixture", "fixture-cnc");
	}, baseUrl);
	await page.reload();
	const send = async text => {
		await page.getByRole("textbox", { name: "Message the assistant", exact: true }).fill(text);
		await page.getByRole("button", { name: "Send", exact: true }).click();
	};
	const said = text => page.getByText(text, { exact: true }).waitFor({ timeout: 60_000 });
	await send("先列出可做 CNC 针肋冷板候选的板，让我选择。");
	await said("可选择内置 35 针肋冷板示例。请提供刀径（mm）、最小肋厚（mm）和压降上限（Pa）。");
	await send("使用内置 35 针肋示例，刀径 2 mm，最小肋厚 1 mm，压降上限 10 Pa。");
	const review = page.getByRole("dialog", { name: "确认并开始 CNC 冷板候选研究" });
	await review.waitFor();
	assert.match(await review.innerText(), /60 W/);
	assert.match(await review.innerText(), /10 Pa/);
	assert.equal(existsSync(join(project, ".thermal/topology-studies")), false);
	await page.screenshot({ path: join(evidence, "01-confirmation-before-cancel.png") });
	await review.getByRole("button", { name: "Ask for changes", exact: true }).click();
	await review.locator("textarea").fill("请将压降上限改为 12 Pa，先不要运行。");
	await review.getByRole("button", { name: "Send changes", exact: true }).click();
	await said("本次研究已取消，尚未启动计算。已记下压降上限改为 12 Pa，等待你继续。");
	assert.equal(existsSync(join(project, ".thermal/topology-studies")), false);
	await send("压降改为 12 Pa，其余参数保持；请给我确认卡并开始研究。");
	await review.waitFor();
	assert.match(await review.innerText(), /12 Pa/);
	await page.screenshot({ path: join(evidence, "02-approved-settings.png") });
	await review.getByRole("button", { name: "确认并开始 CNC 冷板候选研究", exact: true }).click();
	await said("已确认并开始本地后台 CNC 候选研究。结果会回到当前会话。");
	assert.ok(runId);
	const index = JSON.parse(readFileSync(join(project, ".thermal/tasks.json"), "utf8"));
	const receiptPath = join(project, ".thermal/topology-studies", runId, "receipt.json");
	assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).taskId, index.activeId);
	console.log("DESKTOP_STUDY_STARTED", JSON.stringify({ home, evidence, runId, taskId: index.activeId }));
	const done = page.locator(".msg-notice").filter({ hasText: `CNC 冷板研究 ${runId}：已完成。` });
	await done.waitFor({ timeout: 31 * 60_000 });
	assert.match(await done.innerText(), /候选 STEP/);
	assert.match(await done.innerText(), /三维严格网格及热性能尚未验证/);
	await page.screenshot({ path: join(evidence, "03-completed-in-original-chat.png") });
	await page.reload();
	await done.waitFor();
	assert.equal(await done.count(), 1, "The persisted terminal notice is deduplicated after reopen");
	await send("打开刚生成的 CNC 候选，查看模型。");
	await said("已在普通模型窗口打开本次 CNC 候选 STEP。三维热性能尚未验证。");
	await page.getByRole("region", { name: "Model parts", exact: true }).waitFor({ timeout: 180_000 });
	assert.ok(await page.locator(".viewer canvas").count(), "Actual native CAD viewer canvas");
	await page.screenshot({ path: join(evidence, "04-candidate-model.png") });
	assert.deepEqual(readdirSync(join(project, ".thermal/topology-studies")), [runId]);
	assert.equal(existsSync(join(home, "runtime/openfoam")), false);
	assert.equal(existsSync(join(project, "cases")), false, "No 3D case or solver was started");
	const history = await page.evaluate(() => window.thermal.history());
	const request = JSON.parse(readFileSync(join(project, ".thermal/topology-studies", runId, "request.json"), "utf8"));
	assert.equal(request.input.taskId, index.activeId);
	assert.equal(request.input.settings.pressureDropLimitPa, 12);
	const report = JSON.parse(readFileSync(join(project, ".thermal/topology-studies", runId, "output/loop-report.json"), "utf8"));
	assert.equal(report.sameCandidate, true);
	const candidate = report.candidateFile;
	const sha256 = createHash("sha256").update(readFileSync(candidate)).digest("hex");
	assert.equal(sha256, report.stages.export.sha256);
	const result = { home, project, taskId: index.activeId, runId, candidate, sha256, evidence, requests, toolCalls,
		verification3d: "unverified", runtimeLinks: ["python", "numeric", "ocp", "gmsh"], baseline: report.baseline, selected: report.selected.values };
	writeFileSync(join(evidence, "desktop-result.json"), JSON.stringify(result, null, 2));
	writeFileSync(join(evidence, "chat-history.json"), JSON.stringify(history, null, 2));
	console.log("PASS real desktop CNC native cancel/reconfirm, 2D worker, original-chat completion/reopen, and normal STEP model window", JSON.stringify(result, null, 2));
} catch (error) {
	if (page) {
		await page.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
		writeFileSync(join(evidence, "failure-ui.txt"), await page.locator("body").innerText().catch(() => ""));
	}
	throw providerError ?? error;
} finally {
	try { await app?.close(); }
	finally { provider.closeAllConnections(); provider.close(); }
	// Preserve the disposable home and real exported STEP as reviewable acceptance artifacts.
	console.log("DESKTOP_ARTIFACTS", JSON.stringify({ home, evidence }));
}
