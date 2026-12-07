import assert from "node:assert/strict";
import { selectProjectTab } from "./check-project-navigation.mjs";

export async function checkModelWindow(page, record) {
	const trigger = (name, payload) => page.evaluate(({ name, payload }) => window.__thermalQA.trigger(name, payload), { name, payload });
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	const { project, taskId } = await page.evaluate(() => window.thermal.status());
	const scope = { project, taskId };
	const sha256 = "a".repeat(64);
	const model = { id: "reopened-step", name: "reopened.step", file: "cad/reopened.step", sha256, role: "setup" };
	const source = { file: model.file, sha256, revision: 1 };
	const mesh = { identity: "b".repeat(64), status: "local", caseId: "reopened-checked-case", cells: 42,
		check: "passed", message: "The current Case has a saved OpenFOAM mesh." };
	await trigger("set-workflow", { draft: { taskId, revision: 1, fields: [] }, models: [], setupProblems: [], previewModels: [model],
		modelWindow: { scope, source, preview: model, mesh, cad: [] } });
	await page.evaluate(() => window.__thermalQA.setFailure("model-window:hold"));

	const viewer = page.locator(".viewer");
	const actual = viewer.locator('[role="status"]').filter({ hasText: /^Actual mesh$/ });
	const resolved = page.locator('.viewer[data-model-window-view="polyMesh"]');
	const heading = page.getByRole("heading", { name: mesh.caseId, exact: true });
	const stepLoading = viewer.locator(".preview-status").filter({ hasText: model.name });
	const waitCall = (name, start) => page.waitForFunction(async ({ name, start }) =>
		(await window.__thermalQA.calls()).slice(start).some(call => call.name === name), { name, start });
	for (const stepFirst of [true, false]) {
		const start = (await calls()).length;
		await page.reload();
		await page.getByRole("button", { name: "Inspection & mesh", exact: true }).click();
		await page.getByRole("button", { name: "View actual mesh", exact: true }).click();
		await waitCall("previewWorkflowModel", start);
		await waitCall("previewWorkflowMesh", start);
		await stepLoading.waitFor();
		if (stepFirst) {
			await trigger("release-model-window-view", "step");
			await stepLoading.waitFor({ state: "hidden" });
			await page.getByRole("button", { name: "Reading saved mesh…", exact: true }).waitFor();
			await trigger("release-model-window-view", "mesh");
		} else {
			await trigger("release-model-window-view", "mesh");
			await resolved.waitFor();
			await trigger("release-model-window-view", "step");
			await stepLoading.waitFor({ state: "hidden" });
		}
		await actual.waitFor();
		await resolved.waitFor();
		await heading.waitFor();
		const sent = (await calls()).slice(start).filter(call => call.name === "previewWorkflowMesh");
		assert.deepEqual(sent, [{ name: "previewWorkflowMesh", args: [scope, mesh.identity] }]);
	}
	const models = await selectProjectTab(page, "models");
	await models.locator(".file-list li").filter({ hasText: "cad/cold-plate.step" }).getByRole("button", { name: "Preview", exact: true }).click();
	await resolved.waitFor({ state: "hidden" });
	await page.getByRole("heading", { name: "cad/cold-plate.step", exact: true }).waitFor();
	assert.equal(await actual.count(), 0);
	assert.equal((await calls()).filter(call => call.name === "simulationWorkflowAction").length, 0);
	record("reopened mesh survives automatic STEP arriving before or after the mesh response, and explicit STEP navigation clears it");
}
