import assert from "node:assert/strict";
import { join } from "node:path";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { chooseOption } from "./select.mjs";

// Solid faces use Inferno. Saturated blue in the central plot comes from the Rainbow velocity lines.
function bluePixels({ nativeImage }, file) {
	const image = nativeImage.createFromPath(file);
	const { width, height } = image.getSize();
	const bgra = image.toBitmap();
	let blue = 0;
	for (let y = Math.ceil(height * .18); y < height * .9; y++) {
		for (let x = Math.ceil(width * .13); x < width * .87; x++) {
			const offset = (y * width + x) * 4;
			if (bgra[offset] - bgra[offset + 2] > 85) blue++;
		}
	}
	return blue;
}

/** Use the real main/preload/renderer, native output writer and a copy of a solved cold plate. */
export async function checkFineFlow({ app, page, editor, evidence, project, runId, z, spacing }) {
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1680, 960));
	const button = name => page.getByRole("button", { name, exact:true });
	const style = name => editor.getByLabel(name, { exact:true });
	for (const action of ["Hide assistant", "Hide results"]) {
		if (await button(action).isVisible()) await button(action).click();
	}
	await button("Reset view").click();
	await chooseOption(page.getByLabel("Temperature display", { exact:true }), "flow");
	await page.getByLabel("Slice coordinate (mm)", { exact:true }).fill(String(z));
	await button("Apply position").click();
	const viewer = page.locator(".viewer");
	const waitForSection = expectedSpacing => page.waitForFunction(({z, expectedSpacing}) => {
		const data = document.querySelector(".viewer")?.dataset;
		return data?.display === "flow" && Number(data.slicePosition) === z &&
			Number(data.streamlineCount) > 0 && !document.querySelector(".slice-status") &&
			(expectedSpacing === undefined || Math.abs(Number(data.flowSpacing) - expectedSpacing) < 1e-8);
	}, {z, expectedSpacing}, { timeout:100_000 });
	await waitForSection();
	assert.equal(await style("Streamline line width").getAttribute("data-value"), "0.5");
	const initial = Number(await viewer.getAttribute("data-streamline-count"));
	const autoSpacing = Number(await viewer.getAttribute("data-flow-spacing"));
	await button("Fine spacing").click();
	await waitForSection(Number(await style("Streamline spacing (mm)").inputValue()));
	const preset = Number(await viewer.getAttribute("data-flow-spacing"));
	assert.ok(preset < autoSpacing);
	const input = style("Streamline spacing (mm)");
	const min = Number(await input.getAttribute("min"));
	const max = Number(await input.getAttribute("max"));
	assert.ok(min > 0 && min <= spacing && max >= autoSpacing);
	await input.fill(String(spacing));
	await button("Apply spacing").click();
	await waitForSection(spacing);
	const lines = Number(await viewer.getAttribute("data-streamline-count"));
	assert.ok(lines > initial);
	await chooseOption(page.getByLabel("Colour map", { exact:true }), "inferno");
	await chooseOption(style("Streamline colour map"), "rainbow");
	await editor.getByRole("button", { name:"View Z", exact:true }).click();
	await button("Zoom in").click();
	await button("Zoom in").click();

	const captures = [];
	for (const width of ["0.5", "0.1", "0.25"]) {
		const control = style("Streamline line width");
		if ((await control.getAttribute("data-value")) !== width) await chooseOption(control, width);
		const name = `Z${z}mm-spacing-${spacing}mm-stroke-${width}px.png`;
		const output = join(evidence, name);
		await app.evaluate(({ dialog }, filePath) => {
			dialog.showSaveDialog = async () => ({ canceled:false, filePath });
		}, output);
		await button("Export PNG").click();
		await editor.getByRole("status").filter({ hasText:"PNG exported: " + name }).waitFor();
		captures.push({ width, bluePixels:await app.evaluate(bluePixels, output) });
	}
	const [normal, hairline, quarter] = captures;
	assert.ok(hairline.bluePixels > 0 && hairline.bluePixels < quarter.bluePixels && quarter.bluePixels < normal.bluePixels, JSON.stringify(captures));
	await button("Save view").click();
	await editor.getByText("View saved for this result.", { exact:true }).waitFor();
	await page.reload();
	await button("Project & results").waitFor();
	await page.evaluate(id => window.thermal.openRun(id), runId);
	await waitForSection(spacing);
	await button("Edit contours").click();
	assert.equal(await style("Streamline line width").getAttribute("data-value"), "0.25");
	assert.equal(Number(await viewer.getAttribute("data-streamline-count")), lines);

	// Reopen a copy of the old sidecar shape with a spacing that the former editor accepted.
	const sidecars = join(project, ".thermal", "contour-views");
	const files = readdirSync(sidecars).filter(file => file.endsWith(".json"));
	assert.equal(files.length, 1);
	const path = join(sidecars, files[0]);
	const saved = JSON.parse(readFileSync(path, "utf8"));
	delete saved.settings.flowLineWidth;
	const oldSpacing = max * 2;
	saved.settings.flowSpacingMm = oldSpacing;
	writeFileSync(path, JSON.stringify(saved));
	await page.reload();
	await button("Project & results").waitFor();
	await page.evaluate(id => window.thermal.openRun(id), runId);
	await waitForSection(oldSpacing);
	await button("Edit contours").click();
	assert.equal(await style("Streamline line width").getAttribute("data-value"), "2");
	assert.equal(Number(await input.inputValue()), oldSpacing);
	await button("Save view").click();
	await editor.getByText("View saved for this result.", { exact:true }).waitFor();
	assert.equal(JSON.parse(readFileSync(path, "utf8")).settings.flowSpacingMm, oldSpacing);
	await input.fill(String(oldSpacing * .9));
	await button("Apply spacing").click();
	await editor.getByRole("alert").filter({ hasText:"Enter a spacing" }).waitFor();
	assert.ok(await button("Save view").isDisabled());
	await button("Fine spacing").click();
	await waitForSection(preset);
	const summary = { z, min, max, autoSpacing, preset, spacing, initial, lines, captures };
	writeFileSync(join(evidence, "fine-flow.json"), JSON.stringify(summary, null, 2));
	console.log("ok fine spacing, subpixel strokes in native PNG and saved result:", JSON.stringify(summary));
}
