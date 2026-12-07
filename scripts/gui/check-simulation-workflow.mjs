import { createTaskFromMenu } from "./project-task-menu.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chooseOption } from "./select.mjs";

export async function checkSimulationWorkflow(page, capture, record) {
	const card = page.locator("#assistant-setup .simulation-workflow");
	const panelButton = name => page.getByRole("button", { name, exact: true });
	const layout = panelButton("Three-column layout");
	const expectLayout = async three => {
		assert.equal(await layout.getAttribute("aria-pressed"), String(three));
		assert.match(await layout.getAttribute("title"), three ? /^Three Columns/ : /^Single Column/);
		assert.equal(await page.getByRole("listbox").count(), 0);
	};
	const chat = page.locator("#assistant-chat");
	const repair = page.locator("#assistant-cad");
	const setup = page.locator("#assistant-setup");
	const attach = {
		attachmentId: "step-a", name: "assembly.step", bytes: 233412608,
		projectFile: ".thermal/attachments/fixture-a/step-a.source.step", sha256: "a".repeat(64),
	};
	const ambient = { key: "ambient", label: "Chamber temperature", status: "draft", candidates: [{
		value: 40, unit: "°C", kind: "measured", source: {
			attachmentId: "report-a", fileName: "test-report.pdf", locator: "Page 2",
			sha256: "b".repeat(64), quote: "chamber temperature: 40 °C",
		},
	}] };
	const missing = { key: "losses", label: "Duty-cycle losses", status: "missing", candidates: [] };
	const set = payload => page.evaluate(value => window.__thermalQA.trigger("set-workflow", value), payload);
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	const base = { version: 1, title: "simulation draft", model: attach, taskId: "fixture-a" };
	const blocked = { draft: { ...base, revision: 1, fields: [ambient, missing] }, models: [attach], setupProblems: ["Duty-cycle losses needs an input."] };
	const source = { role: "setup", sha256: attach.sha256, id: "baseline", name: attach.name, file: attach.projectFile };
	const alternate = { role: "attachment", id: "alt", name: "alternate.step", file: "cad/alternate.step" };
	const next = { role: "candidate", id: "candidate", name: "repaired.step", file: "cad/repaired.step" };
	const candidateReview = { stage: "candidate", plan: { id: "preview-plan", strategy: "overlap-trim", sourceFile: source.file,
		sourceSha256: attach.sha256, description: "Candidate available for preview", retain: { index: 0, cadName: "plate" },
		trim: { index: 1, cadName: "cover" }, boundsMm: { min: [0, 0, 0], max: [2, 3, 4] }, settings: { boundaries: [], heatSources: [], interfaces: [] } },
		candidate: { outputFile: next.file, outputSha256: "c".repeat(64), bodyMapping: [], removedVolumeMm3: 1, residualOverlapMm3: 0, contactAreaMm2: 10 } };
	const blockedWithPreview = { ...blocked, previewModels: [source, alternate],
		reviewSpec: { geometry: { kind: "cad", file: attach.projectFile, units: "mm", unitsConfirmedByUser: false, bodies: [] },
			materials: {}, heatSources: [], boundaries: [], assumptions: [], mesh: { mesher: "gmsh", resolution: "medium", maxCells: 10000 },
			fluidDomain: { kind: "coverPlate", ports: [{ id: "in", diameterMm: 8, xMm: 20, yMm: 49 }] } } };
	const heading = name => page.getByRole("heading", { name, exact: true });
	await set(blockedWithPreview);
	await page.reload();
	await heading("assembly.step").waitFor();
	await panelButton("Review simulation setup").click();
	await card.getByText("mm · Pending user confirmation").waitFor();
	await card.getByText("Pin tips under an opening are insulated walls.", { exact: false }).waitFor();
	await card.getByText("Resolve before preparing the mesh").waitFor();
	await chooseOption(setup.getByRole("combobox", { name: "STEP preview" }), { label: "Sent STEP · alternate.step" });
	await heading("alternate.step").waitFor();
	await set({ ...blockedWithPreview, processingHistory: [
		{ id: "source", kind: "source", title: "Selected STEP", stepEffect: "source", detail: attach.name, modelFile: attach.projectFile, modelSha256: attach.sha256 },
		{ id: "probe", kind: "measurement", title: "Pin envelope measured", stepEffect: "unchanged", detail: "32 pins",
			evidence: { file: ".thermal/geometry/feature-evidence/fixture.json", facts: [{ label: "Margin", value: "2 mm" }] } },
	] });
	await panelButton("CAD Repair").click();
	const history = repair.getByRole("region", { name: "Processing history" });
	await history.getByText("Pin envelope measured").waitFor();
	await history.getByText("Evidence", { exact: true }).click();
	await history.getByText("2 mm", { exact: true }).waitFor();
	await history.getByRole("button", { name: "Show evidence file" }).click();
	await page.waitForFunction(() => window.__thermalQA.calls().then(c => c.some(row => row.name === "revealCadHistoryEvidence" && row.args[1] === "probe")));
	await history.getByRole("button", { name: "Preview STEP" }).click();
	await heading("assembly.step").waitFor();
	await chooseOption(repair.getByRole("combobox", { name: "STEP preview" }), { label: "Sent STEP · alternate.step" });
	await heading("alternate.step").waitFor();
	record("CAD Repair shows evidence-backed processing and source preview without a repair card or approval");
	await set({ ...blockedWithPreview, cad: candidateReview, previewModels: [next, source, alternate] });
	await page.locator('button[title="Review candidate"]').waitFor();
	assert.equal(await heading("alternate.step").isVisible(), true);
	await panelButton("Current step").click();
	await heading("repaired.step").waitFor();
	await panelButton("CAD Repair").click();
	await repair.getByRole("button", { name: "Preview source" }).click();
	await heading("assembly.step").waitFor();
	await repair.getByRole("button", { name: "Preview candidate" }).click();
	await heading("repaired.step").waitFor();
	await panelButton("Chat").click();
	await page.evaluate(() => window.__thermalQA.trigger("open-setup-review"));
	await card.getByText("mm · Pending user confirmation").waitFor();
	const setChatSetup = payload => page.evaluate(value => window.__thermalQA.trigger("set-chat-setup", value), payload);
	const chatSpec = { ...blockedWithPreview.reviewSpec, geometry: { ...blockedWithPreview.reviewSpec.geometry, unitsConfirmedByUser: true },
		fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 120, zMax: 300 } },
		materials: { air: { kind: "fluid", name: "Air", preset: "air" } },
		physics: { time: { kind: "steady" }, gravity: { kind: "on" }, radiation: "fvDOM", initialTemperatureC: 40 },
		boundaries: [{ id: "wallTop", condition: { kind: "fixedTemperature", temperatureC: 40 } }] };
	const chatView = { ...blockedWithPreview, setupProblems: [], reviewSpec: undefined,
		setup: { hash: "chat-spec", spec: chatSpec }, guidedMesh: { identity: "chat-selected", specHash: "chat-spec", chatSelected: true },
		chatSetupReview: { draft: chatSpec, inspected: true, components: [{ cadName: "cover", role: "solid", material: {
			kind: "solid", name: "PC-GF30", conductivity: { kind: "isotropic", wPerMK: .28 }, densityKgPerM3: 1430, specificHeatJPerKgK: 1200 } }] } };
	await setChatSetup(chatView);
	await setup.getByText("PC-GF30", { exact: true }).waitFor();
	await setup.getByText("wallTop · fixedTemperature · 40 °C").waitFor();
	await setup.getByText(/Radiation fvDOM/).waitFor();
	assert.equal(await setup.getByRole("button", { name: "Confirm materials and thermal conditions", exact: true }).count(), 0);
	assert.ok(await setup.getByRole("button", { name: "Confirm setup and prepare mesh", exact: true }).isEnabled());
	await setChatSetup({ ...chatView, setup: undefined, reviewSpec: undefined,
		chatSetupReview: { ...chatView.chatSetupReview, components: [] }, setupProblems: ["Complete the body mapping."] });
	await setup.getByText("Current parameter draft", { exact: true }).waitFor();
	assert.equal(await setup.getByRole("button", { name: "Confirm setup and prepare mesh", exact: true }).count(), 0);
	await set(blockedWithPreview);
	await card.getByText("mm · Pending user confirmation").waitFor();
	record("A scoped setup change alone refreshes the material and native operating conditions, exposes one confirmation, and shows incomplete values without approving them.");
	assert.equal((await calls()).filter(call => call.name === "simulationWorkflowAction").length, 0);
	record("a blocked setup opens from Chat or the review event and shows units and port treatment; STEP preview follows revisions or a manual selection without changing setup");
	await card.getByText("Duty-cycle losses", { exact: true }).waitFor();
	await card.getByText("40 °C · Measured", { exact: true }).click();
	await card.getByText("chamber temperature: 40 °C", { exact: true }).waitFor();
	assert.equal(await card.getByRole("button", { name: "Start solver" }).count(), 0);
	assert.equal(await card.getByRole("button", { name: "Confirm setup and prepare mesh" }).count(), 0);
	const input = page.getByRole("textbox", { name: "Message the assistant" });
	await panelButton("Chat").click();
	await input.fill("Please preserve this note.");
	await panelButton("Simulation Setup").click();
	await card.getByRole("button", { name: "Work on setup in chat" }).click();
	await input.waitFor();
	await page.waitForFunction(element => element === document.activeElement, await input.elementHandle());
	assert.equal(await input.evaluate(element => element === document.activeElement), true);
	assert.match(await input.inputValue(), /Please preserve this note\.\s+Use the sent STEP/);
	await capture("workflow-missing-evidence.png");
	await createTaskFromMenu(page);
	await card.waitFor({ state: "hidden" });
	await page.getByRole("button", { name: "Choose project or conversation", exact: true }).click();
	await page.getByRole("button", { name: "Earlier conversation", exact: true }).click();
	await panelButton("Simulation Setup").click();
	await card.getByText("Duty-cycle losses", { exact: true }).waitFor();
	record("the conversation card shows literal source and missing losses, keeps the unsent message, and stays within its task");

	const mesh = { cells: 4200, checkMeshPassed: true, problems: [],
		regions: [{ name: "al", kind: "solid", cells: 2100 }, { name: "pc", kind: "solid", cells: 2100 }],
		conformalInterfaces: [{ regions: ["al", "pc"], faces: 44 }] };
	const hash = "4".repeat(64);
	const ready = {
		draft: { ...base, title: "Two solid demonstration", revision: 2, fields: [ambient] }, models: [attach], setupProblems: [],
		setup: { hash, spec: { geometry: { kind: "cad", file: attach.projectFile, bodies: [] }, heatSources: [], boundaries: [],
			materials: {}, assumptions: [], mesh: { mesher: "gmsh", resolution: "medium", maxCells: 10000 } } },
	};
	const send = chat.getByRole("button", { name: "Send", exact: true });
	const preparingMesh = chat.getByRole("status").filter({ hasText: "Preparing mesh…" });
	const workInProgress = { stage: "preparing", attemptId: "fixture-failed", fingerprint: hash, message: "Generating 3D mesh" };
	await panelButton("Chat").click();
	const draft = "Please review the mesh when it is ready.";
	await input.fill(draft);
	await set({ ...ready, execution: workInProgress });
	await preparingMesh.waitFor();
	assert.equal(await send.isDisabled(), true);
	await set({ ...ready, execution: { ...workInProgress, stage: "failed", message: "HXT 3D mesh failed" } });
	await preparingMesh.waitFor({ state: "hidden" });
	assert.equal(await send.isEnabled(), true);
	assert.equal(await input.inputValue(), draft);

	await set(ready);
	await panelButton("Review simulation setup").click();
	await setup.getByText("Two solid demonstration", { exact: true }).waitFor();
	const approve = card.getByRole("button", { name: "Confirm setup and prepare mesh" });
	if (!await approve.isVisible()) await card.getByText("Review settings", { exact: true }).click();
	await page.evaluate(() => window.__thermalQA.setFailure("workflow:hold-prepare"));
	await approve.click();
	await panelButton("Chat").click();
	await preparingMesh.waitFor();
	assert.equal(await send.isDisabled(), true);
	assert.equal(await input.inputValue(), draft);
	await input.press("Enter");
	assert.equal(await input.inputValue(), draft);
	assert.equal((await calls()).some(call => call.name === "prompt"), false);
	await capture("workflow-chat-preparing-mesh.png");
	await page.evaluate(() => window.__thermalQA.trigger("finish-setup-preparation"));
	await preparingMesh.waitFor({ state: "hidden" });
	assert.equal(await send.isEnabled(), true);
	assert.equal(await input.inputValue(), draft);
	await page.evaluate(() => window.__thermalQA.setFailure(""));
	record("Chat blocks sending by click and Enter as soon as Confirm is pending, keeps the draft, and restores sending after success or a failed mesh receipt");

	await panelButton("Simulation Setup").click();
	await card.getByText("44 shared faces", { exact: false }).waitFor();
	const start = card.getByRole("button", { name: "Start solver" });
	await start.waitFor();
	const actionCalls = async () => (await calls()).filter(call => call.name === "simulationWorkflowAction").map(call => call.args[1]);
	assert.deepEqual(await actionCalls(), [{ kind: "prepare", revision: 2, specHash: hash }]);
	const execution = { stage: "mesh_ready", attemptId: "fixture-attempt", fingerprint: hash, message: "Checks passed", mesh };
	await set({ ...ready, setup: { ...ready.setup, hash: "5".repeat(64) }, execution });
	await card.getByText("These checks belong to an earlier setup.").waitFor();
	assert.equal(await start.count(), 0);
	await set({ ...ready, execution });
	await start.click();
	await card.getByText("heatedSurfaceTemperature", { exact: false }).waitFor();
	assert.deepEqual((await actionCalls())[1], { kind: "start", revision: 2, specHash: hash, attemptId: "fixture-attempt" });
	await page.reload();
	await card.getByText("heatedSurfaceTemperature", { exact: false }).waitFor();
	assert.equal((await actionCalls()).length, 2);
	await card.getByRole("button", { name: "Open result" }).click();
	await page.getByRole("heading", { name: "Synthetic pin-fin cold plate", exact: true }).waitFor();
	await capture("workflow-verified-result.png");
	record("separate versioned setup and solver buttons, stale mesh refusal, persisted receipt, and Open result work in Electron");
	const preparation = { id: "case-fixture", stage: "mesh_repair_review", setupFingerprint: hash,
		sourceFile: attach.projectFile, sourceSha256: attach.sha256, message: "Review one tetrahedral Gmsh retry.",
		meshRepair: { id: "retry-fixture", targets: [], change: { path: "/mesh/mesher", from: "rectilinear", to: "gmsh" } },
		meshFailure: { phase: "mesh-resource-check", message: "The box grid cannot represent this curved region." } };
	await set({ ...ready, preparation });
	const retry = card.getByRole("button", { name: "Approve adjustment and remesh once" });
	await retry.waitFor();
	assert.equal(await card.getByRole("button", { name: "Confirm setup and prepare mesh" }).count(), 0);
	await retry.click();
	assert.deepEqual((await actionCalls()).at(-1), { kind: "case-preparation-approve-mesh", id: "retry-fixture", revision: 2, specHash: hash });
	await set({ ...ready, execution, preparation: { ...preparation, stage: "mesh_ready", message: "The OpenFOAM Case passed mesh and input verification.",
		case: { directory: "cases/verified-fixture", attemptId: execution.attemptId, inputsSha256: "6".repeat(64) } } });
	await card.getByRole("button", { name: "Open Case folder" }).click();
	assert.deepEqual((await actionCalls()).at(-1), { kind: "case-preparation-open", id: "case-fixture" });
	record("mesh retry uses its separate native approval and a checked task exposes its Case folder action");

	const face = { tag: 41, centroidMm: [23.775, 47.679, 4], nodeCount: 2, elementCount: 0, projectedPort: "inlet" };
	const nativeFailure = { phase: "mesh-generate", message: "HXT 3D mesh failed", gmsh: {
		surfaces: [face], log: { file: ".thermal/geometry/extrude-test/extrude.out.gmsh.log" },
	} };
	await set({ ...ready, preparation: { ...preparation, meshFailure: nativeFailure, meshRepair: {
		id: "local-retry", localRefinement: { sourceSha256: attach.sha256, surfaces: [face] },
	} } });
	await card.getByText("Mesh failure evidence", { exact: true }).click();
	await card.getByText(/Gmsh face 41 · XYZ \[23.775, 47.679, 4\] mm/).waitFor();
	await card.getByText(".thermal/geometry/extrude-test/extrude.out.gmsh.log", { exact: true }).waitFor();
	await card.getByRole("button", { name: "Approve adjustment and remesh once", exact: true }).waitFor();
	await panelButton("Chat").click();
	const event = value => page.evaluate(payload => window.__thermalQA.trigger("agent", payload), value);
	await event({ kind: "meshConfirmation", text: "Mesh preparation failed. The native evidence is in Simulation Setup.", reporting: true });
	await chat.getByRole("button", { name: "Stop", exact: true }).waitFor();
	assert.equal(await input.inputValue(), draft);
	await event({ kind: "text", delta: "Face 41 needs an interior node on each arc." });
	await event({ kind: "settled", aborted: false });
	await chat.getByText("Face 41 needs an interior node on each arc.").waitFor();
	await send.waitFor();
	assert.equal(await send.isEnabled(), true);
	assert.equal((await calls()).some(call => call.name === "prompt"), false);
	record("native log and face coordinates are visible in Setup; automatic Pi feedback appears in Chat without a Send");

	const verifiedNotice = { kind: "solverResult", entryId: "run-verified", outcome: "completed", text: "Simulation completed. Results passed verification." };
	const failedNotice = { kind: "solverResult", entryId: "run-failed", outcome: "failed", text: "Simulation failed. The solver diverged." };
	const notify = item => event({ kind: "solverResult", project: "default", taskId: "fixture-a", item });
	await notify(verifiedNotice);
	await notify(verifiedNotice);
	const completed = chat.getByRole("status").filter({ hasText: verifiedNotice.text });
	await completed.waitFor();
	assert.equal(await completed.count(), 1);
	await notify(failedNotice);
	await chat.getByRole("alert").filter({ hasText: failedNotice.text }).waitFor();
	await event({ kind: "solverResult", project: "default", taskId: "other-task",
		item: { ...failedNotice, entryId: "foreign-result", text: "Another task's solver failed." } });
	assert.equal(await chat.getByText("Another task's solver failed.", { exact: true }).count(), 0);
	assert.equal(await input.inputValue(), draft);
	assert.equal((await calls()).some(call => call.name === "prompt"), false);
	record("Chat shows independent completed and failed solver notices without duplicate, cross-task message or user Send");

	await set({ ...ready, execution: { ...execution, stage: "failed" }, meshReturn: {
		attemptId: "fixture-attempt", candidateIds: ["checked-project-mesh"] } });
	await panelButton("Simulation Setup").click();
	await card.getByText("Receive a checked project mesh", { exact: true }).click();
	assert.equal(await start.count(), 0);
	await chooseOption(card.getByRole("combobox", { name: "Project Case", exact: true }), { label: "checked-project-mesh" });
	const beforeReturn = (await actionCalls()).length;
	await card.getByRole("button", { name: "Verify and use this mesh" }).click();
	await card.getByText("cases/returned-fixture", { exact: true }).waitFor();
	await card.getByText("Port opening areas", { exact: true }).click();
	await card.getByText(/CAD net\s+30\.200 mm².*Mesh 30\.540 mm²/).waitFor();
	assert.deepEqual((await actionCalls()).slice(beforeReturn), [{ kind: "case-mesh-return", revision: 2, specHash: hash,
		attemptId: "fixture-attempt", caseId: "checked-project-mesh" }]);
	await start.waitFor();
	await panelButton("Chat").click();
	await event({ kind: "meshConfirmation", text: "Mesh checks passed for returned-fixture. Waiting for solver approval.", reporting: false });
	await chat.getByText("Waiting for solver approval.", { exact: false }).waitFor();
	assert.equal((await actionCalls()).length, beforeReturn + 1);
	record("the returned project mesh shows a new Case and a chat receipt while solver start remains a separate action");

	// A long blocked repair and setup can share the workspace with the conversation.
	const cad = {
		stage: "blocked",
		plan: {
			id: "long-cad-review", strategy: "overlap-trim", description: "Source geometry needs review. ".repeat(130),
			retain: { index: 0, cadName: "Al housing" }, trim: { index: 1, cadName: "PC cover" },
			boundsMm: { min: [0, 0, 0], max: [2, 3, 4] }, settings: { boundaries: [], heatSources: [], interfaces: [] },
		},
	};
	const fields = Array.from({ length: 24 }, (_, index) => ({ ...missing, key: `input-${index}`, label: `Required simulation input ${index + 1}` }));
	const title = "独立共形网格验收｜原生精确诊断要求几何重建";
	const pcurveTrial = {
		guard: { bodyIndex: 76, edgeIndex: 31, faceIndices: [9, 10], sourceSha256: attach.sha256 },
		authorization: { userQuote: "同意做上述调整" },
		request: { boundaryEvidenceId: "fixture-boundary" },
		historicalProtections: [{ planId: "fixture-historical-protection" }],
		trial: { phase: "fit", fitStarted: true, problem: "Neither side reached the native fit target.", sides: [9, 10].map(faceIndex => ({
			faceIndex, fit: "failed", beforeMm: .003798, toleranceMm: .0004421437, fitTargetMm: 3.125e-9,
		})) },
	};
	const pcurveFit = {
		receiptSha256: "a".repeat(64),
		receipt: {
			request: { sourceSha256: attach.sha256 }, query: { target: { mode: "auto" } },
			report: {
				bodyIndex: 76, edgeIndex: 31, sourceStepEdgeEntity: 1095431, confusionMm: 1e-7, defaultDivisor: 32,
				native: { standard: true, exact: false, failedFaceIndices: [5] },
				readback: { standard: true, exact: false, transportPassed: false, failedFaceIndices: [5],
					transportIssues: [], outsideTrimDriftCount: 0 },
				sides: [9, 10].map(faceIndex => ({ faceIndex, fit: "fitted", toleranceMm: .00044, targetMm: .00014,
					best: { maxDeviationMm: .00013, parameter: .43, pointMm: [-2.17, 46.55, 113.18] },
					readback: { residualMm: .00013, passed: true },
				})),
			},
		},
	};
	await set({ ...blocked, draft: { ...blocked.draft, title, fields }, cad, pcurveTrial, pcurveFit });
	const viewers = page.locator('[data-split="viewer-results"]');
	const model = viewers.locator(":scope > .split-first");
	const results = viewers.locator(":scope > .split-second");
	await panelButton("Chat").click();
	await input.fill("This draft must survive layout changes.");
	const composer = await input.elementHandle();
	await panelButton("CAD Repair").click();
	await repair.getByText("Blocked", { exact: true }).waitFor();
	await repair.getByText("Parameter-curve exception trial", { exact: true }).waitFor();
	await repair.getByText("Full-edge parameter-curve fit", { exact: true }).waitFor();
	assert.equal(await repair.getByText(/Worst point at t=0.43/).count(), 2);
	assert.equal(await repair.getByText(/STEP trim readback passed/).count(), 2);
	await repair.getByText(/Whole-solid strict STEP readback failed/).waitFor();
	assert.equal(await repair.getByText(/Fit failed/).count(), 2);
	assert.equal(await repair.getByRole("button", { name: "Approve and create candidate" }).count(), 0);
	record("CAD repair shows worst positions and both trim readbacks alongside the strict whole-solid failure");
	assert.equal(await chat.isVisible(), false);
	assert.equal(await setup.isVisible(), false);
	await model.waitFor();
	await results.waitFor();

	const projection = page.getByRole("button", { name: "Orthographic projection" });
	const checks = page.getByRole("tab", { name: /^Checks/ });
	await projection.click();
	await checks.click();
	const importBox = await panelButton("Import model").boundingBox();
	const layoutBox = await layout.boundingBox();
	assert.equal(layoutBox.y, importBox.y);
	assert.ok(layoutBox.x - (importBox.x + importBox.width) < 9);
	assert.ok(layoutBox.width <= 36);
	await expectLayout(false);
	const layoutIcon = () => layout.locator("svg path").getAttribute("d");
	const singleIcon = await layoutIcon();
	await layout.click();
	await expectLayout(true);
	assert.notEqual(await layoutIcon(), singleIcon);
	await page.evaluate(() => window.__thermalQA.trigger("long-history"));
	await page.waitForFunction(() => {
		const log = document.querySelector(".chat-log");
		return log && log.scrollHeight - log.clientHeight > 100;
	});
	assert.equal(await projection.getAttribute("aria-pressed"), "true");
	assert.equal(await checks.getAttribute("aria-selected"), "true");
	await setup.getByText(title, { exact: true }).waitFor();
	await setup.getByText("Required simulation input 24", { exact: true }).waitFor({ state: "attached" });
	const columns = [chat, repair, setup];
	const headers = columns.map(panel => panel.locator(".assistant-panel-header"));
	const contents = [chat.locator(".chat-log"), ...[repair, setup].map(panel => panel.locator(".assistant-panel-scroll"))];
	for (const viewport of [{ width: 1440, height: 900 }, { width: 1100, height: 676 }]) {
		await page.setViewportSize(viewport);
		const [chatBox, repairBox, setupBox] = await Promise.all(columns.map(panel => panel.boundingBox()));
		assert.ok(chatBox.x < repairBox.x && repairBox.x < setupBox.x);
		assert.equal(chatBox.y, setupBox.y);
		const [modelBox, resultBox] = await Promise.all([model.boundingBox(), results.boundingBox()]);
		assert.equal(modelBox.y, resultBox.y);
		assert.ok(resultBox.x > modelBox.x && modelBox.y >= chatBox.y + chatBox.height);
		const positions = await Promise.all(headers.map(header => header.boundingBox()));
		const composerBox = await input.boundingBox();
		await Promise.all(contents.map(body => body.evaluate(el => { el.scrollTop = 0; })));
		for (const body of contents) {
			const before = await Promise.all(contents.map(content => content.evaluate(el => el.scrollTop)));
			await body.hover();
			await page.mouse.wheel(0, 850);
			await body.evaluate((el, initial) => new Promise((resolve, reject) => {
				const deadline = performance.now() + 3000;
				function check() {
					if (el.scrollTop > initial + 10) resolve();
					else if (performance.now() > deadline) reject(new Error("The workflow body did not scroll"));
					else requestAnimationFrame(check);
				}
				check();
			}), before[contents.indexOf(body)]);
			const after = await Promise.all(contents.map(content => content.evaluate(el => el.scrollTop)));
			for (const [index, item] of contents.entries()) if (item !== body) assert.equal(after[index], before[index]);
			assert.deepEqual(await Promise.all(headers.map(header => header.boundingBox())), positions);
			assert.deepEqual(await input.boundingBox(), composerBox);
		}
		assert.ok((await contents[0].boundingBox()).height >= 80);
		await capture(`workflow-three-columns-${viewport.width}.png`);
		await Promise.all(contents.map(body => body.evaluate(el => { el.scrollTop = 0; })));
	}
	const sash = page.getByRole("separator", { name: "Resize assistant and workspace" });
	const initialRatio = await sash.getAttribute("aria-valuenow");
	await sash.press("ArrowUp");
	assert.notEqual(await sash.getAttribute("aria-valuenow"), initialRatio);
	const bottomSplit = await viewers.elementHandle();
	await layout.click();
	await expectLayout(false);
	await repair.waitFor();
	assert.equal(await chat.isVisible(), false);
	assert.equal(await projection.getAttribute("aria-pressed"), "true");
	assert.equal(await checks.getAttribute("aria-selected"), "true");
	const [modelBox, resultBox] = await Promise.all([model.boundingBox(), results.boundingBox()]);
	assert.equal(modelBox.x, resultBox.x);
	assert.ok(resultBox.y > modelBox.y);
	await panelButton("Chat").click();
	assert.equal(await input.inputValue(), "This draft must survive layout changes.");
	assert.equal(await input.evaluate((el, before) => el === before, composer), true);
	assert.equal(await viewers.evaluate((el, before) => el === before, bottomSplit), true);
	await panelButton("Simulation Setup").click();
	await chooseOption(setup.getByRole("combobox", { name: "STEP baseline", exact: true }), { label: "assembly.step" });
	const control = page.getByRole("group", { name: "Assistant panel", exact: true });
	assert.equal(await control.getByRole("button", { pressed: true }).count(), 1);
	const switcherRows = await control.getByRole("button").evaluateAll(buttons =>
		buttons.map(button => button.getBoundingClientRect().top));
	assert.equal(new Set(switcherRows).size, 1, "The three segments fit on one row at the minimum window width.");
	await page.waitForFunction(button => getComputedStyle(button).backgroundColor === "rgb(255, 255, 255)",
		await panelButton("Simulation Setup").elementHandle());
	assert.equal(await panelButton("Simulation Setup").evaluate(button => getComputedStyle(button).backgroundColor), "rgb(255, 255, 255)");
	const chatButton = await panelButton("Chat").elementHandle();
	await page.waitForFunction(button => /^rgba\(\d+, \d+, \d+, 0\)$/.test(getComputedStyle(button).backgroundColor), chatButton);
	await capture("workflow-single-setup.png");
	await layout.press("Space");
	await expectLayout(true);
	await page.reload();
	await repair.waitFor();
	await chat.waitFor();
	await setup.waitFor();
	await expectLayout(true);
	await layout.press("Enter");
	await expectLayout(false);
	await setup.waitFor();
	assert.equal(await repair.isVisible(), false);
	record("three fixed headers, independent scroll and a fixed composer at both sizes; both panes, layout, draft and selected column persist");

	const analysisPanel = setup.getByRole("region", { name: "Full analysis" });
	await set(ready);
	await analysisPanel.getByRole("button", { name: "Start full analysis" }).waitFor();
	const basis = { sourceFile: attach.projectFile, sourceSha256: attach.sha256, draftRevision: ready.draft.revision, specHash: hash };
	const analysis = { id: "analysis-fixture", basis, preparationId: "case-fixture", findings: [{
		id: "geometry-contacts", area: "geometry", severity: "warning", message: "Review the copper interface.",
		nextAction: "Compare the intended and measured interfaces.", acceptance: "The planned interface has checked shared faces.",
	}] };
	await set({ ...ready, analysis: { ...analysis, stage: "blocked", message: "Case checks failed.", diagnostics: [{
		kind: "mesh-quality", phase: "mesh-check", caseId: "fixture-case", message: "checkMesh found bad faces.",
		evidence: ["Copper region: failed face checks"], nextAction: "Review the flagged faces before retrying.",
	}] } });
	await analysisPanel.getByText("Full analysis · Analysis blocked", { exact: true }).click();
	await analysisPanel.getByText("The planned interface has checked shared faces.").waitFor();
	await analysisPanel.getByText("checkMesh found bad faces.").waitFor();
	await analysisPanel.getByText("Copper region: failed face checks").waitFor();
	await analysisPanel.getByText("fixture-case", { exact: true }).waitFor();
	assert.equal(await analysisPanel.getByRole("button", { name: "Open analysis report" }).count(), 0);
	await set({ ...ready, analysis: { ...analysis, stage: "verified", message: "The run passed verification." } });
	await analysisPanel.getByText("Full analysis · Results verified", { exact: true }).waitFor();
	await analysisPanel.getByText("Send /report in the conversation to generate the report.", { exact: true }).waitFor();
	assert.equal(await analysisPanel.getByRole("button", { name: "Open analysis report" }).count(), 0);
	await set({ ...ready, analysis: { ...analysis, stage: "reported", message: "The verified report is ready.", reportId: "workflow-fixture" } });
	await analysisPanel.getByText("Full analysis · Report ready", { exact: true }).waitFor();
	await analysisPanel.getByRole("button", { name: "Open analysis report" }).waitFor();
	assert.equal(await analysisPanel.getByRole("button", { name: "Cancel analysis" }).count(), 0);
	record("full analysis shows the setup action, Case diagnostics and acceptance criteria, and offers to open a report only after publication");

	const viewport = page.locator(".viewer");
	const modelState = { ...ready, previewModels: [source, alternate] };
	const meshArtifact = { kind: "mesh", attemptId: execution.attemptId, fingerprint: hash };
	await set({ ...modelState, execution, viewportArtifact: meshArtifact });
	await viewport.locator('span[role="status"]').getByText("Actual mesh").waitFor();
	await heading("native-mesh-case").waitFor();
	await set({ ...modelState, execution: { ...execution, stage: "failed", message: "Failed quality checks" } });
	await card.getByText("Failed quality checks").first().waitFor();
	assert.equal(await viewport.getAttribute("data-model-window-view"), "polyMesh");

	const run = { runId: "fixture-case@123", state: "converged", iteration: 30, residuals: {}, logTail: [] };
	const resultState = { ...modelState, execution: { ...execution, stage: "verified", run },
		viewportArtifact: { kind: "result", attemptId: execution.attemptId, fingerprint: hash, runId: run.runId } };
	await page.evaluate(() => window.__thermalQA.setFailure("viewport:hold"));
	await set(resultState);
	await page.waitForFunction(() => window.__thermalQA.calls().then(rows =>
		rows.some(row => row.name === "workflowViewport" && row.args[1].kind === "result")));
	await chooseOption(setup.getByRole("combobox", { name: "STEP preview" }), { label: "Sent STEP · alternate.step" });
	await heading("alternate.step").waitFor();
	await page.evaluate(() => window.__thermalQA.trigger("release-model-window-view", "workflow"));
	assert.equal(await heading("alternate.step").isVisible(), true);
	await page.evaluate(() => window.__thermalQA.setFailure("viewport:broken"));
	await panelButton("Current step").click();
	await panelButton("Chat").click();
	await viewport.getByRole("alert").getByText(/Saved temperature field unreadable/).waitFor();
	assert.equal(await heading("native-mesh-case").isVisible(), true);

	await set({ ...modelState, execution: workInProgress });
	await panelButton("Simulation Setup").click();
	await page.evaluate(() => window.__thermalQA.setFailure("viewport:external"));
	await chooseOption(setup.getByRole("combobox", { name: "STEP preview" }), { label: "Current setup · assembly.step" });
	await panelButton("Chat").click();
	await heading("assembly.step").waitFor();
	assert.equal(await chat.getByText("Opened assembly.step in ModelPeek.").count(), 0);
	await page.evaluate(() => window.__thermalQA.setFailure(""));
	await set(resultState);
	await panelButton("Current step").click();
	await viewport.getByRole("button", { name: "Edit contours" }).waitFor();
	await heading("Verified result").waitFor();
	record("strict mesh and verified contours follow the workflow, with failure retention, manual precedence and in-window model comparison during workflow activity");

	await panelButton("Simulation Setup").click();
	const solver = card.getByRole("region", { name: "Solver checks and diagnostics" });
	const report = { schemaVersion: 1, applicable: true, passed: false, caseDir: "cases/fixture-case", effectiveCores: 4,
		attemptId: execution.attemptId, fingerprint: hash, checkedAt: new Date().toISOString(), decomposition: { mode: "regenerate", state: "serial", processors: [] } };
	const issues = [
		{ code: "missing-temperature", stage: "fields", message: "Required temperature field is missing", file: "0/coolant/T", region: "coolant" },
		{ code: "coupling-target", stage: "coupling", message: "Coupled boundary target does not exist", file: "constant/coolant/polyMesh/boundary", patch: "coolant_to_plate" },
		{ code: "mpi-mismatch", stage: "decomposition", message: "MPI decomposition does not match the solver rank count", file: "system/decomposeParDict" },
	];
	const nativeReports = process.env.THERMAL_GUI_SOLVER_PRECHECK_REPORTS && JSON.parse(readFileSync(process.env.THERMAL_GUI_SOLVER_PRECHECK_REPORTS, "utf8"));
	const failures = nativeReports ? ["missing-temperature", "wrong-coupled-neighbour", "mpi-decomposition-mismatch"].map(name => {
		assert.equal(nativeReports[name].passed, false);
		return { ...nativeReports[name], attemptId: execution.attemptId, fingerprint: hash };
	}) : issues.map(issue => ({ ...report, issues: [{ ...issue, severity: "error", evidence: issue.file, recommendation: "Review the generated Case inputs." }] }));
	const startCount = (await actionCalls()).filter(call => call.kind === "start").length;
	for (const failure of failures) {
		const issue = failure.issues.find(entry => entry.severity === "error");
		await set({ ...ready, execution, precheckFixture: failure });
		await solver.getByRole("button", { name: "Check solver inputs", exact: true }).click();
		await solver.getByText(issue.message, { exact: true }).first().waitFor();
		await solver.getByText(issue.file, { exact: true }).first().waitFor();
		assert.equal(await start.isDisabled(), true);
	}
	await capture("solver-precheck-blocked.png");
	await set({ ...ready, execution, precheckFixture: { ...(nativeReports?.pristine ?? { ...report, passed: true, issues: [] }), attemptId: execution.attemptId, fingerprint: hash } });
	await solver.getByRole("button", { name: "Check solver inputs", exact: true }).click();
	await solver.getByText("Solver precheck passed", { exact: true }).waitFor();
	assert.equal(await start.isEnabled(), true);
	const receipt = { ...execution, stage: "failed", run: { ...run, state: "failed" } };
	await set({ ...ready, execution: receipt, diagnosisFixture: { stage: "fields", findings: [{ summary: "Temperature field missing", certainty: "confirmed",
		region: "coolant", file: "0/coolant/T", evidenceIds: ["native-log"], candidates: [{ instruction: "Restore the approved initial field." }] }],
		evidence: [{ id: "native-log", file: "log.solver", byteOffset: 0, lineOffset: 26, lines: ["FOAM FATAL IO ERROR: cannot find file 0/coolant/T"] }], limitations: [] } });
	await solver.getByRole("button", { name: "Diagnose solver failure", exact: true }).click();
	await solver.getByText("Temperature field missing", { exact: true }).waitFor();
	await solver.getByText("log.solver · from line 27", { exact: true }).click();
	await solver.getByText(/FOAM FATAL IO ERROR/).waitFor();
	assert.equal((await actionCalls()).filter(call => call.kind === "start").length, startCount);
	record("solver precheck shows all three localized faults, keeps each failed start disabled, preserves approval for clean inputs, and exposes original diagnosis evidence without starting a run");
}
