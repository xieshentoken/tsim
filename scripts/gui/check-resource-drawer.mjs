import assert from "node:assert/strict";

const resourceNames = ["Project & results", "Materials", "Tutorials"];
const selectedBackground = "rgb(194, 65, 12)";
const white = "rgb(255, 255, 255)";

export async function checkResourceDrawer(page, capture, record) {
	const navigation = page.getByRole("navigation", { name: "Workspace resources", exact: true });
	const trigger = name => navigation.getByRole("button", { name, exact: true });
	const drawer = page.locator(".resource-layer");
	const heading = name => drawer.getByRole("heading", { name: name === "Project & results" ? /^Project\b/ : name, exact: name !== "Project & results" });
	const closed = async () => {
		await drawer.waitFor({ state: "detached" });
		for (const name of resourceNames) assert.equal(await trigger(name).getAttribute("aria-pressed"), "false");
	};
	const selected = async name => {
		await heading(name).waitFor();
		await page.mouse.move(1, 1);
		await page.waitForFunction(({ name, background }) => {
			const button = [...document.querySelectorAll('.topbar nav button[aria-pressed="true"]')]
				.find(element => element.getAttribute("aria-label") === name);
			return button && getComputedStyle(button).backgroundColor === background;
		}, { name, background: selectedBackground });
		const colors = await trigger(name).evaluate(button => ({
			background: getComputedStyle(button).backgroundColor,
			text: getComputedStyle(button).color,
			stroke: getComputedStyle(button.querySelector("svg path")).stroke,
		}));
		assert.deepEqual(colors, { background: selectedBackground, text: white, stroke: white });
		for (const other of resourceNames.filter(resource => resource !== name)) {
			assert.equal(await trigger(other).getAttribute("aria-pressed"), "false");
			assert.notEqual(await trigger(other).evaluate(button => getComputedStyle(button).backgroundColor), selectedBackground);
		}
	};

	await trigger("Project & results").click();
	await selected("Project & results");
	await heading("Project & results").click();
	assert.equal(await drawer.count(), 1);
	const handle = page.getByRole("separator", { name: "Resize resource drawer", exact: true });
	const bounds = await handle.boundingBox();
	assert.ok(bounds);
	const content = page.locator("#resources-second");
	const initialWidth = (await content.boundingBox()).width;
	const x = bounds.x + bounds.width / 2;
	const y = bounds.y + bounds.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x - 60, y, { steps: 8 });
	await page.mouse.up();
	assert.ok((await content.boundingBox()).width > initialWidth + 40);
	await selected("Project & results");
	await trigger("Materials").click();
	await selected("Materials");
	assert.equal(await heading("Project & results").count(), 0);
	await trigger("Tutorials").click();
	await selected("Tutorials");
	assert.equal(await heading("Materials").count(), 0);
	await capture("resource-drawer-selected.png");
	await trigger("Tutorials").click();
	await closed();
	record("all three resource triggers have solid orange selection and white text and icon strokes, switch directly, toggle closed, and tolerate drawer clicks and resize drags");

	await trigger("Project & results").click();
	await heading("Project & results").waitFor();
	await page.locator(".workspace-heading").click({ position: { x: 6, y: 6 } });
	await closed();
	await trigger("Materials").click();
	await heading("Materials").waitFor();
	const composer = page.getByRole("textbox", { name: "Message the assistant", exact: true });
	await composer.click();
	await closed();
	assert.equal(await composer.evaluate(element => document.activeElement === element), true);
	await trigger("Tutorials").click();
	await drawer.getByRole("button", { name: "Close", exact: true }).click();
	await closed();
	await trigger("Project & results").click();
	await drawer.getByRole("button", { name: "Export…", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "Export OpenFOAM project", exact: true });
	await modal.waitFor();
	await page.mouse.click(6, 6);
	assert.equal(await modal.isVisible(), true);
	assert.equal(await drawer.count(), 1);
	await page.keyboard.press("Escape");
	await modal.waitFor({ state: "hidden" });
	await selected("Project & results");
	await page.keyboard.press("Escape");
	await closed();
	record("clicking blank workspace closes the drawer, the composer keeps focus, and Close and Escape work with the export dialog protected");

	await page.setViewportSize({ width: 720, height: 530 });
	for (const name of resourceNames) {
		const button = trigger(name);
		assert.equal(await button.locator("span").isVisible(), false);
		assert.equal(await button.locator("svg").isVisible(), true);
		await button.click();
		await selected(name);
		if (name === "Materials") await capture("resource-drawer-compact.png");
		await button.click();
		await closed();
	}
	const calls = await page.evaluate(() => window.__thermalQA.calls());
	assert.deepEqual(calls.filter(call => ["prompt", "respondReview", "respondMesh", "startTutorial", "importModels", "deleteProjectItems", "exportCase"].includes(call.name)), []);
	record("compact icon-only triggers keep their selected colors and toggle the drawers without starting project operations");
}
