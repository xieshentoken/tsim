import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { chooseOption } from "./select.mjs";
import { checkNativeFlowControls } from "./check-native-flow-controls.mjs";

/** Real renderer and native sampling against the saved synthetic pin-fin benchmark. */
export async function checkNativePinFinSection({ page, app, editor, evidence, project, runId }) {
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1680, 960));
	for (const name of ["Hide assistant", "Hide results"]) {
		const button = page.getByRole("button", { name, exact:true });
		if (await button.isVisible()) await button.click();
	}
	await editor.getByRole("button", {name:"Reset view", exact:true}).click();
	await chooseOption(page.getByLabel("Temperature display", {exact:true}), "flow");
	await chooseOption(page.getByLabel("Slice plane", {exact:true}), "z");
	await page.getByLabel("Slice coordinate (mm)", {exact:true}).fill("3");
	await page.getByRole("button", {name:"Apply position", exact:true}).click();
	const waitForSection = () => page.waitForFunction(() => {
		const data = document.querySelector(".viewer")?.dataset;
		return data?.display === "flow" && data.slicePosition === "3" && Number(data.streamlineCount) > 0 && !document.querySelector(".slice-status");
	}, null, {timeout:90000});
	await waitForSection();
	await chooseOption(page.getByLabel("Colour map", {exact:true}), "inferno");
	await chooseOption(page.getByLabel("Streamline colour map", {exact:true}), "viridis");
	await editor.getByLabel("Mark maximum", {exact:true}).uncheck();
	await editor.getByLabel("Contour minimum", {exact:true}).fill("30");
	await editor.getByLabel("Contour maximum", {exact:true}).fill("34");
	await editor.getByRole("button", {name:"Apply limits", exact:true}).click();
	await editor.getByLabel("Speed minimum", {exact:true}).fill("0");
	await editor.getByLabel("Speed maximum", {exact:true}).fill("0.5");
	await editor.getByRole("button", {name:"Apply speed limits", exact:true}).click();
	await editor.getByRole("button", {name:"View Z", exact:true}).click();
	for (let step = 0; step < 2; step++) await page.getByRole("button", {name:"Zoom in", exact:true}).click();
	await editor.getByRole("button", {name:"Save view", exact:true}).click();
	await editor.getByText("View saved for this result.", {exact:true}).waitFor();
	await page.reload();
	await page.getByRole("button", {name:"Project & results", exact:true}).waitFor();
	await page.evaluate(id => window.thermal.openRun(id), runId);
	await waitForSection();
	await page.getByRole("button", {name:"Edit contours", exact:true}).click();
	const data = await page.locator(".viewer").evaluate(el => ({...el.dataset}));
	assert.equal(data.temperatureRange, "30,34");
	assert.equal(data.speedRange, "0,0.5");
	assert.equal(await page.getByLabel("Streamline colour map", {exact:true}).getAttribute("data-value"), "viridis");
	const destination = join(evidence, "ThermalSim-pin-fin-Z3mm.png");
	await app.evaluate(({dialog}, path) => { dialog.showSaveDialog = async () => ({canceled:false, filePath:path}); }, destination);
	await editor.getByRole("button", {name:"Export PNG", exact:true}).click();
	await editor.getByRole("status").filter({hasText:"PNG exported:"}).waitFor();
	assert.equal(readFileSync(destination).subarray(1,4).toString(), "PNG");
	await page.screenshot({path:join(evidence, "desktop-flow-section.png")});
	const plane = await page.evaluate(async id => {
		const plane = {runId:id, axis:"z", time:"591", positionMm:3};
		const flow = await window.thermal.sampleFlowSlice({...plane, region:"coolant"});
		const solid = await window.thermal.sampleSlice({...plane, region:"plate"});
		function serialize(patch, field) {
			return { points:[...patch.positionsMm], triangles:[...patch.triangles], values:[...field] };
		}
		return { fluid:serialize(flow.patch, flow.patch.velocityMps), solid:serialize(solid.patch, solid.patch.temperatureC),
			speedRange:flow.rangeMps, temperatureRange:solid.rangeC, lineCount:flow.streamlines.offsets.length - 1 };
	}, runId);
	assert.equal(plane.lineCount, Number(data.streamlineCount));
	assert.ok(plane.speedRange[1] > 0 && plane.temperatureRange[1] > plane.temperatureRange[0]);
	writeFileSync(join(evidence, "desktop-section-samples.json"), JSON.stringify(plane));
	console.log("ok saved and reopened a real 3 mm section, two independent fixed scales, native PNG and sampled fields");
	await checkNativeFlowControls({ page, app, editor, evidence, project, runId });
}
