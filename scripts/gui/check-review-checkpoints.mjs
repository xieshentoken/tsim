import assert from "node:assert/strict";
import { checkCheckpointSurfaceModes, checkNormalTemperatureModes } from "./check-thermal-surface-modes.mjs";

export async function checkReviewCheckpoints(page, capture, record) {
	const scope = { project: "default", taskId: "fixture-a" };
	const hash = "b".repeat(64);
	await page.evaluate(payload => window.__thermalQA.trigger("set-workflow", payload), {
		draft: { taskId: scope.taskId, revision: 2, title: "Review-grid validation fixture", fields: [] }, models: [], setupProblems: [],
		currentReviewGrid: { status: "current", selection: { meshSha256: hash, cells: 7369000 } },
	});
	await page.getByRole("button", { name: "Simulation Setup", exact: true }).click();
	await page.evaluate(() => localStorage.setItem("viewer.colormap", "coolwarm"));
	const storage = page.getByRole("region", { name: "Cloud return storage", exact: true });
	await storage.getByText("/fixture/projects/default/cases", { exact: true }).waitFor();
	await page.evaluate(() => window.__thermalQA.trigger("set-checkpoint-status", { importing: true }));
	await storage.getByRole("status").filter({ hasText: "Verifying the archives and reading native temperatures…" }).waitFor();
	await page.evaluate(() => window.__thermalQA.trigger("set-checkpoint-status", { importing: false, error: "Checkpoint archive failed validation" }));
	await storage.getByRole("alert").filter({ hasText: "Checkpoint archive failed validation" }).waitFor();
	await page.evaluate(() => window.__thermalQA.trigger("set-checkpoint-status", {}));
	await storage.getByRole("alert").waitFor({ state: "hidden" });
	await storage.getByRole("button", { name: "Choose folder…", exact: true }).click();
	await storage.getByText("/fixture/custom cloud returns", { exact: true }).waitFor();
	await storage.getByRole("button", { name: "Use project default", exact: true }).click();
	await storage.getByText("/fixture/projects/default/cases", { exact: true }).waitFor();
	await page.getByRole("button", { name: "Import existing checkpoint…", exact: true }).click();
	await page.getByRole("region", { name: "Review-grid thermal validation", exact: true }).getByRole("status")
		.filter({ hasText: "Verifying the archives and reading native temperatures…" }).waitFor();
	const viewer = page.locator('.viewer[data-review-grid-checkpoint="checkpoint-25"]');
	await viewer.waitFor();
	await viewer.locator("canvas").first().waitFor();
	await viewer.getByText("Sampled boundary temperatures", { exact: true }).waitFor();
	await page.waitForFunction(() => Number(document.querySelector('.viewer[data-review-grid-checkpoint]')?.getAttribute("data-sampled-boundary-points")) > 0);
	assert.equal(await viewer.getAttribute("data-checkpoint-point-size"), "2.5");
	assert.equal(await viewer.getByRole("combobox", { name: "Colour map", exact: true }).getAttribute("data-value"), "viridis");
	assert.equal(await viewer.getAttribute("data-display"), "surface");
	assert.equal(await viewer.getByRole("button", { name: "Edit contours", exact: true }).count(), 0);
	await viewer.getByRole("combobox", { name: "Temperature display", exact: true }).click();
	assert.equal(await page.getByRole("option", { name: "Slice", exact: true }).getAttribute("aria-disabled"), "true");
	assert.equal(await page.getByRole("option", { name: "Flow + solid section", exact: true }).count(), 0);
	await page.keyboard.press("Escape");
	await page.getByText("Unconverged validation result. Temperatures are provisional.", { exact: true }).waitFor();
	await capture("review-checkpoint-return.png");
	const nativePoints = Number(await viewer.getAttribute("data-sampled-boundary-points"));
	await viewer.getByRole("combobox", { name: "Colour map", exact: true }).click();
	await page.getByRole("option", { name: "Plasma", exact: true }).click();
	assert.equal(await page.evaluate(() => localStorage.getItem("viewer.colormap")), "coolwarm", "Checkpoint palette changes must preserve the ordinary viewer preference.");
	assert.equal(await page.evaluate(() => localStorage.getItem("viewer.checkpoint-colormap")), "plasma");
	record(`checkpoint displays ${nativePoints.toLocaleString("en")} exact native sampled vertex temperatures at 2.5 CSS px, sharing surface range; checkpoint palette is independent of ordinary results`);
	await checkCheckpointSurfaceModes(page, viewer, capture, record);
	await page.getByRole("region", { name: "Review-grid thermal validation", exact: true }).getByRole("status")
		.filter({ hasText: "Checkpoint opened and saved." }).waitFor();
	const openedBeforeDuplicate = (await page.evaluate(() => window.__thermalQA.calls())).filter(call => call.name === "openReviewGridCheckpoint").length;
	await page.getByRole("button", { name: "Import existing checkpoint…", exact: true }).click();
	await page.waitForFunction(before => window.__thermalQA.calls().then(calls => calls.filter(call => call.name === "openReviewGridCheckpoint").length > before), openedBeforeDuplicate);
	record("checkpoint return automatically displays provisional surface temperatures with native default/custom storage controls");
	await page.getByRole("button", { name: "Project & results", exact: true }).click();
	const drawer = page.getByRole("complementary", { name: "Project", exact: true });
	await drawer.getByRole("tab", { name: /^Results/ }).click();
	await drawer.getByRole("list", { name: "Review-grid checkpoints", exact: true }).getByText(/iteration 25/).waitFor();
	await drawer.getByRole("button", { name: "Open checkpoint", exact: true }).click();
	await viewer.waitFor();
	await page.reload();
	await viewer.waitFor();
	assert.equal(await viewer.getByRole("combobox", { name: "Colour map", exact: true }).getAttribute("data-value"), "plasma");
	await page.getByText("Unconverged validation result. Temperatures are provisional.", { exact: true }).waitFor();
	const otherTask = { ...scope, taskId: "other-task", id: "other-task-checkpoint", title: "Other task saved checkpoint", meshSha256: hash,
		cells: 7369000, iteration: 50, createdAt: "2026-12-02T13:00:00Z", converged: false, validationStatus: "unconverged", path: "/fixture/checkpoint-other" };
	await page.evaluate(row => window.__thermalQA.trigger("receive-review-checkpoint", row), otherTask);
	await page.getByRole("button", { name: "Project & results", exact: true }).click();
	await drawer.getByRole("tab", { name: /^Results/ }).click();
	await drawer.getByRole("list", { name: "Review-grid checkpoints", exact: true }).locator("li").filter({ hasText: "Other task saved checkpoint" })
		.getByRole("button", { name: "Open checkpoint", exact: true }).click();
	await page.locator('.viewer[data-review-grid-checkpoint="other-task-checkpoint"]').waitFor();
	const calls = await page.evaluate(() => window.__thermalQA.calls());
	assert.deepEqual(calls.filter(call => call.name === "openReviewGridCheckpoint").at(-1).args, [scope, "other-task-checkpoint"],
		"Opening another task's saved checkpoint must send the active project/task scope to the host.");
	assert.equal(calls.some(call => ["simulationWorkflowAction", "prompt", "sampleSlice", "sampleFlowSlice", "saveContourView", "exportContourImage"].includes(call.name)), false);
	record("saved checkpoint reopens from Project & results and restores after reload without solver, report, volume sampling or unsupported contour persistence");
	await checkNormalTemperatureModes(page, record);
}
