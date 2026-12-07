import assert from "node:assert/strict";

export async function checkDesktopControl(page, app, capture, record) {
	await page.getByRole("button", { name: "Open settings", exact: true }).click();
	await page.getByRole("heading", { name: "Desktop control", exact: true }).waitFor();
	await page.getByText("Helper and skills", { exact: true }).click();
	assert.ok(await page.getByText("/fixture/ThermalSim/data/agent/skills", { exact: true }).isVisible());
	assert.ok(await page.getByText("/fixture/ThermalSim/skills", { exact: true }).isVisible());
	assert.match(await page.getByRole("dialog", { name: "Settings", exact: true }).innerText(), /ThermalSim Computer Use/);
	await capture("desktop-control-settings.png");
	record("desktop settings show app-owned skill/helper paths and first-use permission guidance");
	const result = await app.evaluate(async ({ BrowserWindow }) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 150);
		return await globalThis.__thermalDesktopSelection(BrowserWindow.getAllWindows()[0], "Synthetic permission choice; no helper is running.", ["Recheck"], controller.signal);
	});
	assert.equal(result, undefined);
	await page.getByRole("button", { name: "Close settings", exact: true }).click();
	record("Stop signal closes a real native permission-choice sheet without selecting or granting permission");
	await page.evaluate(() => window.__thermalQA.trigger("agent", { kind: "notice", text: "Desktop control fixture notice" }));
	await page.getByText("Desktop control fixture notice", { exact: true }).waitFor();
	assert.equal((await page.evaluate(() => window.__thermalQA.calls())).filter(call => call.name === "prompt").length, 0);
	record("desktop notices render without sending a model request or launching a helper");
}
