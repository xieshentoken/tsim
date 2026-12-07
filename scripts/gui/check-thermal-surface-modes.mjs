import assert from "node:assert/strict";
import { createCanvas, loadImage } from "@napi-rs/canvas";

async function colouredWidth(page, viewer) {
	const box = await viewer.locator(".viewer-canvas").boundingBox();
	const png = await page.screenshot({ clip: { x: Math.ceil(box.x), y: Math.ceil(box.y), width: Math.floor(box.width), height: Math.floor(box.height) } });
	const image = await loadImage(png), canvas = createCanvas(image.width, image.height);
	const context = canvas.getContext("2d"); context.drawImage(image, 0, 0);
	const { data } = context.getImageData(0, 0, image.width, image.height);
	let lo = Infinity, hi = -Infinity;
	for (let y = 0; y < image.height; y++) for (let x = Math.floor(image.width * .1); x < image.width * .8; x++) {
		const offset = (y * image.width + x) * 4;
		const values = [data[offset], data[offset + 1], data[offset + 2]];
		if (Math.max(...values) - Math.min(...values) > 65) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
	}
	assert.ok(Number.isFinite(lo)); return hi - lo;
}

export async function checkCheckpointSurfaceModes(page, viewer, capture, record) {
	const continuous = viewer.getByRole("button", { name: "Continuous contours", exact: true });
	const mesh = viewer.getByRole("button", { name: "Mesh temperatures", exact: true });
	assert.equal(await mesh.getAttribute("aria-pressed"), "true");
	await viewer.getByLabel("Lock scale", { exact: true }).check();
	const range = await viewer.getAttribute("data-temperature-range");
	const regions = await viewer.getAttribute("data-selected-regions");
	await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
	await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
	const widthBefore = await colouredWidth(page, viewer);
	await page.evaluate(() => window.__thermalQA.setFailure("checkpointContinuousSurface"));
	await continuous.click();
	await viewer.getByRole("alert").filter({ hasText: "Could not load continuous contours" }).waitFor();
	await mesh.click();
	assert.equal(await viewer.getAttribute("data-temperature-style"), "mesh");
	await page.evaluate(() => window.__thermalQA.setFailure("continuous:hold"));
	await continuous.click();
	await viewer.getByRole("status").filter({ hasText: "Loading the full native boundary topology" }).waitFor();
	await mesh.click();
	await page.evaluate(() => window.__thermalQA.trigger("release-checkpoint-continuous"));
	await page.waitForFunction(() => document.querySelector('.viewer[data-review-grid-checkpoint]')?.getAttribute("data-continuous-surface-phase") === "ready");
	assert.equal(await viewer.getAttribute("data-temperature-style"), "mesh", "Finishing an on-demand load cannot undo an explicit switch back to mesh.");
	await page.evaluate(() => window.__thermalQA.setFailure(""));
	await continuous.click();
	await page.waitForFunction(() => document.querySelector('.viewer[data-review-grid-checkpoint]')?.getAttribute("data-temperature-style") === "continuous" && document.querySelector('.viewer[data-review-grid-checkpoint]')?.getAttribute("data-sampled-boundary-points") === "0");
	await viewer.getByText("Connected boundary surface · Interpolated temperatures", { exact: true }).waitFor();
	assert.equal(await viewer.getAttribute("data-temperature-range"), range);
	assert.equal(await viewer.getAttribute("data-selected-regions"), regions);
	assert.equal(await viewer.getByLabel("Lock scale", { exact: true }).isChecked(), true);
	assert.equal(await viewer.getByRole("combobox", { name: "Colour map", exact: true }).getAttribute("data-value"), "plasma");
	const widthAfter = await colouredWidth(page, viewer);
	assert.ok(Math.abs(widthAfter - widthBefore) < Math.max(12, widthBefore * .2), `Switching surfaces must preserve camera zoom (${widthBefore} vs ${widthAfter} coloured pixels).`);
	await capture("checkpoint-continuous-contours.png");
	await mesh.click(); await continuous.click(); await mesh.click();
	const calls = await page.evaluate(() => window.__thermalQA.calls());
	assert.equal(calls.filter(call => call.name === "checkpointContinuousSurface").length, 2, "One failed read plus one successful read; repeated switching uses the current cache.");
	record("checkpoint modes preserve camera zoom, colormap, region visibility and scale lock; failed loads retry and switch-back wins over late completion without sampled overlay in continuous mode");
}

export async function checkNormalTemperatureModes(page, record) {
	await page.evaluate(() => window.__thermalQA.trigger("view-temperature-modes", { native: true }));
	const viewer = page.locator(".viewer");
	await page.waitForFunction(() => document.querySelector('.viewer')?.getAttribute("data-temperature-style") === "continuous");
	await viewer.getByRole("button", { name: "Mesh temperatures", exact: true }).click();
	await page.waitForFunction(() => document.querySelector('.viewer')?.getAttribute("data-temperature-range") === "10,50");
	assert.equal(await viewer.getByText(/Native face temperatures are unavailable/).count(), 0);
	await viewer.getByRole("button", { name: "Continuous contours", exact: true }).click();
	await page.waitForFunction(() => document.querySelector('.viewer')?.getAttribute("data-temperature-range") === "20,35");
	await page.evaluate(() => window.__thermalQA.trigger("view-temperature-modes", { native: false }));
	await page.waitForFunction(() => document.querySelector('.viewer')?.getAttribute("data-temperature-style") === "continuous");
	await viewer.getByRole("button", { name: "Mesh temperatures", exact: true }).click();
	await viewer.getByText("Native face temperatures are unavailable for some surfaces. Those surfaces show nodal colours with mesh edges.", { exact: true }).waitFor();
	assert.equal(await viewer.getAttribute("data-temperature-range"), "20,35");
	await page.evaluate(() => window.__thermalQA.trigger("view-stress"));
	await viewer.getByRole("combobox", { name: "Displayed field", exact: true }).waitFor();
	assert.equal(await viewer.getByRole("group", { name: "Temperature surface style", exact: true }).count(), 0, "Mechanical fields retain their existing controls.");
	record("ordinary thermal surfaces default to continuous nodal colours; mesh mode uses actual per-triangle cell values and reports the nodal fallback; mechanical controls are unchanged");
}
