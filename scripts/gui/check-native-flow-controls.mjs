import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chooseOption } from "./select.mjs";
import { checkViewerToolbar } from "./check-viewer-toolbar.mjs";

function planeFiles(project) {
	const dir = join(project, ".thermal", "viewer-flow-slices");
	return readdirSync(dir, { recursive:true })
		.filter(name => name.endsWith("plane.vtk") || name.endsWith("sampling.log"))
		.sort()
		.map(name => [name, statSync(join(dir, name)).mtimeMs]);
}

// Electron serializes this function into the main process. nativeImage supplies BGRA pixels on macOS.
function measurePngs({ nativeImage }, paths) {
	const images = paths.map(path => nativeImage.createFromPath(path));
	const { width, height } = images[0].getSize();
	const [viridis, rainbow, wide] = images.map(image => image.toBitmap());
	const result = { changedModel:0, changedLeft:0, changedRight:0, warmSolid:0, sameWarmSolid:0, thinBlue:0, thickBlue:0 };
	const blue = (data, i) => data[i] > 170 && data[i] - data[i+2] > 110;
	for (let y = 150; y < height - 55; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			const delta = Math.abs(viridis[i] - rainbow[i]) + Math.abs(viridis[i+1] - rainbow[i+1]) + Math.abs(viridis[i+2] - rainbow[i+2]);
			if (x < width * .10 || x > width * .90) {
				if (delta > 60) result[x < width * .10 ? "changedLeft" : "changedRight"]++;
				continue;
			}
			if (x < width * .14 || x > width * .86) continue;
			if (delta > 60) result.changedModel++;
			const [b, g, r] = [viridis[i], viridis[i+1], viridis[i+2]];
			if (r > 110 && r > 1.35 * g && r > 1.35 * b) {
				result.warmSolid++;
				if (delta < 8) result.sameWarmSolid++;
			}
			if (blue(rainbow, i)) result.thinBlue++;
			if (blue(wide, i)) result.thickBlue++;
		}
	}
	return result;
}

async function checkSectionCamera(page, editor, project) {
	const button = name => page.getByRole("button", { name, exact:true });
	const sidecars = join(project, ".thermal", "contour-views");
	const saveCamera = async () => {
		await button("Save view").click();
		await editor.getByText("View saved for this result.", { exact:true }).waitFor();
		const [name] = readdirSync(sidecars).filter(file => file.endsWith(".json"));
		return JSON.parse(readFileSync(join(sidecars, name), "utf8")).settings.camera;
	};
	await button("Restore view").click();
	const homeCamera = await saveCamera();
	assert.equal(homeCamera.parallelProjection, true);
	await button("Pan model").click();
	const box = await page.locator(".viewer-canvas").boundingBox();
	const x = box.x + box.width * .46, y = box.y + box.height * .5;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + 65, y + 40, { steps:8 });
	await page.mouse.up();
	const panCamera = await saveCamera();
	const displacement = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
	const direction = cam => cam.position.map((v, i) => v - cam.focalPoint[i]);
	assert.ok(displacement(panCamera.focalPoint, homeCamera.focalPoint) > .1);
	assert.ok(displacement(direction(panCamera), direction(homeCamera)) < 1e-5);
	await button("Zoom in").click();
	await button("Restore view").click();
	const restored = await saveCamera();
	assert.ok(displacement(restored.focalPoint, homeCamera.focalPoint) < 1e-5);
	assert.ok(Math.abs(restored.parallelScale - homeCamera.parallelScale) < 1e-5,
		`restore scale: ${restored.parallelScale}, original scale: ${homeCamera.parallelScale}`);
	assert.equal(await button("Pan model").getAttribute("aria-pressed"), "false");
	return { homeCamera, panCamera, restored };
}

export async function checkNativeFlowControls({ page, app, editor, evidence, project, runId }) {
	const button = name => page.getByRole("button", { name, exact:true });
	const control = name => editor.getByLabel(name, { exact:true });
	const viewer = page.locator(".viewer");
	const initialFiles = planeFiles(project);
	assert.ok(initialFiles.some(([name]) => name.endsWith("plane.vtk")));
	const initialCount = Number(await viewer.getAttribute("data-streamline-count"));
	assert.equal(initialCount, 331);

	await chooseOption(control("Streamline spacing mode"), "custom");
	await control("Streamline spacing (mm)").fill("0.3125");
	await button("Apply spacing").click();
	const waitForCount = count => page.waitForFunction(expected => {
		const data = document.querySelector(".viewer")?.dataset;
		return Number(data?.streamlineCount) === expected && !document.querySelector(".slice-status");
	}, count);
	await waitForCount(655);
	const denseCount = Number(await viewer.getAttribute("data-streamline-count"));
	await chooseOption(control("Streamline continuity"), "long");
	await waitForCount(450);
	const longCount = Number(await viewer.getAttribute("data-streamline-count"));

	async function exportPng(name) {
		const path = join(evidence, name);
		await app.evaluate(({ dialog }, filePath) => {
			dialog.showSaveDialog = async () => ({ canceled:false, filePath });
		}, path);
		await button("Export PNG").click();
		await editor.getByRole("status").filter({ hasText:"PNG exported: " + name }).waitFor();
		return path;
	}
	const width = control("Streamline line width");
	await chooseOption(width, "1");
	const viridis = await exportPng("dense-long-viridis.png");
	await chooseOption(control("Streamline colour map"), "rainbow");
	const thin = await exportPng("dense-long-rainbow.png");
	await chooseOption(width, "4");
	const thick = await exportPng("dense-long-wide.png");

	const pixels = await app.evaluate(measurePngs, [viridis, thin, thick]);
	assert.ok(pixels.changedModel > 1000 && pixels.changedRight > 500 && pixels.changedLeft < 30, JSON.stringify(pixels));
	assert.ok(pixels.warmSolid > 1000 && pixels.sameWarmSolid > pixels.warmSolid * .96, JSON.stringify(pixels));
	assert.ok(pixels.thinBlue > 500 && pixels.thickBlue > pixels.thinBlue * 1.3, JSON.stringify(pixels));
	await chooseOption(width, "1");
	const cameras = await checkSectionCamera(page, editor, project);

	await page.reload();
	await button("Project & results").waitFor();
	await page.evaluate(id => window.thermal.openRun(id), runId);
	await waitForCount(longCount);
	await button("Edit contours").click();
	const expected = {
		"Streamline colour map":"rainbow", "Streamline continuity":"long",
		"Streamline line width":"1", "Streamline spacing mode":"custom",
	};
	for (const [label, value] of Object.entries(expected)) {
		assert.equal(await control(label).getAttribute("data-value"), value);
	}
	assert.equal(Number(await control("Streamline spacing (mm)").inputValue()), .3125);
	assert.equal(await viewer.getAttribute("data-slice-position"), "3");
	assert.equal(await viewer.getAttribute("data-temperature-range"), "30,34");
	assert.equal(await viewer.getAttribute("data-speed-range"), "0,0.5");
	assert.deepEqual(planeFiles(project), initialFiles);
	await control("Streamline colour map").scrollIntoViewIfNeeded();
	await page.screenshot({ path:join(evidence, "flow-controls-desktop.png") });
	await checkViewerToolbar(page, evidence);
	const summary = { initialCount, denseCount, longCount, pixels, ...cameras, planeFiles:initialFiles.length };
	writeFileSync(join(evidence, "flow-controls-qa.json"), JSON.stringify(summary, null, 2));
	console.log("ok real trajectory density, continuity, independent PNG palettes and stroke widths, pan, camera restore and persisted view");
}
