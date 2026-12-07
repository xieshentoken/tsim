import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
const folder = await mkdtemp(join(tmpdir(), "thermal-viewport-renderer-"));
let browser, server;
try {
	await build({ entryPoints: [join(import.meta.dirname, "test-workflow-viewport-renderer-fixture.tsx")], bundle: true, format: "esm", outfile: join(folder, "test.js"), jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, logLevel: "warning" });
	await writeFile(join(folder, "index.html"), '<!doctype html><html><head><link rel="stylesheet" href="/test.css"></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>');
	server = createServer(async (request, response) => { const name = request.url === "/test.js" ? "test.js" : request.url === "/test.css" ? "test.css" : "index.html"; response.setHeader("Content-Type", name.endsWith("js") ? "text/javascript" : name.endsWith("css") ? "text/css" : "text/html"); response.end(await readFile(join(folder, name))); });
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	browser = await chromium.launch({ headless: true, executablePath: process.env.THERMAL_CHROMIUM_EXECUTABLE, args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
	const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
	const errors = []; page.on("pageerror", error => { errors.push(error.message); console.error("FIXTURE PAGE ERROR", error.message); });
	page.setDefaultTimeout(12000);
	async function reset() { await page.goto(`http://127.0.0.1:${server.address().port}`); await page.waitForFunction(() => window.__viewport?.state().ready && window.__viewport.state().task === "task-a"); }
	const state = () => page.evaluate(() => window.__viewport.state());
	const requests = count => page.waitForFunction(count => window.__viewport.requests.length === count, count);
	async function checkModelOpacity() {
		const canvas = page.locator(".viewer-canvas canvas");
		const opacity = page.getByRole("slider", { name: "Model opacity" });
		await opacity.waitFor();
		const layouts = await opacity.evaluate(input => {
			const viewer = input.closest(".viewer");
			const toolbar = viewer.querySelector(".viewer-display");
			const row = input.closest(".model-opacity-control");
			const groups = [...viewer.querySelectorAll(".viewer-display, .workflow-mesh-controls, .model-opacity-control")];
			const originalWidth = viewer.style.width;
			try {
				return ["1200px", "490px", "315px"].map(width => {
					viewer.style.width = width;
					const bar = toolbar.getBoundingClientRect(), slider = row.getBoundingClientRect();
					const hidden = groups.flatMap(group => [...group.querySelectorAll("button, select, input")]
						.filter(control => {
							const box = control.getBoundingClientRect();
							return box.width && (box.left < bar.left - 1 || box.right > bar.right + 1);
						}).map(control => control.getAttribute("aria-label") ?? control.textContent));
					return { width, opacitySeparate: !toolbar.contains(input) && slider.top >= bar.bottom && slider.right <= bar.right, hidden };
				});
			} finally {
				viewer.style.width = originalWidth;
			}
		});
		for (const layout of layouts) {
			assert.equal(layout.opacitySeparate, true, "The opacity control stays below the toolbar.");
			assert.deepEqual(layout.hidden, [], `Every preview control fits in the viewer at ${layout.width}.`);
		}
		assert.equal(await opacity.inputValue(), "100");
		const opaque = await canvas.screenshot();
		await opacity.press("Home");
		assert.equal(await opacity.getAttribute("aria-valuetext"), "10% opaque");
		assert.notDeepEqual(await canvas.screenshot(), opaque, "Opacity must change the rendered model.");
		await opacity.press("End");
		assert.equal(await opacity.inputValue(), "100");
		assert.deepEqual(await canvas.screenshot(), opaque, "Full opacity must restore the same rendered view.");
	}
	await reset();
	await page.evaluate(() => window.__viewport.snapshot()); await requests(1);
	await page.evaluate(() => window.__viewport.resolve(0));
	await page.getByText(/^Exterior overview ·/).waitFor();
	assert.equal((await state()).view, "attempt-a");
	await checkModelOpacity();
	await page.evaluate(() => window.__viewport.unrelatedSource()); await page.waitForTimeout(30);
	assert.equal((await state()).view, "attempt-a", "Unrelated delayed STEP events cannot replace the current native mesh.");
	await page.evaluate(() => window.__viewport.snapshot("attempt-b")); await requests(2);
	await page.evaluate(() => window.__viewport.reject(1));
	await page.getByRole("alert").getByText(/Synthetic bounded preview failure/).waitFor();
	assert.equal((await state()).view, "attempt-a", "A failed new attempt must retain the prior same-task frame.");
	assert.deepEqual(await page.evaluate(() => window.__viewport.sourceCalls), [], "A cached step frame avoids STEP fallback.");
	await page.getByRole("button", { name: "Retry preview", exact: true }).click(); await requests(3);
	await page.evaluate(() => window.__viewport.resolve(2)); await page.getByRole("alert").waitFor({ state: "detached" });
	await page.getByLabel("Mesh region", { exact: true }).selectOption("plate");
	await page.getByRole("button", { name: "View mesh selection", exact: true }).click(); await requests(4);
	assert.deepEqual(await page.evaluate(() => window.__viewport.requests[3].selection), { region: "plate" });
	await page.evaluate(() => window.__viewport.resolve(3)); await page.getByText("Native region boundaries · plate", { exact: false }).waitFor();
	await page.getByLabel("Mesh patch", { exact: true }).selectOption("heater"); await page.getByRole("button", { name: "View mesh selection", exact: true }).click(); await requests(5);
	assert.deepEqual(await page.evaluate(() => window.__viewport.requests[4].selection), { region: "plate", patch: "heater" });
	await page.evaluate(() => window.__viewport.resolve(4, "Selected patch exceeds display memory budget"));
	await page.getByRole("alert").getByText(/Selected patch exceeds display memory budget/).waitFor();
	assert.equal((await state()).view, "attempt-b", "Over-budget selection must retain the previous geometry.");
	await page.getByRole("button", { name: "View exterior overview", exact: true }).click(); await requests(6);
	await page.evaluate(() => window.__viewport.select());
	await page.waitForFunction(() => window.__viewport.state().following === false);
	await page.evaluate(() => window.__viewport.resolve(5)); await page.waitForTimeout(50);
	assert.equal((await state()).view, "bound.step", "Late workflow read cannot replace manual selection.");
	assert.equal((await state()).error, undefined);
	await checkModelOpacity();
	await page.getByRole("button", { name: "Current step", exact: true }).click(); await requests(7);
	await page.evaluate(() => window.__viewport.reject(6)); await page.getByRole("alert").waitFor();
	assert.equal((await state()).view, "attempt-b", "Returning to Current step recovers its last frame after failure.");
	await page.getByRole("button", { name: "Retry preview", exact: true }).click(); await requests(8);
	await page.evaluate(() => window.__viewport.switchTask());
	await page.waitForFunction(() => window.__viewport.state().task === "task-b");
	await page.evaluate(() => window.__viewport.reject(7)); await page.waitForTimeout(50);
	assert.equal((await state()).view, undefined); assert.equal((await state()).error, undefined);
	await page.evaluate(() => window.__viewport.snapshot("new-task")); await requests(9); await page.evaluate(() => window.__viewport.reject(8));
	await page.getByRole("alert").waitFor(); assert.equal((await state()).view, "bound.step", "New task cold fallback uses its verified bound STEP.");
	assert.deepEqual(await page.evaluate(() => window.__viewport.sourceCalls), ["bound"]);
	await reset(); await page.evaluate(() => { window.__viewport.deferSource(); window.__viewport.snapshot("cold"); }); await requests(1); await page.evaluate(() => window.__viewport.reject(0));
	await page.getByRole("alert").getByText(/Synthetic bounded preview failure/).waitFor();
	assert.equal((await state()).view, undefined, "Failure is visible while the cold STEP fallback is pending.");
	await page.evaluate(() => window.__viewport.resolveSource());
	await page.waitForFunction(() => window.__viewport.state().view === "bound.step");
	assert.deepEqual(await page.evaluate(() => window.__viewport.sourceCalls), ["bound"], "Cold fallback must not use the first unrelated candidate.");
	assert.deepEqual(await page.evaluate(() => window.__viewport.sourceModes), ["fallback"], "Cold fallback uses the bounded coarse CAD mode.");
	await reset(); await page.evaluate(() => window.__viewport.snapshot("unbound", false)); await requests(1); await page.evaluate(() => window.__viewport.reject(0));
	await page.getByRole("alert").waitFor(); assert.equal((await state()).view, undefined); assert.deepEqual(await page.evaluate(() => window.__viewport.sourceCalls), []);
	await reset(); await page.evaluate(() => window.__viewport.snapshot("failed-stage", true, true));
	await page.waitForFunction(() => window.__viewport.state().view === "bound.step"); assert.deepEqual(await page.evaluate(() => window.__viewport.sourceCalls), ["bound"]);
	await reset(); await page.evaluate(() => { window.__viewport.select(); window.__viewport.selectedWindow(); });
	await page.getByRole("button", { name: "Inspection & mesh", exact: true }).click();
	await page.getByRole("button", { name: "View actual mesh", exact: true }).click();
	await page.waitForFunction(() => window.__viewport.selectedRequests.length === 1); await page.evaluate(() => window.__viewport.resolveSelected(0));
	await page.getByText(/^Exterior overview ·/).waitFor();
	await page.getByLabel("Mesh region", { exact: true }).selectOption("plate"); await page.getByLabel("Mesh patch", { exact: true }).selectOption("wall");
	await page.getByRole("button", { name: "View mesh selection", exact: true }).click();
	await page.waitForFunction(() => window.__viewport.selectedRequests.length === 2);
	assert.deepEqual(await page.evaluate(() => window.__viewport.selectedRequests[1].selection), { region: "plate", patch: "wall" });
	await page.evaluate(() => window.__viewport.resolveSelected(1)); await page.getByText("Native patch · plate / wall", { exact: false }).waitFor();
	await page.getByRole("button", { name: "View exterior overview", exact: true }).click();
	await page.waitForFunction(() => window.__viewport.selectedRequests.length === 3);
	await page.getByRole("button", { name: "Show STEP", exact: true }).click();
	await page.evaluate(() => window.__viewport.resolveSelected(2)); await page.waitForTimeout(30);
	assert.equal(await page.getByRole("group", { name: "Actual mesh selection", exact: true }).count(), 0, "Late selected mesh response cannot replace a deliberate return to STEP.");
	assert.deepEqual(errors, []);
	console.log("PASS workflow viewport renderer: same-task frame retention, inline failure/retry, bound cold fallback, unbound failure, task/manual races, and initial/selected mesh region/patch controls");
} finally { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); await rm(folder, { recursive: true, force: true }); }
