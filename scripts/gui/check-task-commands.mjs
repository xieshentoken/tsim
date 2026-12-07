import { createTaskFromMenu } from "./project-task-menu.mjs";
import assert from "node:assert/strict";

export async function checkTaskCommands(page, capture, record) {
	const choose = page.getByRole("button", { name: "Choose project or conversation", exact: true });
	const tasks = page.getByRole("dialog", { name: "Projects and conversations", exact: true });
	const input = page.getByRole("textbox", { name: "Message the assistant", exact: true });
	await input.fill("Original draft");
	await createTaskFromMenu(page);
	await page.waitForFunction(() => document.querySelector(".current-task")?.textContent === "New task");
	await input.fill("Draft of the task being deleted");
	await choose.click();
	const current = tasks.locator(".task-row[data-current]");
	await current.hover();
	await page.waitForFunction(() => getComputedStyle(document.querySelector(".task-row[data-current] .task-row-actions")).opacity === "1");
	await capture("task-delete-hover.png");
	await current.getByRole("button", { name: "Delete task", exact: true }).click();
	const confirm = page.getByRole("dialog", { name: "Delete task", exact: true });
	await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
	assert.equal(await input.inputValue(), "Draft of the task being deleted");
	await choose.click();
	await current.hover();
	await current.getByRole("button", { name: "Delete task", exact: true }).click();
	await confirm.getByRole("button", { name: "Delete task", exact: true }).click();
	await page.waitForFunction(() => document.getElementById("assistant-prompt")?.value === "Original draft");
	await choose.click();
	assert.equal(await tasks.locator(".task-row").count(), 1);
	await tasks.getByLabel("Show deleted tasks", { exact: true }).check();
	const deleted = tasks.locator(".task-row").filter({ hasText: "New task" });
	await deleted.hover();
	await deleted.getByRole("button", { name: "Restore deleted task", exact: true }).click();
	await tasks.getByRole("button", { name: "New task", exact: true }).last().click();
	await page.waitForFunction(() => document.getElementById("assistant-prompt")?.value === "Draft of the task being deleted");
	record("hover delete targets the chosen session, cancellation keeps it, active fallback and restore keep per-task drafts");

	const composer = page.locator(".chat-input");
	const beforePopup = await composer.boundingBox();
	const commands = page.getByRole("listbox", { name: "Chat commands", exact: true });
	const compact = commands.getByRole("option", { name: "/compact Compact the model context", exact: true });
	const recap = commands.getByRole("option", { name: "/recap Summarize this conversation", exact: true });
	const report = commands.getByRole("option", { name: "/report Generate a report from a completed, verified Case", exact: true });
	const promptCalls = async () => (await page.evaluate(() => window.__thermalQA.calls())).filter(call => call.name === "prompt");

	await input.fill("/");
	await compact.waitFor();
	await recap.waitFor();
	assert.deepEqual(await commands.getByRole("option").locator("code").allTextContents(), [
		"/compact", "/recap", "/material", "/report", "/reportsim", "/chatgpt", "/chatgpt connect", "/chatgpt reconnect", "/chatgpt disconnect", "/chatgpt switch-account",
	]);
	const [panelBounds, composerBounds] = await Promise.all([commands.boundingBox(), composer.boundingBox()]);
	assert.ok(beforePopup && panelBounds && composerBounds);
	assert.ok(panelBounds.y + panelBounds.height <= composerBounds.y + 1, "the command panel floats above the composer");
	assert.ok(Math.abs(panelBounds.x - composerBounds.x) <= 1 && Math.abs(panelBounds.width - composerBounds.width) <= 1);
	assert.ok(Math.abs(beforePopup.y - composerBounds.y) <= 1 && Math.abs(beforePopup.height - composerBounds.height) <= 1);
	await capture("chat-commands.png");

	await input.press("Escape");
	await commands.waitFor({ state: "hidden" });
	assert.equal(await input.inputValue(), "/");

	await input.fill("/com");
	await compact.waitFor();
	assert.equal(await commands.getByRole("option").count(), 1);
	await input.press("Enter");
	assert.equal(await input.inputValue(), "/compact");
	await commands.waitFor({ state: "hidden" });
	assert.equal((await promptCalls()).length, 0, "selecting a prefix match does not send a prompt");
	await input.press("Enter");
	await page.getByText("Context compacted. The full conversation is still available in History.", { exact: true }).waitFor();

	await input.fill("/");
	await compact.waitFor();
	assert.equal(await compact.getAttribute("aria-selected"), "true");
	await input.press("ArrowDown");
	assert.equal(await recap.getAttribute("aria-selected"), "true");
	await input.press("ArrowUp");
	assert.equal(await compact.getAttribute("aria-selected"), "true");
	await input.press("ArrowDown");
	await input.press("Tab");
	assert.equal(await input.inputValue(), "/recap");
	await commands.waitFor({ state: "hidden" });

	await input.fill("/rec");
	await recap.waitFor();
	assert.equal(await commands.getByRole("option").count(), 1);
	await recap.click();
	assert.equal(await input.inputValue(), "/recap");
	await commands.waitFor({ state: "hidden" });
	assert.deepEqual((await promptCalls()).map(call => call.args[0]), ["/compact"]);
	await input.press("Enter");
	await page.locator(".chat-log").getByText("/recap", { exact: true }).waitFor();
	const calls = await promptCalls();
	assert.deepEqual(calls.map(call => call.args[0]), ["/compact", "/recap"]);
	assert.ok(calls.every(call => call.args[1] == null));
	record("the slash popup floats above the composer, filters suggestions and supports keyboard and mouse completion without sending early");

	await page.evaluate(() => window.__thermalQA.setFailure("model-missing"));
	await page.reload();
	await page.getByRole("button", { name: "Attach files", exact: true }).click();
	const pendingFile = page.getByRole("list", { name: "Files to send", exact: true }).getByText("part-properties.xlsx", { exact: true });
	await pendingFile.waitFor();
	await input.fill("/rep");
	await report.click();
	assert.equal(await input.inputValue(), "/report");
	assert.equal((await promptCalls()).length, calls.length);
	const request = "/report cold-plate@1700000000000 --zh";
	await input.fill(request);
	await page.getByText("Files will stay attached to your draft.").waitFor();
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await page.locator(".chat-log").getByText(request, { exact: true }).waitFor();
	const posted = await promptCalls();
	assert.equal(posted.length, calls.length + 1);
	assert.equal(posted.at(-1).args[0], request);
	assert.ok(posted.at(-1).args[1] == null);
	await pendingFile.waitFor();
	await input.fill("/reportsi");
	await commands.getByRole("option", { name: /\/reportsim/ }).click();
	assert.equal(await input.inputValue(), "/reportsim");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await page.locator(".chat-log").getByText("/reportsim", { exact: true }).waitFor();
	assert.equal((await promptCalls()).at(-1).args[0], "/reportsim");
	await pendingFile.waitFor();
	record("the report command sends the selected run and language without an AI model and keeps pending files attached to the draft");
}
