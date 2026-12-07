import assert from "node:assert/strict";

export async function checkSolverResults(page, capture, record) {
	const scope = await page.evaluate(async () => { const s = await window.thermal.status(); return { project: s.project, taskId: s.taskId }; });
	const runs = await page.evaluate(async () => (await window.thermal.projectContents()).runs);
	const runId = runs[0].runId;
	const result = { kind: "solverResult", outcome: "completed", text: "Saved result", entryId: "solver-complete", evidence: {
		version: 1, scope, attemptId: "attempt-a", runId, reportEligible: true,
		hottest: { metric: "maxTemperature", value: 65.2, unit: "°C", where: "part1 at (0.25, 0.25, 0) mm" },
		hottestComponent: { region: "part1", cadName: "COPPER_PLATE" },
		checks: [{ status: "warning", name: "Energy balance", detail: "Heat imbalance 1.2%; inspect outlet heat flux." },
			{ status: "pass", name: "Passing check is not a warning", detail: "Pass marker" }, { status: "notApplicable", name: "Inapplicable check is not a warning", detail: "N/A marker" }],
		guidance: "请核对最高温位置与验证警告。需要时可手动导出本次运行的仿真报告。",
	} };
	await page.evaluate(item => window.__thermalQA.trigger("set-solver-results", [item]), result);
	await page.reload();
	await page.getByRole("button", { name: "Chat", exact: true }).click();
	const card = page.getByRole("article", { name: "Simulation result receipt" });
	await card.getByText("65.2 °C", { exact: true }).waitFor();
	assert.ok((await card.textContent()).includes("part1 at (0.25, 0.25, 0) mm"));
	assert.ok((await card.textContent()).includes("COPPER_PLATE"));
	assert.ok(!(await card.textContent()).includes("Passing check is not a warning"));
	assert.ok(!(await card.textContent()).includes("Inapplicable check is not a warning"));
	assert.ok((await card.textContent()).includes("Energy balance"));
	assert.ok((await card.textContent()).includes("Heat imbalance 1.2%"));
	assert.equal((await page.evaluate(() => window.__thermalQA.calls())).filter(c => c.name === "prompt").length, 0);
	await card.getByRole("button", { name: "View results for this run", exact: true }).click();
	await page.waitForFunction(id => window.__thermalQA.calls().then(calls => calls.some(call => call.name === "openRun" && call.args[0] === id)), runId);
	// A numeric native ID is required by the real command parser. The harness's saved-view ID is synthetic.
	const numeric = { ...result, evidence: { ...result.evidence, runId: "verified-copper@1234" } };
	await page.evaluate(item => window.__thermalQA.trigger("set-solver-results", [item]), numeric);
	await page.reload();
	await card.getByRole("button", { name: "Export simulation report", exact: true }).waitFor();
	await capture("solver-result-verified.png");
	await card.getByRole("button", { name: "Export simulation report", exact: true }).click();
	await page.waitForFunction(() => window.__thermalQA.calls().then(calls => calls.some(call => call.name === "prompt" && call.args[0] === "/reportsim verified-copper@1234")));
	record("saved verified result renders temperature, part/location and warning details; result opening and manual report use the receipt's exact run");

	const failed = { ...numeric, entryId: "solver-failed", outcome: "failed", evidence: { ...numeric.evidence, reportEligible: false,
		checks: [{ status: "fail", name: "Energy balance", detail: "20% imbalance" }], diagnostic: "Saved output failed validation.", guidance: "检查工况与求解日志；重新求解需单独批准。" } };
	await page.evaluate(item => window.__thermalQA.trigger("set-solver-results", [item]), failed);
	await page.evaluate(payload => window.__thermalQA.trigger("set-workflow", payload), { draft: { version: 1, title: "Result setup", taskId: scope.taskId, revision: 1, fields: [] }, models: [], setupProblems: [],
		execution: { attemptId: "attempt-a", stage: "failed", message: "Failed check", run: { runId: failed.evidence.runId, state: "converged", iteration: 30, residuals: {}, logTail: [] } } });
	await page.reload();
	await card.getByRole("button", { name: "Reverify this run", exact: true }).click();
	await page.waitForFunction(() => window.__thermalQA.calls().then(calls => calls.some(call => call.name === "simulationWorkflowAction" && call.args[1]?.kind === "reverify-result")));
	assert.equal(await card.getByRole("button", { name: "Export simulation report" }).count(), 0);
	await capture("solver-result-failed.png");
	await card.getByRole("button", { name: "Return to setup and diagnostics", exact: true }).click();
	await page.locator("#assistant-setup").waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Chat", exact: true }).click();
	await page.evaluate(payload => window.__thermalQA.trigger("set-workflow", payload), { draft: { version: 1, title: "Result setup", taskId: scope.taskId, revision: 1, fields: [] }, models: [], setupProblems: [],
		execution: { attemptId: "attempt-newer", stage: "failed", message: "New attempt", run: { runId: "newer@9876", state: "failed", iteration: 0, residuals: {}, logTail: [] } } });
	await card.getByRole("button", { name: "Return to setup and diagnostics", exact: true }).click();
	await card.getByRole("alert").filter({ hasText: "newer attempt" }).waitFor();
	await page.evaluate(item => window.__thermalQA.trigger("agent", { kind: "solverResult", ...item.evidence.scope, item: { ...item, entryId: "updated-result", outcome: "completed", evidence: { ...item.evidence, reportEligible: true } } }), failed);
	await card.getByRole("button", { name: "Export simulation report", exact: true }).waitFor();
	assert.equal(await card.count(), 1);
	const calls = await page.evaluate(() => window.__thermalQA.calls());
	assert.equal(calls.filter(call => call.name === "simulationWorkflowAction" && call.args[1]?.kind === "start").length, 0);
	record("failed receipt blocks export, rechecks without a solver start, opens matching setup, rejects stale attempt and replaces a newer verification summary without duplication");
}
