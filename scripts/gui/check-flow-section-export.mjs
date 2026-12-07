import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseOption } from "./select.mjs";

/** An empty cover is informational; both substantive layers are required for a flow PNG. */
export async function checkFlowSectionExport(page,app,capture,record,profile) {
	await page.evaluate(()=>window.__thermalQA.trigger("view-flow-multi-solid"));
	const editor=page.getByRole("complementary",{name:"Contour editor"});
	const display=page.getByLabel("Temperature display",{exact:true});
	const readyExport=enabled=>page.waitForFunction(expected=>{
		const button=[...document.querySelectorAll(".contour-editor button")].find(b=>b.textContent==="Export PNG");
		return button && button.disabled===!expected;
	},enabled);
	const move=async(position,behavior="")=>{
		await page.evaluate(name=>window.__thermalQA.setFailure(name),behavior);
		await page.getByLabel("Slice coordinate (mm)",{exact:true}).fill(String(position));
		await page.getByRole("button",{name:"Apply position",exact:true}).click();
	};
	await chooseOption(display,"flow");
	await move(1);
	await page.locator(".slice-status").filter({hasText:"No intersection: cover."}).waitFor();
	await readyExport(true);
	assert.equal(await page.locator(".viewer").getAttribute("data-visible-regions"),"plate");
	assert.equal(await page.locator(".viewer").getAttribute("data-streamline-count"),"1");
	const samplingCalls = async () => (await page.evaluate(() => window.__thermalQA.calls()))
		.filter(call => ["sampleSlice", "sampleFlowSlice"].includes(call.name)).length;
	const beforeStyle = await samplingCalls();
	await chooseOption(editor.getByLabel("Streamline line width", {exact:true}), "8");
	await chooseOption(editor.getByLabel("Streamline colour map", {exact:true}), "plasma");
	await page.waitForFunction(() => document.querySelector(".viewer")?.dataset.flowLineWidth === "8");
	await page.waitForTimeout(500); // Exceed the sampling hook debounce before checking for unwanted IPC.
	assert.equal(await samplingCalls(), beforeStyle, "Line width and streamline colour map must only redraw");
	assert.equal(await editor.getByLabel("Streamline colour map", {exact:true}).getAttribute("data-value"), "plasma");
	await chooseOption(editor.getByLabel("Streamline line width", {exact:true}), "2");
	await chooseOption(editor.getByLabel("Streamline colour map", {exact:true}), "viridis");
	record("streamline line width and colour map update their display controls without resampling velocity or temperature");
	const waitSpacing = expected => page.waitForFunction(value=>document.querySelector(".viewer")?.dataset.flowSpacing === String(value),expected);
	await chooseOption(editor.getByLabel("Streamline spacing mode",{exact:true}),"custom");
	const spacing = editor.getByLabel("Streamline spacing (mm)",{exact:true});
	await spacing.fill("3");
	await editor.getByRole("button",{name:"Apply spacing",exact:true}).click();
	await editor.getByRole("alert").filter({hasText:"Enter a spacing from 0.1 to 2.5 mm."}).waitFor();
	assert.equal(await editor.getByRole("button",{name:"Save view",exact:true}).isDisabled(),true);
	for (const bound of [await spacing.getAttribute("min"),await spacing.getAttribute("max")]) {
		await spacing.fill(bound);
		await editor.getByRole("button",{name:"Apply spacing",exact:true}).click();
		await waitSpacing(Number(bound));
	}
	await page.evaluate(()=>window.__thermalQA.setFailure("fail-flow"));
	await chooseOption(editor.getByLabel("Streamline continuity",{exact:true}),"long");
	await page.getByRole("alert").filter({hasText:"Synthetic flow sampling failure"}).waitFor();
	assert.equal(await editor.getByRole("button",{name:"Fine spacing",exact:true}).isEnabled(),true);
	assert.equal(await spacing.getAttribute("min"),"0.1");
	assert.equal(await spacing.getAttribute("max"),"2.5");
	await page.evaluate(()=>window.__thermalQA.setFailure(""));
	await editor.getByRole("button",{name:"Fine spacing",exact:true}).click();
	await waitSpacing(.625/4);
	await editor.getByRole("button",{name:"Fine spacing",exact:true}).click();
	assert.equal(await spacing.inputValue(),String(.625/4));
	await chooseOption(editor.getByLabel("Streamline spacing mode",{exact:true}),"auto");
	await waitSpacing(.625);
	await chooseOption(editor.getByLabel("Streamline continuity",{exact:true}),"standard");
	await readyExport(true);
	record("dynamic spacing boundaries are editable exactly; invalid values block save; failed sampling retains ranges and recovers through a stable Fine preset or Automatic");
	await editor.getByRole("button",{name:"Export PNG",exact:true}).click();
	await editor.getByRole("status").filter({hasText:"PNG exported:"}).waitFor();
	const png=join(profile,"exported-contour.png");assert.equal(readFileSync(png).subarray(1,4).toString(),"PNG");
	const size=await app.evaluate(({nativeImage},path)=>nativeImage.createFromPath(path).getSize(),png);assert.ok(size.width>500&&size.height>300);
	await capture("flow-section-with-empty-cover.png");
	record("a valid solid section and real polyline export a native PNG while a non-intersecting cover remains visible as an informational notice");

	await move(1.1,"empty-plate");
	await page.locator(".slice-status").filter({hasText:"This plane does not intersect"}).waitFor();
	await readyExport(false);
	assert.equal(await page.locator(".viewer").getAttribute("data-visible-regions"),"");
	await move(1.2,"empty-flow");
	await page.locator(".slice-status").filter({hasText:"No in-plane streamlines"}).waitFor();
	await readyExport(false);
	assert.equal(await page.locator(".viewer").getAttribute("data-streamline-count"),"0");
	await move(1.3,"fail-plate");
	await page.getByRole("alert").filter({hasText:"plate sampling"}).waitFor();
	await readyExport(false);
	await move(1.4,"slowSlices");
	await page.locator(".slice-status").filter({hasText:"Sampling velocity"}).waitFor();
	await readyExport(false);
	await page.locator(".slice-status").filter({hasText:"No intersection: cover."}).waitFor();
	await readyExport(true);
	record("flow PNG stays disabled without a solid temperature layer, without a streamline, on sampling errors and while sampling, then recovers when both layers complete");

	await page.evaluate(()=>window.__thermalQA.setFailure(""));
	await chooseOption(display,"slice");
	await page.locator(".slice-status").filter({hasText:"No intersection: cover."}).waitFor();
	await readyExport(false);
	assert.equal(await page.locator(".viewer").getAttribute("data-display"),"slice");
	record("the existing slice mode keeps its original partial-intersection export restriction");
}
