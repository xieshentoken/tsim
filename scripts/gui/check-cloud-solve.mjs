import assert from "node:assert/strict";

export async function checkCloudSolve(page, capture, record) {
	const scope = { project: "default", taskId: "fixture-a" };
	const hash = "c".repeat(64);
	const spec = { geometry: { kind: "cad", file: "cad/source.step", bodies: [] }, heatSources: [], boundaries: [], materials: {}, assumptions: [], mesh: { mesher: "gmsh", resolution: "medium", maxCells: 10000 } };
	const mesh = { cells: 4200, regions: [], checkMeshPassed: true };
	const ready = { draft: { taskId: scope.taskId, revision: 2, title: "Cloud transfer fixture", fields: [] },
		models: [], setupProblems: [], setup: { hash, spec },
		execution: { stage: "mesh_ready", attemptId: "accepted-attempt", fingerprint: hash,
			message: "Checks passed", mesh } };
	const set = view => page.evaluate(payload => window.__thermalQA.trigger("set-workflow", payload), view);
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	await set(ready);
	await page.getByRole("button", { name: "Simulation Setup", exact: true }).click();
	const panel = page.getByRole("region", { name: "Cloud solve (manual transfer)", exact: true });
	const exportButton = panel.getByRole("button", { name: "Export cloud solve package", exact: true });
	const importButton = panel.getByRole("button", { name: "Import cloud solve results", exact: true });
	await exportButton.waitFor();
	await panel.getByRole("button", { name: "Save Colab notebook", exact: true }).click();
	await panel.getByRole("status").filter({ hasText: "Colab notebook saved: /fixture/downloads/cloud-solve-colab.ipynb" }).waitFor();
	assert.equal((await calls()).filter(call => call.name === "saveCloudColabNotebook").length, 1);
	await exportButton.click();
	await panel.getByText("/fixture/exports/cloud-fixture", { exact: true }).waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "exportCloudSolve").map(call => call.args), [[scope]]);
	await panel.getByText("Colab and Linux instructions", { exact: true }).click();
	await panel.getByText(/In Finder, right-click the exported package folder and choose Compress/).waitFor();
	await panel.getByText(/python3 run-remote.py --cores/).waitFor();
	await panel.getByText(/Download its/).waitFor();
	assert.equal(await page.getByRole("button", { name: "Start solver", exact: true }).isEnabled(), true);
	assert.equal((await calls()).some(call => call.name === "simulationWorkflowAction" || call.name === "prompt"), false);
	await capture("cloud-package-export.png");
	record("cloud export presents a task-scoped package and manual Linux transfer instructions without local solver or report calls");

	await page.evaluate(() => window.__thermalQA.setFailure("importCloudSolve"));
	await importButton.click();
	await panel.getByRole("alert").filter({ hasText: "UI fixture failure: importCloudSolve" }).waitFor();
	assert.equal(await page.getByRole("button", { name: "Start solver", exact: true }).isEnabled(), true);
	await page.evaluate(() => window.__thermalQA.setFailure("cloud:cancel"));
	await importButton.click();
	await panel.getByRole("alert").waitFor({ state: "hidden" });
	await page.evaluate(() => window.__thermalQA.setFailure(""));
	await importButton.click();
	await panel.getByText(/\/reportsim /).waitFor();
	await page.locator('.viewer[data-view-source="step"] canvas').first().waitFor();
	assert.equal(await page.locator(".viewer").getAttribute("data-sampled-boundary-points"), null, "Ordinary results do not gain checkpoint point overlays.");
	assert.equal((await calls()).some(call => call.name === "workflowViewport" && call.args[1]?.kind === "result"), true,
		"A verified manual cloud import must automatically load its actual temperature viewport.");
	await page.getByRole("button", { name: "Open result", exact: true }).waitFor();
	assert.equal(await page.getByRole("button", { name: "Start solver", exact: true }).count(), 0);
	await panel.getByText(/offline without a model provider/).waitFor();
	await capture("cloud-result-import.png");
	await importButton.click();
	assert.equal(await page.getByRole("button", { name: "Open result", exact: true }).count(), 1);
	await page.reload();
	await page.getByRole("button", { name: "Simulation Setup", exact: true }).click();
	await panel.getByText(/\/reportsim /).waitFor();
	await page.getByRole("button", { name: "Open result", exact: true }).click();
	await page.locator(".viewer canvas").first().waitFor();
	assert.equal((await calls()).some(call => call.name === "simulationWorkflowAction" || call.name === "prompt"), false);
	record("failed and cancelled imports remain retryable; verified returns expose actual result viewing and manual offline reports after duplicate import and reload");

	await set({ ...ready, setup: { hash: "d".repeat(64), spec } });
	assert.equal(await exportButton.isDisabled(), true);
	record("a stale accepted-mesh fingerprint disables cloud package export");
}
