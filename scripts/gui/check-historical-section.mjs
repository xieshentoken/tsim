import assert from "node:assert/strict";

export async function checkHistoricalSection(page, capture, record) {
	const trigger = (name, payload) => page.evaluate(({ name, payload }) => window.__thermalQA.trigger(name, payload), { name, payload });
	const failure = name => page.evaluate(value => window.__thermalQA.setFailure(value), name);
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	const { project, taskId } = await page.evaluate(() => window.thermal.status());
	const scope = { project, taskId };
	const runId = "original-coldplate@1234";
	await trigger("set-solver-results", [{ kind: "solverResult", outcome: "completed", entryId: "legacy", text: "Saved historical run", runId }]);
	await trigger("set-workflow", { draft: { taskId, revision: 1, fields: [] }, models: [], setupProblems: [], historicalMeshRunIds: [runId] });
	await page.reload();
	await page.getByRole("button", { name: "Chat", exact: true }).click();
	const viewer = page.locator(".viewer");
	const panel = viewer.getByRole("region", { name: "Historical run mesh", exact: true });
	const priorRange = await viewer.locator(".viewer-range").textContent();
	await page.locator(".chat-log").getByRole("button", { name: "View mesh for this run", exact: true }).click();
	await panel.getByText("Total: 42 cells", { exact: true }).waitFor();

	const waitForRead = (axis, coordinateMm) => page.waitForFunction(({ axis, coordinateMm }) =>
		window.__thermalQA.calls().then(calls => calls.some(call => call.name === "readHistoricalWorkflowSection" &&
			call.args[2].axis === axis && call.args[2].coordinateMm === coordinateMm)), { axis, coordinateMm });
	const release = (axis, coordinateMm) => trigger("release-model-window-view", `section:${runId}:${axis}:${coordinateMm}`);
	const axisButtons = panel.getByRole("group", { name: "Section axis", exact: true });
	const calculated = (axis, coordinateMm) => panel.getByRole("status").filter({
		hasText: `Section computed · ${axis.toUpperCase()} = ${coordinateMm.toFixed(6)} mm`,
	});

	await failure("historical-section:hold");
	await panel.getByRole("button", { name: "Local section", exact: true }).click();
	await waitForRead("z", 0.5);
	await axisButtons.getByRole("button", { name: "X", exact: true }).click();
	await waitForRead("x", 1.05);
	await release("x", 1.05);
	await calculated("x", 1.05).waitFor();
	await release("z", 0.5);
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	assert.equal(await calculated("x", 1.05).isVisible(), true);
	assert.equal(await calculated("z", 0.5).isVisible(), false);
	assert.equal(await axisButtons.getByRole("button", { name: "X", exact: true }).getAttribute("aria-pressed"), "true");
	record("historical section opens from the saved run and rejects the deliberately delayed Z reply after switching to X");

	await failure("");
	await axisButtons.getByRole("button", { name: "Y", exact: true }).click();
	await calculated("y", 0.5).waitFor();
	const slider = panel.getByRole("slider", { name: "Move section plane", exact: true });
	await slider.scrollIntoViewIfNeeded();
	const track = await slider.boundingBox();
	assert.ok(track);
	const countReads = async () => (await calls()).filter(call => call.name === "readHistoricalWorkflowSection").length;
	const beforeDrag = await countReads();
	const y = track.y + track.height / 2;
	await page.mouse.move(track.x + track.width / 2, y);
	await page.mouse.down();
	await page.mouse.move(track.x + track.width * .75, y, { steps: 4 });
	await panel.getByText("Previewing the section plane. Release to compute the section.", { exact: true }).waitFor();
	assert.equal(await countReads(), beforeDrag);
	await page.mouse.up();
	await page.waitForFunction(before => window.__thermalQA.calls().then(calls =>
		calls.filter(call => call.name === "readHistoricalWorkflowSection").length === before + 1), beforeDrag);
	await panel.getByRole("status").filter({ hasText: "Section computed · Y" }).waitFor();

	const dragHandle = viewer.getByRole("slider", { name: "Drag section plane", exact: true });
	const button = await dragHandle.boundingBox();
	assert.ok(button);
	const beforeCanvasDrag = await countReads();
	const startValue = Number(await dragHandle.getAttribute("aria-valuenow"));
	await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
	await page.mouse.down();
	await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2 + 32, { steps: 4 });
	await viewer.getByText("Plane preview · Release to compute", { exact: true }).waitFor();
	assert.ok(Number(await dragHandle.getAttribute("aria-valuenow")) < startValue);
	assert.equal(await countReads(), beforeCanvasDrag);
	await page.mouse.up();
	await page.waitForFunction(before => window.__thermalQA.calls().then(calls =>
		calls.filter(call => call.name === "readHistoricalWorkflowSection").length === before + 1), beforeCanvasDrag);
	await panel.getByRole("status").filter({ hasText: "Section computed · Y" }).waitFor();

	const scale = viewer.locator(".historical-section-scale");
	await scale.waitFor();
	const pixelsPerMm = () => scale.evaluate(element => Number.parseFloat(element.querySelector("i").style.width) /
		Number.parseFloat(element.querySelector("span").textContent));
	const initialScale = await pixelsPerMm();
	await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
	await page.waitForFunction(before => {
		const ruler = document.querySelector(".historical-section-scale");
		return Number.parseFloat(ruler?.querySelector("i")?.style.width) /
			Number.parseFloat(ruler?.querySelector("span")?.textContent) > before * 1.15;
	}, initialScale);

	await panel.getByText("Locate by point", { exact: true }).click();
	await panel.getByRole("button", { name: "Pick section point", exact: true }).click();
	const canvas = await viewer.locator(".viewer-canvas").boundingBox();
	assert.ok(canvas);
	await page.mouse.click(canvas.x + canvas.width / 2 - .55 * await pixelsPerMm(), canvas.y + canvas.height / 2);
	const pointX = panel.getByRole("textbox", { name: "Section point X(mm)", exact: true });
	await page.waitForFunction(() => !!document.querySelector('input[aria-label="Section point X(mm)"]')?.value);
	const pickedX = Number(await pointX.inputValue());
	assert.ok(Math.abs(pickedX - .5) < .025, `Picked X ${pickedX} on the synthetic plate section`);
	await axisButtons.getByRole("button", { name: "X", exact: true }).click();
	await panel.getByRole("button", { name: "Section through point", exact: true }).click();
	await calculated("x", pickedX).waitFor();
	await axisButtons.getByRole("button", { name: "Y", exact: true }).click();
	await calculated("y", .5).waitFor();
	record("slider and viewport drag preview locally, scale follows zoom, and a picked point positions a perpendicular section");
	await panel.getByRole("textbox", { name: "Section coordinate (mm)", exact: true }).fill("0.375");
	await panel.getByRole("button", { name: "Compute section", exact: true }).click();
	await calculated("y", 0.375).waitFor();

	await panel.getByText("Point-to-point measurement", { exact: true }).click();
	const exact = {
		fromMm: [0.25, 0.375, 0.125], toMm: [1.75, 0.375, 0.125],
	};
	for (const [index, values] of Object.values(exact).entries()) {
		for (const [i, axis] of ["X", "Y", "Z"].entries()) {
			await panel.getByRole("textbox", { name: `Endpoint ${index === 0 ? "A" : "B"} ${axis}(mm)`, exact: true }).fill(String(values[i]));
		}
	}
	await panel.getByRole("button", { name: "Measure between points", exact: true }).click();
	await panel.getByText("Line length 1.500000 mm", { exact: true }).waitFor();
	await panel.getByRole("listitem").filter({ hasText: /coolant.*3 unique native cells/ }).waitFor();
	await panel.getByText("Ambiguous face ownership · None", { exact: true }).waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "readHistoricalWorkflowSection").at(-1).args,
		[scope, runId, { identity: runId, axis: "y", coordinateMm: 0.375, measure: exact }]);
	const picked = [];
	for (const [name, delta] of [["A", -.55], ["B", .55]]) {
		const choose = panel.getByRole("button", { name: `Pick Endpoint ${name}`, exact: true });
		await choose.click();
		assert.equal(await choose.getAttribute("aria-pressed"), "true");
		const target = await viewer.locator(".viewer-canvas").boundingBox();
		assert.ok(target);
		await page.mouse.click(target.x + target.width / 2 + delta * await pixelsPerMm(), target.y + target.height / 2);
		await viewer.getByText(`Click the section to pick endpoint ${name}.`, { exact: true }).waitFor({ state: "hidden" });
		assert.equal(await choose.getAttribute("aria-pressed"), "false");
		const values = [];
		for (const axis of ["X", "Y", "Z"]) {
			values.push(Number(await panel.getByRole("textbox", { name: `Endpoint ${name} ${axis}(mm)`, exact: true }).inputValue()));
		}
		assert.ok(Math.abs(values[0] - (1.05 + delta)) < .025);
		assert.equal(values[1], .375);
		assert.ok(Math.abs(values[2] - .5) < .025);
		picked.push(values);
	}
	await panel.getByRole("button", { name: "Measure between points", exact: true }).click();
	const pickedLength = Math.hypot(...picked[0].map((value, i) => value - picked[1][i])).toFixed(6);
	const length = panel.getByText(`Line length ${pickedLength} mm`, { exact: true });
	await length.waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "readHistoricalWorkflowSection").at(-1).args[2].measure,
		{ fromMm: picked[0], toMm: picked[1] });
	await capture("historical-section-measurement.png");

	await panel.getByRole("button", { name: "Collapse mesh card", exact: true }).click();
	await calculated("y", 0.375).waitFor({ state: "hidden" });
	await panel.getByRole("button", { name: "Expand mesh card", exact: true }).click();
	await calculated("y", 0.375).waitFor();
	await length.waitFor();
	await panel.getByRole("button", { name: "Return to previous view", exact: true }).click();
	await panel.waitFor({ state: "hidden" });
	await page.getByRole("region", { name: "Simulation results", exact: true }).waitFor();
	assert.equal(await viewer.locator(".viewer-range").textContent(), priorRange);
	assert.deepEqual((await calls()).filter(call => ["simulationWorkflowAction", "prompt", "previewMesh"].includes(call.name)), []);
	record("typed and canvas-picked endpoints return measurements, survive card collapse, and restore the original results");
}
