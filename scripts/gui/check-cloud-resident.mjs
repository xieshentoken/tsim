import { createTaskFromMenu } from "./project-task-menu.mjs";
import assert from "node:assert/strict";

export async function checkCloudResident(page, capture, record) {
	const scope = { project: "default", taskId: "fixture-a" };
	const hash = "c".repeat(64);
	const spec = { geometry: { kind: "cad", file: "cad/source.step", bodies: [] }, heatSources: [], boundaries: [],
		materials: {}, assumptions: [], mesh: { mesher: "gmsh", resolution: "medium", maxCells: 10000 } };
	const view = { draft: { taskId: scope.taskId, revision: 2, title: "In-place cloud workflow fixture", fields: [] },
		models: [], setupProblems: [], setup: { hash, spec },
		analysis: { id: "fixture-analysis", stage: "awaiting_setup", message: "Confirm the setup.", findings: [] },
		guidedMesh: { identity: "mesh-options", specHash: hash, report: { options: [
			{ id: "rectilinear-medium", scheme: "rectilinear", level: "medium", label: "Medium rectilinear", cells: 4180,
				memoryGB: 0.5, detail: "Rectilinear thermal fixture", available: true, fits: true },
		], notes: [] } },
		stages: { current: "mesh", stages: ["mesh", "solve", "verify"].map((id, index) => ({
			id, label: ["Mesh", "Solve", "Verify"][index], status: "open", detail: "Waiting for this stage.", evidence: [],
		})) },
	};
	const setWorkflow = next => page.evaluate(payload => window.__thermalQA.trigger("set-workflow", payload), next);
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	const fail = mode => page.evaluate(value => window.__thermalQA.setFailure(value), mode);
	const setup = page.getByRole("button", { name: "Simulation Setup", exact: true });
	const chat = page.getByRole("button", { name: "Chat", exact: true });
	const panel = page.getByRole("region", { name: "Cloud computation (Colab CLI)", exact: true });
	const proof = panel.getByRole("region", { name: "Remote mesh acceptance", exact: true });
	const chatReceipt = page.getByRole("region", { name: "Chat", exact: true }).getByText(/^Cloud mesh accepted on runtime\./);
	const localStart = page.getByRole("button", { name: "Start solver", exact: true });
	const openResult = page.getByRole("button", { name: "Open result", exact: true });
	const stages = page.getByRole("list", { name: "Analysis stages", exact: true });
	const btn = name => panel.getByRole("button", { name, exact: true });
	const status = value => panel.getByRole("status").filter({ hasText: value });
	const prepareMesh = btn("Prepare cloud mesh");
	const approveMesh = btn("Approve and submit cloud mesh");
	const prepareSolve = btn("Prepare in-place cloud solve");
	const approveSolve = btn("Approve and submit in-place cloud solve");
	const refresh = btn("Refresh cloud job status");
	const retrieve = btn("Download and verify full results");
	const connect = async session => {
		await panel.getByLabel("Colab session name", { exact: true }).fill(session);
		await btn("Choose CLI and connect").click();
	};

	await setWorkflow(view);
	await setup.click();
	await connect("desktop-fixture");
	await panel.getByLabel("Cloud mesh resolution").selectOption("rectilinear-medium");
	assert.equal(await panel.getByLabel("Cloud mesh destination").inputValue(), "runtime");
	await prepareMesh.click();
	await approveMesh.waitFor();
	assert.equal((await calls()).filter(call => call.name === "approveCloudJob").length, 0);
	assert.deepEqual((await calls()).find(call => call.name === "prepareCloudJob").args, [scope, {
		targetId: "colab-fixture", kind: "mesh", retainOnTarget: true, revision: 2, specHash: hash,
		cores: 1, memoryGiB: 1, wallMinutes: 30,
		meshOption: { identity: "mesh-options", optionId: "rectilinear-medium" },
	}]);
	await approveMesh.click();
	await status("Queued").waitFor();
	await fail("cloud-job:completed");
	await refresh.click();
	await status("Cloud mesh accepted on runtime").waitFor();
	await stages.getByText("done", { exact: false }).waitFor();
	assert.match(await stages.locator('[aria-current="step"]').textContent(), /Solve.*open/);
	await proof.getByText("4,200 accepted cells", { exact: true }).waitFor();
	await proof.getByText("Google Colab standard CPU · desktop-fixture", { exact: true }).waitFor();
	await proof.getByText("Mesh acceptance evidence", { exact: true }).click();
	await proof.getByText("a".repeat(64), { exact: true }).waitFor();
	await proof.getByText("15 mesh files covered by the receipt", { exact: true }).waitFor();
	await prepareSolve.waitFor();
	assert.equal(await localStart.count(), 0);
	assert.equal(await approveSolve.count(), 0);
	assert.equal(await btn("Download and check cloud mesh").count(), 0);
	assert.equal((await calls()).filter(call => call.name === "retrieveCloudJob").length, 0);
	await capture("resident-mesh-accepted.png");

	await chat.click();
	await chatReceipt.waitFor();
	assert.match(await chatReceipt.textContent(), /4,200 cells.*desktop-fixture.*cloud-fixture-1/);
	assert.equal(await chatReceipt.count(), 1);
	await page.reload();
	await chat.click();
	await chatReceipt.waitFor();
	assert.equal(await chatReceipt.count(), 1);
	assert.equal((await calls()).filter(call => call.name === "approveCloudJob").length, 1);
	assert.equal((await calls()).some(call => call.name === "prompt" || call.name === "simulationWorkflowAction"), false);
	record("a separate mesh approval produces a checked remote receipt and one saved notice in the original chat, with no mesh download or solver start");

	await setup.click();
	await btn("Change Colab runtime").click();
	await connect("desktop-other");
	await panel.getByText("Connect the mesh’s original runtime to prepare an in-place solve.", { exact: true }).waitFor();
	assert.equal(await prepareSolve.count(), 0);
	await btn("Choose a new cloud mesh").click();
	await prepareMesh.waitFor();
	assert.equal((await calls()).filter(call => call.name === "approveCloudJob").length, 1);
	await btn("Back to accepted mesh").click();
	assert.equal(await prepareMesh.count(), 0);
	await btn("Change Colab runtime").click();
	await connect("desktop-fixture");
	await prepareSolve.waitFor();

	const preparedView = await page.evaluate(scope => window.thermal.simulationWorkflow(scope), scope);
	const changed = { ...preparedView, draft: { ...preparedView.draft, revision: 3 } };
	await setWorkflow(changed);
	await proof.getByText("This receipt belongs to an earlier setup.", { exact: true }).waitFor();
	assert.equal(await prepareSolve.count(), 0);
	await setWorkflow(preparedView);
	await prepareSolve.click();
	await approveSolve.waitFor();
	await panel.getByText(/to transfer \(solver inputs\)/).waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "prepareCloudJob").at(-1).args, [scope, {
		targetId: "colab-fixture", kind: "resident-solve", meshJobId: "cloud-fixture-1", cores: 1, memoryGiB: 1, wallMinutes: 30,
	}]);
	assert.equal((await calls()).filter(call => call.name === "approveCloudJob").length, 1);
	await setWorkflow(changed);
	await page.waitForFunction(() => [...document.querySelectorAll(".cloud-job-panel button")].some(button =>
		button.textContent.trim() === "Approve and submit in-place cloud solve" && button.disabled));
	await setWorkflow(preparedView);
	await fail("cloud-job:submission-unknown");
	await approveSolve.click();
	await status("Submission status unknown").waitFor();
	await fail("");
	await btn("Resume same job").click();
	await status("Queued").waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "approveCloudJob").map(call => call.args[1].jobId), ["cloud-fixture-1", "cloud-fixture-2"]);
	assert.deepEqual((await calls()).filter(call => call.name === "resumeCloudJob").map(call => call.args[1]), ["cloud-fixture-2"]);
	record("the independently approved solve uses the accepted mesh job on its original runtime, blocks stale setup, and resumes the same solve job");

	await fail("cloud-job:completed");
	await refresh.click();
	const preview = panel.getByRole("region", { name: "Cloud temperature preview", exact: true });
	await preview.waitFor();
	assert.equal(await openResult.count(), 0);
	assert.equal((await calls()).filter(call => call.name === "retrieveCloudJob").length, 0);
	assert.equal(await panel.getByText(/\/reportsim/).count(), 0);
	await preview.locator("canvas").scrollIntoViewIfNeeded();
	await capture("resident-temperature-preview.png");
	await fail("cloud-job:vm-released");
	await page.reload();
	await setup.click();
	await preview.waitFor();
	await proof.getByText("4,200 accepted cells", { exact: true }).waitFor();
	assert.equal(await openResult.count(), 0);
	assert.equal((await calls()).filter(call => call.name === "retrieveCloudJob").length, 0);
	await setWorkflow(changed);
	await proof.getByText("This receipt belongs to an earlier setup.", { exact: true }).waitFor();
	assert.equal(await retrieve.isEnabled(), false);
	await setWorkflow(preparedView);
	await fail("");
	await retrieve.click();
	await openResult.click();
	await page.getByRole("heading", { name: "Colab fixture return", exact: true }).waitFor();
	await page.locator(".viewer canvas").first().waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "retrieveCloudJob").map(call => call.args), [[scope, "cloud-fixture-2"]]);
	assert.equal((await calls()).some(call => call.name === "prompt"), false);
	await chat.click();
	await chatReceipt.waitFor();
	assert.equal(await chatReceipt.count(), 1);
	const result = page.getByRole("article", { name: "Simulation result receipt" });
	await result.getByRole("button", { name: "Export simulation report", exact: true }).click();
	await page.waitForFunction(() => window.__thermalQA.calls().then(rows => rows.some(row =>
		row.name === "prompt" && row.args[0] === "/reportsim colab-fixture@1774497600000")));
	record("the temperature preview reopens offline, full results require manual retrieval and verification, and reporting uses the same returned run");

	await createTaskFromMenu(page);
	await page.waitForFunction(() => document.querySelector(".current-task")?.textContent.includes("New task"));
	const nextScope = { project: "default", taskId: "fixture-1" };
	await setWorkflow({ ...view, draft: { ...view.draft, taskId: nextScope.taskId } });
	await setup.click();
	await panel.getByLabel("Cloud mesh resolution").selectOption("rectilinear-medium");
	await prepareMesh.click();
	await approveMesh.click();
	await status("Queued").waitFor();
	await fail("cloud-job:completed");
	await refresh.click();
	await status("Cloud mesh accepted on runtime").waitFor();
	await prepareSolve.click();
	await fail("");
	await approveSolve.click();
	await status("Queued").waitFor();
	await fail("cloud-job:retained-mesh-changed");
	await refresh.click();
	await status("Remote job failed").waitFor();
	assert.match(await stages.locator('[aria-current="step"]').textContent(), /Solve.*blocked/);
	const beforeReplacement = (await calls()).length;
	await btn("Choose a new cloud mesh").click();
	await prepareMesh.click();
	await approveMesh.waitFor();
	const replacementCalls = (await calls()).slice(beforeReplacement);
	assert.equal(replacementCalls.filter(call => call.name === "approveCloudJob").length, 0);
	const replacement = replacementCalls.find(call => call.name === "prepareCloudJob");
	assert.deepEqual(replacement.args[0], nextScope);
	assert.equal(replacement.args[1].kind, "mesh");
	assert.equal(replacement.args[1].retainOnTarget, true);
	await panel.getByText("cloud-fixture-5", { exact: true }).waitFor();
	await chat.click();
	await chatReceipt.waitFor();
	assert.equal(await chatReceipt.count(), 1);
	assert.match(await chatReceipt.textContent(), /cloud-fixture-3/);
	record("a failed retained-mesh solve can prepare a new cloud mesh with a fresh approval and keeps the previous mesh notice");
}
