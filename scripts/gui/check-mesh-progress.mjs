import assert from "node:assert/strict";

export async function checkMeshProgress(page, capture, record) {
	const emit = event => page.evaluate(payload => window.__thermalQA.trigger("agent", payload), event);
	await emit({ kind: "user", text: "Prepare a conformal mesh" });
	await emit({ kind: "toolStart", id: "mesh-progress", name: "prepare_conformal_mesh", args: {} });
	const card = page.locator(".tool").filter({ hasText: "Preparing a conformal mesh" }).first();
	const state = card.locator(".tool-state");
	await emit({ kind: "meshProgress", id: "mesh-progress", progress: { phase: "mesh-partition", elapsedMs: 125000 } });
	await card.getByRole("status").filter({ hasText: "Partitioning the geometry" }).waitFor();
	assert.match(await state.textContent(), /2m 5s/);
	await state.locator("[aria-hidden=true]").filter({ hasText: "2m 6s" }).waitFor();
	await emit({ kind: "meshProgress", id: "mesh-progress", progress: { phase: "mesh-generate", elapsedMs: 126000, attempt: 2, attempts: 4, note: "Previous attempt found overlapping facets" } });
	await card.getByRole("status").filter({ hasText: /Generating the volume mesh · attempt 2\/4/ }).waitFor();
	await card.locator("summary").click();
	await card.getByText(/Previous attempt found overlapping facets/).waitFor();
	await capture("mesh-progress-retry.png");
	await page.getByRole("button", { name: "Stop", exact: true }).click();
	assert.equal((await page.evaluate(() => window.__thermalQA.calls())).filter(call => call.name === "abort").length, 1);
	await emit({ kind: "meshProgress", id: "mesh-progress", progress: { phase: "mesh-cancelled", elapsedMs: 127000 } });
	await emit({ kind: "toolEnd", id: "mesh-progress", name: "prepare_conformal_mesh", isError: true, summary: "The user stopped mesh preparation." });
	await emit({ kind: "settled", aborted: true });
	await state.filter({ hasText: "Cancelled" }).waitFor();
	await emit({ kind: "meshProgress", id: "mesh-progress", progress: { phase: "mesh-check", elapsedMs: 128000 } });
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
	assert.equal(await state.textContent(), "Cancelled");
	record("mesh phase, elapsed time and retry evidence update one card; Stop ignores late progress");

	await emit({ kind: "toolStart", id: "mesh-quality", name: "mesh_case", args: {} });
	await emit({ kind: "toolEnd", id: "mesh-quality", name: "mesh_case", isError: false, meshOutcome: "quality-failed", summary: "A region failed mesh validation." });
	await page.locator(".tool-failed summary").getByText("Quality checks failed", { exact: true }).waitFor();
	await emit({ kind: "toolStart", id: "mesh-candidate", name: "prepare_conformal_mesh", args: {} });
	await emit({ kind: "toolEnd", id: "mesh-candidate", name: "prepare_conformal_mesh", isError: false, meshOutcome: "candidate", summary: "A STEP candidate was created." });
	await page.locator(".tool-done summary").getByText("Candidate ready", { exact: true }).waitFor();
	record("completed tools distinguish geometry candidates from failed mesh quality");
}
