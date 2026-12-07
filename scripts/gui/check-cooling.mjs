import { chooseOption } from "./select.mjs";
import assert from "node:assert/strict";

export async function checkCooling(page, capture, record) {
	const button = page.getByRole("button", { name: "Cooling setup", exact: true });
	const draft = page.getByRole("textbox", { name: "Message the assistant", exact: true });
	const initialTitle = await page.locator(".workspace-title h1").textContent();
	const initialCalls = await page.evaluate(() => window.__thermalQA.calls());
	const choices = [
		["Solid conduction", /Set up pure solid conduction\./, /Effective conductivity k_eff.*does not predict actual cooling/],
		["Liquid cooling", /Set up liquid cooling\./, /Temperature-dependent properties/],
		["Forced air", /Set up forced-air cooling/, /rotating fan/],
		["Natural convection", /Set up natural convection in initially still air/, /buoyancy/],
		["Prescribed heat-transfer coefficient", /prescribed convective heat-transfer coefficient h/, /does not compute an air volume/],
	];
	for (const [name, request, explanation] of choices) {
		await draft.fill("Keep my existing requirements.");
		await button.click();
		const modal = page.getByRole("dialog", { name: "Cooling setup", exact: true });
		await modal.getByRole("radio", { name, exact: false }).check();
		assert.match(await modal.getByRole("region", { name: "Setup requirements" }).textContent(), explanation);
		if (name === "Natural convection") await chooseOption(modal.getByRole("combobox", { name: "Thermal radiation" }), "include");
		if (name === "Forced air") await chooseOption(modal.getByRole("combobox", { name: "Thermal radiation" }), "exclude");
		assert.equal(await modal.getByRole("radio", { name, exact: false }).isChecked(), true);
		await modal.evaluate(async element => { await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))); });
		await capture(`cooling-${name.split(" ")[0].toLowerCase()}.png`);
		await modal.getByRole("button", { name: "Add to message", exact: true }).click();
		await modal.waitFor({ state: "hidden" });
		await page.waitForFunction(() => document.querySelector("#assistant-prompt")?.value.includes("Read the current setup first."));
		const value = await draft.inputValue();
		assert.ok(value.startsWith("Keep my existing requirements.\n\n"), `Existing draft was not retained: ${value}`);
		assert.match(value, request);
		assert.match(value, /confirmation before generating or running a new case/);
		if (name === "Natural convection") assert.match(value, /Include thermal radiation using fvDOM/);
		if (name === "Forced air") assert.match(value, /Exclude thermal radiation/);
		assert.equal(await page.locator(".workspace-title h1").textContent(), initialTitle);
	}
	const calls = (await page.evaluate(() => window.__thermalQA.calls())).slice(initialCalls.length);
	assert.equal(calls.filter(c => ["prompt", "taskAction", "startTutorial", "openRun", "respondReview", "respondMesh"].includes(c.name)).length, 0);
	record("five heat-transfer choices distinguish solid conductivity from actual cooling and append a draft without sending, replacing results or approving a solve");
	const savedDraft = await draft.inputValue();
	await button.click();
	await page.keyboard.press("Escape");
	await page.getByRole("dialog", { name: "Cooling setup", exact: true }).waitFor({ state: "hidden" });
	assert.equal(await draft.inputValue(), savedDraft);
	assert.equal(await button.evaluate(e => e === document.activeElement), true);
	await page.setViewportSize({ width: 680, height: 800 });
	await button.click();
	const modal = page.getByRole("dialog", { name: "Cooling setup", exact: true });
	await modal.getByRole("radio", { name: "Natural convection", exact: false }).check();
	assert.equal(await modal.evaluate(e => e.scrollWidth <= e.clientWidth), true);
	await capture("cooling-compact.png");
	await page.keyboard.press("Escape");
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.evaluate(() => window.__thermalQA.trigger("agent", { kind: "user", text: "Offline busy fixture" }));
	await page.waitForFunction(() => document.querySelector('button[aria-label="Cooling setup"]')?.disabled === true);
	assert.ok(await button.isDisabled());
	await page.evaluate(() => window.__thermalQA.trigger("agent", { kind: "settled", aborted: false }));
	await page.waitForFunction(() => document.querySelector('button[aria-label="Cooling setup"]')?.disabled === false);
	assert.ok(await button.isEnabled());
	record("cooling setup preserves drafts on dismissal, restores keyboard focus, fits compact windows and blocks setup during active work");
}
