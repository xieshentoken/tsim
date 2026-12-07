import { createTaskFromMenu } from "./project-task-menu.mjs";
import assert from "node:assert/strict";

export async function checkCloudJobs(page, capture, record) {
	const scope = { project: "default", taskId: "fixture-a" };
	const hash = "c".repeat(64);
	const spec = { geometry: { kind: "cad", file: "cad/source.step", bodies: [] }, heatSources: [], boundaries: [], materials: {}, assumptions: [], mesh: { mesher: "gmsh", resolution: "medium", maxCells: 10000 } };
	const ready = { draft: { taskId: scope.taskId, revision: 2, title: "Colab workflow fixture", fields: [] },
		models: [], setupProblems: [], setup: { hash, spec }, execution: { stage: "mesh_ready", attemptId: "accepted-attempt",
			fingerprint: hash, message: "Mesh quality and resource checks passed. Review the mesh and select Start Solver.",
			mesh: { cells: 4200, regions: [], checkMeshPassed: true } },
		analysis: { id: "fixture-analysis", stage: "awaiting_solver", message: "Approve the local solver.", findings: [] },
		stages: { current: "solve", stages: [
			{ id: "solve", label: "Solve", status: "open", detail: "No run yet.", evidence: [] },
			{ id: "verify", label: "Verify", status: "open", detail: "Checks follow a finished run.", evidence: [] },
		] },
	};
	const setWorkflow = view => page.evaluate(payload => window.__thermalQA.trigger("set-workflow", payload), view);
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	const fail = mode => page.evaluate(value => window.__thermalQA.setFailure(value), mode);
	const setup = page.getByRole("button", { name: "Simulation Setup", exact: true });
	const panel = page.getByRole("region", { name: "Cloud computation (Colab CLI)", exact: true });
	const localStart = page.getByRole("button", { name: "Start solver", exact: true });
	const analysis = page.getByRole("region", { name: "Full analysis", exact: true });
	const stages = page.getByRole("list", { name: "Analysis stages", exact: true });
	const btn = name => panel.getByRole("button", { name, exact: true });
	const readStatus = text => panel.getByRole("status").filter({ hasText: text });
	const approve = btn("Approve and submit cloud solve");
	const prepare = btn("Prepare cloud solve");
	const refresh = btn("Refresh cloud job status");
	const retrieve = btn("Download and verify full results");

	await setWorkflow(ready);
	await setup.click();
	await panel.getByLabel("Colab session name", { exact: true }).fill("desktop-fixture");
	await btn("Save OpenFOAM v2512 setup script").click();
	await panel.getByText("colab exec -s 'desktop-fixture' --timeout 900 -f '/fixture/My Files/thermal-colab-setup.py'", { exact: true }).waitFor();
	await fail("cloud-job:picker-cancel");
	await btn("Choose CLI and connect").click();
	await btn("Choose CLI and connect").waitFor();
	assert.equal(await prepare.count(), 0);
	await fail("");
	await btn("Choose CLI and connect").click();
	await prepare.waitFor();
	await panel.getByText(/Selected target Google Colab standard CPU/).waitFor();
	await prepare.click();
	await readStatus("Awaiting submission approval").waitFor();
	await panel.getByText(/Cost and Colab quota usage are unknown/).waitFor();
	assert.equal(await localStart.isEnabled(), true);
	assert.equal((await calls()).filter(call => call.name === "approveCloudJob").length, 0);
	assert.deepEqual((await calls()).filter(call => call.name === "prepareCloudJob").map(call => call.args), [[scope, {
		attemptId: "accepted-attempt", targetId: "colab-fixture", cores: 1, memoryGiB: 1, wallMinutes: 30,
	}]]);
	await setWorkflow({ ...ready, setup: { hash: "d".repeat(64), spec } });
	await page.waitForFunction(() => document.querySelector(".cloud-job-panel button.primary")?.disabled === true);
	await setWorkflow(ready);
	await page.waitForFunction(() => document.querySelector(".cloud-job-panel button.primary")?.disabled === false);
	await capture("colab-job-review.png");
	record("native-target UI and resource review require a separate digest-bound submission approval for the exact checked mesh");

	await approve.evaluate(button => { button.click(); button.click(); });
	await readStatus("Queued").waitFor();
	assert.equal(await localStart.isDisabled(), true);
	assert.deepEqual((await calls()).filter(call => call.name === "approveCloudJob").map(call => call.args), [[scope, {
		jobId: "cloud-fixture-1", approvalDigest: "f".repeat(64),
	}]]);
	await fail("cloud-job:disconnect");
	await readStatus("Connection interrupted").waitFor();
	await analysis.getByText("Full analysis · Cloud job connection interrupted", { exact: true }).waitFor();
	assert.match(await stages.locator('[aria-current="step"]').textContent(), /Solve/);
	assert.equal(await page.getByText(/Review the mesh and select Start Solver/).count(), 0);
	assert.ok((await calls()).some(call => call.name === "reconnectCloudJob" && call.args[1] === "cloud-fixture-1"));
	await page.reload();
	await setup.click();
	await readStatus("Connection interrupted").waitFor();
	await panel.getByText("remote-cloud-fixture-1", { exact: true }).waitFor();
	await fail("");
	await refresh.click();
	await readStatus("Running").waitFor();
	await panel.getByText(/Elapsed time · 42 s/).waitFor();
	await page.getByRole("button", { name: "Chat", exact: true }).click();
	await createTaskFromMenu(page);
	await page.waitForFunction(() => document.querySelector(".current-task")?.textContent.includes("New task"));
	await setWorkflow({ ...ready, draft: { ...ready.draft, taskId: "fixture-1" } });
	await setup.click();
	await prepare.waitFor();
	assert.equal(await panel.getByText("cloud-fixture-1", { exact: true }).count(), 0);
	await page.getByRole("button", { name: "Chat", exact: true }).click();
	await page.getByRole("button", { name: "Choose project or conversation", exact: true }).click();
	await page.getByRole("dialog", { name: "Projects and conversations", exact: true }).getByRole("button", { name: /Earlier conversation/ }).click();
	await setup.click();
	await panel.getByText("cloud-fixture-1", { exact: true }).waitFor();
	record("duplicate approval is suppressed; polling detects a disconnect and the same job restores after reload and task switching");

	await btn("Cancel cloud job").click();
	await readStatus("Cancelled").waitFor();
	assert.equal(await localStart.isEnabled(), true);
	assert.deepEqual((await calls()).filter(call => call.name === "cancelCloudJob").map(call => call.args), [[scope, "cloud-fixture-1"]]);
	await fail("cloud-job:one-assignment");
	await prepare.click();
	await panel.getByText(/1[.,]5 CU\/hour across 1 active instance/).waitFor();
	await panel.locator('time[datetime="2026-11-26T08:00:00.000Z"]').waitFor();
	await panel.getByText(/^If the sampled rate holds for 30 minutes, the account would use about 0[.,]75 CU\.$/).waitFor();
	await panel.getByText("Job price is unknown.", { exact: true }).waitFor();
	await fail("cloud-job:submission-unknown");
	await approve.click();
	await readStatus("Submission status unknown").waitFor();
	await refresh.click();
	assert.equal((await calls()).filter(call => call.name === "resumeCloudJob").length, 0);
	await btn("Resume same job").click();
	await readStatus("Queued").waitFor();
	assert.deepEqual((await calls()).filter(call => call.name === "resumeCloudJob").map(call => call.args), [[scope, "cloud-fixture-2"]]);
	await fail("cloud-job:timed-out");
	await refresh.click();
	await readStatus("Job timed out").waitFor();
	assert.equal(await retrieve.count(), 0);
	await fail("cloud-job:multiple-assignments");
	await prepare.click();
	await panel.getByText(/2[.,]5 CU\/hour across 3 active instances/).waitFor();
	assert.equal(await panel.getByText(/If the sampled rate holds/).count(), 0);
	assert.equal(await panel.getByText(/Current balance/).count(), 0);
	record("approval shows sampled account CU rate and active instances, only estimates conditional usage for one instance, and keeps job price unknown");
	await approve.click();
	await readStatus("Queued").waitFor();
	await fail("cloud-job:preview-waits");
	await refresh.click();
	await readStatus("Remote solve completed").waitFor();
	await readStatus("Downloading lightweight temperature preview").waitFor();
	assert.equal(await retrieve.isDisabled(), true);
	const preview = panel.getByRole("region", { name: "Cloud temperature preview", exact: true });
	await preview.getByText("35.96 °C", { exact: true }).first().waitFor();
	const projection = preview.getByLabel("Projection", { exact: true });
	assert.equal(await projection.inputValue(), "XZ");
	await projection.selectOption("YZ");
	const plot = preview.getByRole("img", { name: "YZ projection of the sampled cell temperatures", exact: true });
	await plot.waitFor();
	assert.equal(await plot.evaluate(canvas => canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some(value => value !== 0)), true);
	assert.equal((await calls()).filter(call => call.name === "retrieveCloudJob").length, 0);
	assert.equal(await panel.getByText(/\/reportsim/).count(), 0);
	assert.equal(await page.getByRole("button", { name: "Open result", exact: true }).count(), 0);
	await capture("colab-job-lightweight-preview.png");
	const reconnectCalls = (await calls()).filter(call => call.name === "reconnectCloudJob").length;
	await fail("cloud-job:vm-released");
	await page.reload();
	await setup.click();
	await preview.getByText(/3 sampled cell centres/).waitFor();
	assert.equal((await calls()).filter(call => call.name === "reconnectCloudJob").length, reconnectCalls);
	record("bounded temperature metrics and projection arrive before full fields, then reopen from the local receipt with the fixture VM unavailable");
	await analysis.getByText("Full analysis · Cloud results awaiting retrieval", { exact: true }).waitFor();
	assert.match(await stages.locator('[aria-current="step"]').textContent(), /Verify.*open/);
	assert.equal(await page.getByText(/Review the mesh and select Start Solver/).count(), 0);
	assert.equal(await localStart.isDisabled(), true);
	record("cancellation targets one job, lost acknowledgement resumes under the original approval, and timeout prevents retrieval");
	await fail("cloud-job:interrupt-download");
	await retrieve.click();
	await readStatus("Retrieving and checking results").waitFor();
	await panel.getByRole("progressbar").waitFor();
	await fail("");
	await retrieve.click();
	await readStatus("Results returned").waitFor();
	await page.locator('.viewer[data-view-source="step"] canvas').first().waitFor();
	assert.equal((await calls()).some(call => call.name === "workflowViewport" && call.args[1]?.kind === "result"), true,
		"A retrieved verified cloud result must automatically load its temperature viewport.");
	assert.deepEqual((await calls()).filter(call => call.name === "retrieveCloudJob").map(call => call.args),
		[[scope, "cloud-fixture-3"], [scope, "cloud-fixture-3"]]);
	assert.equal((await calls()).some(call => call.name === "prompt" || call.name === "simulationWorkflowAction"), false);
	await panel.getByText("/reportsim colab-fixture@1774497600000", { exact: true }).waitFor();
	await capture("colab-job-verified.png");
	await page.reload();
	await page.getByRole("button", { name: "Chat", exact: true }).click();
	const result = page.getByRole("article", { name: "Simulation result receipt" });
	await result.getByText("35.96 °C", { exact: true }).waitFor();
	await result.getByRole("button", { name: "View results for this run", exact: true }).click();
	await page.locator(".viewer canvas").first().waitFor();
	await result.getByRole("button", { name: "Export simulation report", exact: true }).click();
	await page.waitForFunction(() => window.__thermalQA.calls().then(rows => rows.some(row =>
		row.name === "prompt" && row.args[0] === "/reportsim colab-fixture@1774497600000")));
	record("resumed download uses the same verified job, shows the temperature in the original chat, and binds the manual report to the returned run");
	const beforeMesh = (await calls()).length;
	const largeHash = "b".repeat(64);
	const guidedMesh = { identity: "large-mesh-options", specHash: largeHash, report: { options: [
		{ id: "rectilinear-fine", scheme: "rectilinear", level: "fine", label: "Fine rectilinear", cells: 12_000_000,
			memoryGB: 10, detail: "Rectilinear thermal fixture", available: true, fits: false },
	], notes: [] } };
	const largeSpec = { ...spec, mesh: { ...spec.mesh, maxCells: 15_000_000 } };
	const unmeshed = { ...ready, draft: { ...ready.draft, revision: 3 }, setup: { hash: largeHash, spec: largeSpec }, execution: undefined, guidedMesh,
		analysis: { ...ready.analysis, stage: "awaiting_setup" },
		stages: { current: "mesh", stages: [{ id: "mesh", label: "Mesh", status: "open", detail: "No mesh yet.", evidence: [] }, ...ready.stages.stages] } };
	await setWorkflow(unmeshed);
	await setup.click();
	const capacity = panel.getByRole("region", { name: "Compute and viewing capacity", exact: true });
	await capacity.getByText("Local meshing", { exact: true }).waitFor();
	await capacity.getByText("Remote solver", { exact: true }).waitFor();
	await capacity.getByText("Local result viewing", { exact: true }).waitFor();
	await panel.getByLabel("Cloud mesh resolution", { exact: true }).selectOption("rectilinear-fine");
	await panel.getByLabel("Cloud mesh destination", { exact: true }).selectOption("local");
	await capacity.getByText(/Box grid estimate for 12,000,000 cells/).waitFor();
	await capacity.locator("[data-verdict='exceeds']").filter({ hasText: "Local meshing" }).waitFor();
	assert.equal(await localStart.count(), 0);
	assert.equal(await prepare.count(), 0);
	await capture("colab-cloud-mesh-resources.png");
	await setWorkflow({ ...unmeshed, execution: { fingerprint: largeHash, attemptId: "unaccepted-local-mesh",
		stage: "failed", message: "The checked local mesh exceeds the local solver budget.",
		mesh: { cells: 12_000_000, regions: [], checkMeshPassed: true } } });
	await page.getByText("The checked local mesh exceeds the local solver budget.", { exact: false }).waitFor();
	assert.equal(await panel.getByLabel("Required RAM (GiB)", { exact: true }).inputValue(), "23");
	await btn("Prepare cloud mesh").click();
	const approveMesh = btn("Approve and submit cloud mesh");
	await approveMesh.waitFor();
	assert.deepEqual((await calls()).slice(beforeMesh).filter(call => call.name === "prepareCloudJob").map(call => call.args), [[scope, {
		kind: "mesh", revision: 3, specHash: largeHash, meshOption: { identity: "large-mesh-options", optionId: "rectilinear-fine" },
		targetId: "colab-fixture", cores: 1, memoryGiB: 23, wallMinutes: 30,
	}]]);
	assert.equal((await calls()).slice(beforeMesh).filter(call => call.name === "approveCloudJob").length, 0);
	const preparedView = await page.evaluate(scope => window.thermal.simulationWorkflow(scope), scope);
	assert.equal(preparedView.setup.hash, "e".repeat(64));
	await setWorkflow({ ...preparedView, setup: { hash: "a".repeat(64), spec: largeSpec } });
	await page.waitForFunction(() => document.querySelector(".cloud-job-panel button.primary")?.disabled === true);
	await setWorkflow(preparedView);
	await approveMesh.click();
	await readStatus("Queued").waitFor();
	await stages.locator('[aria-current="step"]').filter({ hasText: /Mesh.*in progress/ }).waitFor();
	await fail("cloud-job:completed");
	await refresh.click();
	await readStatus("Remote mesh completed").waitFor();
	await stages.locator('[aria-current="step"]').filter({ hasText: /Mesh.*in progress/ }).waitFor();
	assert.equal(await localStart.count(), 0);
	await btn("Discard mesh return").waitFor();
	await btn("Download and check cloud mesh").click();
	await readStatus("Cloud mesh accepted in this task").waitFor();
	await localStart.waitFor();
	assert.equal(await localStart.isEnabled(), true);
	assert.match(await stages.locator('[aria-current="step"]').textContent(), /Solve.*open/);
	await prepare.waitFor();
	await capacity.getByText(/Reuse the accepted 12,000,000 cells/).waitFor();
	assert.equal(await capacity.getByText(/Frozen input for upload/).count(), 0);
	await panel.getByLabel("Required RAM (GiB)", { exact: true }).fill("20");
	await capacity.locator("[data-verdict='exceeds']").filter({ hasText: "Remote solver" }).waitFor();
	assert.equal(await panel.getByText(/\/reportsim/).count(), 0);
	assert.equal((await calls()).slice(beforeMesh).some(call => call.name === "prompt" || call.name === "simulationWorkflowAction"), false);
	await capture("colab-cloud-mesh-accepted.png");
	record("an over-budget local mesh option can run remotely before local mesh acceptance, with a separate approval and a new checked mesh before any solver starts");
}
