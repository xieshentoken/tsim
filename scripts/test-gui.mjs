/**
 * Observable GUI regression tests against the real Electron renderer.
 * Uses an isolated profile and synthetic IPC, never a provider or solver.
 * Set THERMAL_PLAYWRIGHT_MODULE when Playwright is supplied by a host runtime.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chooseOption } from "./gui/select.mjs";
import { fixtures, syntheticSurface, markdownReply, modelPreviewSurface } from "./gui/fixtures.mjs";
import { checkCaseExport } from "./gui/check-case-export.mjs";
import { checkProjectDeletion } from "./gui/check-project-deletion.mjs";
import { checkProjectNavigation, selectProjectTab } from "./gui/check-project-navigation.mjs";
import { checkProjectSwitcher } from "./gui/check-project-switcher.mjs";
import { checkCollaboration } from "./gui/check-collaboration.mjs";
import { checkResourceDrawer } from "./gui/check-resource-drawer.mjs";
import { checkSlices } from "./gui/check-slices.mjs";
import { checkCopyContext } from "./gui/check-copy-context.mjs";
import { checkTasks } from "./gui/check-tasks.mjs";
import { checkTaskCommands } from "./gui/check-task-commands.mjs";
import { checkMarkdown } from "./gui/check-markdown.mjs";
import { checkModels } from "./gui/check-models.mjs";
import { checkFluids } from "./gui/check-fluids.mjs";
import { checkMeshBack } from "./gui/check-mesh-back.mjs";
import { checkMeshProgress } from "./gui/check-mesh-progress.mjs";
import { checkCooling } from "./gui/check-cooling.mjs";
import { checkPreflight } from "./gui/check-preflight.mjs";
import { checkResearch } from "./gui/check-research.mjs";
import { checkModelReview } from "./gui/check-model-review.mjs";
import { checkModelWindow } from "./gui/check-model-window.mjs";
import { checkHistoricalSection } from "./gui/check-historical-section.mjs";
import { checkHistoricalMesh } from "./gui/check-historical-mesh.mjs";
import { checkModelPreview } from "./gui/check-model-preview.mjs";
import { checkModelPartsBulk } from "./gui/check-model-parts-bulk.mjs";
import { checkViewerWindows } from "./gui/check-viewer-windows.mjs";
import { checkDesktopControl } from "./gui/check-desktop-control.mjs";
import { checkAttachments } from "./gui/check-attachments.mjs";
import { checkSolverResults } from "./gui/check-solver-results.mjs";
import { checkSimulationWorkflow } from "./gui/check-simulation-workflow.mjs";
import { checkCameraControls } from "./gui/check-camera-controls.mjs";
import { checkCloudJobs } from "./gui/check-cloud-jobs.mjs";
import { checkCloudResident } from "./gui/check-cloud-resident.mjs";
import { checkCloudSolve } from "./gui/check-cloud-solve.mjs";
import { checkReviewCheckpoints } from "./gui/check-review-checkpoints.mjs";
import { checkContours } from "./gui/check-contours.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const playwright = await import(process.env.THERMAL_PLAYWRIGHT_MODULE || "playwright");
const scratch = mkdtempSync(join(tmpdir(), "thermal-gui-"));
const profile = join(scratch, "profile");
mkdirSync(profile);
const evidence = resolve(process.env.THERMAL_GUI_EVIDENCE || join(scratch, "evidence"));
mkdirSync(evidence, { recursive: true });
const fixture = { ...fixtures(), surface: syntheticSurface(), markdownReply };
if (process.env.THERMAL_GUI_CHECKPOINT_SURFACE) {
	const { deserialize } = await import("node:v8");
	const bundle = process.env.THERMAL_GUI_CHECKPOINT_SURFACE.endsWith(".json")
		? JSON.parse(readFileSync(process.env.THERMAL_GUI_CHECKPOINT_SURFACE, "utf8"))
		: deserialize(readFileSync(process.env.THERMAL_GUI_CHECKPOINT_SURFACE));
	fixture.reviewCheckpointSurface = { ...bundle, patches: bundle.patches.map(patch => ({ ...patch,
		positionsMm: Array.from(patch.positionsMm), triangles: Array.from(patch.triangles), temperatureC: Array.from(patch.temperatureC),
		...(patch.faceTemperatureC && { faceTemperatureC: Array.from(patch.faceTemperatureC) }),
		...(patch.faceEdges && { faceEdges: Array.from(patch.faceEdges) }) })) };
}
const projectNavigation = process.argv.includes("--project-navigation");
const collaboration = process.argv.includes("--collaboration");
if (collaboration) fixture.collaboration = true;
if (projectNavigation) {
	for (let number = 1; number <= 23; number++) {
		const caseName = `archived-${number}`;
		fixture.contents.runs.push({
			runId: `${caseName}@fixture`, caseName, title: `Archived fixture run ${number}`,
			state: "stopped", iterations: number, cells: 1000,
			finishedAt: new Date(Date.UTC(2026, 9, 30, 23 - number)).toISOString(),
			setup: `Archive marker ${number}`, headline: [],
		});
	}
}
if (process.argv.includes("--desktop-control")) fixture.status.computerUse = {
	available: true, helperPath: "/fixture/ThermalSim/computer-use/pi-computer-use.app",
	skillsDirectories: ["/fixture/ThermalSim/skills", "/fixture/ThermalSim/data/agent/skills"],
};
fixture.modelReview = process.argv.includes("--model-review");
if (fixture.modelReview && process.env.THERMAL_GUI_NATIVE_DOMAIN_PREVIEW) {
	fixture.nativeDomainPreview = JSON.parse(readFileSync(process.env.THERMAL_GUI_NATIVE_DOMAIN_PREVIEW, "utf8"));
	fixture.nativeDomainSpec = JSON.parse(readFileSync(process.env.THERMAL_GUI_NATIVE_DOMAIN_SPEC, "utf8"));
}
fixture.modelWindow = fixture.modelReview || process.argv.includes("--model-window");
fixture.historicalSection = process.argv.includes("--historical-section");
fixture.historicalMesh = fixture.historicalSection || process.argv.includes("--historical-mesh");
if (fixture.modelWindow || process.argv.includes("--camera-controls") || process.argv.includes("--model-preview") || process.argv.includes("--model-parts-bulk") || process.argv.includes("--viewer-windows")) {
	fixture.modelPreview = modelPreviewSurface();
	fixture.modelPreviewLarge = modelPreviewSurface(1200);
}
if (process.argv.includes("--fluids")) {
	fixture.fluidEditing = true;
	const { FLUID_LIBRARY } = await import("../src/spec/fluid-library.ts");
	fixture.materials.builtin.push(...FLUID_LIBRARY);
}
if (process.env.THERMAL_GUI_PROJECT) {
	const { existingResults } = await import("./gui/existing-results.mjs");
	const actual = await existingResults(resolve(process.env.THERMAL_GUI_PROJECT));
	fixture.contents = { project: "default", runs:actual.runs, models:[], studies:[] };
	fixture.existing = actual.existing;
	writeFileSync(join(evidence,"existing-source.json"),JSON.stringify({source:actual.source,fingerprints:actual.fingerprints},null,2));
}
writeFileSync(join(scratch, "fixture.json"), JSON.stringify(fixture));
const electron = process.env.THERMAL_ELECTRON || join(root, "node_modules/electron/dist", process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : process.platform === "win32" ? "electron.exe" : "electron");
const renderer = process.env.THERMAL_GUI_RENDERER || join(root, "dist/app/renderer/index.html");
assert.ok(existsSync(renderer), "Build the app before running test:gui.");
let contextMenuModule;
let desktopModule;
let contourModule;
if (process.argv.includes("--contours") || process.argv.includes("--camera-controls")) {
	contourModule = join(scratch,"contour-backend.cjs");
	const {build} = await import("esbuild");
	await build({entryPoints:[join(root,"scripts/gui/contour-backend.ts")],outfile:contourModule,bundle:true,platform:"node",format:"cjs",external:["electron"],logLevel:"silent"});
}
if (process.argv.includes("--desktop-control")) {
	desktopModule = join(scratch, "computer-use-dialog.cjs");
	const { build } = await import("esbuild");
	await build({ entryPoints: [join(root, "src/app/main/computer-use-dialog.ts")], outfile: desktopModule, bundle: true, platform: "node", format: "cjs", external: ["electron"], logLevel: "silent" });
}
if (process.argv.includes("--copy-context")) {
	contextMenuModule=join(scratch,"edit-context-menu.cjs");
	const {build}=await import("esbuild");
	await build({entryPoints:[join(root,"src/app/main/edit-context-menu.ts")],outfile:contextMenuModule,bundle:true,platform:"node",format:"cjs",external:["electron"],logLevel:"silent"});
}
const app = await playwright._electron.launch({
	executablePath: electron,
	args: [join(root, "scripts/gui/main.cjs")],
		env: { ...process.env, THERMAL_GUI_PROFILE: profile, THERMAL_GUI_FIXTURE: join(scratch,"fixture.json"), THERMAL_GUI_RENDERER: renderer,...(contourModule?{THERMAL_GUI_CONTOURS:contourModule}:{}),...(contextMenuModule?{THERMAL_GUI_CONTEXT_MENU:contextMenuModule}:{}), ...(desktopModule?{THERMAL_GUI_DESKTOP_DIALOG:desktopModule}:{}) },
	timeout: 30000,
});
const errors = [];
const checks = [];
const record = (name) => { checks.push(name); console.log("ok  " + name); };
// Electron's native capture includes the entire window even when Chromium zoom is 200%.
const capture = async (name) => {
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const data = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
	writeFileSync(join(evidence,name),Buffer.from(data,"base64"));
};
let page;
try {
	page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
	await page.getByRole("button", { name: "Project & results", exact: true }).waitFor();
	assert.equal(await page.title(), "ThermalSim");
	assert.match(page.url(), /index\.html$/);
	let initialResults;
	if (projectNavigation) {
		await page.getByRole("button", { name: "Project & results", exact: true }).click();
		const drawer = page.getByRole("complementary", { name: "Project", exact: true });
		await drawer.getByRole("tab", { name: /^Results/, selected: true }).waitFor();
		initialResults = drawer.getByRole("tabpanel");
	} else initialResults = await selectProjectTab(page, "results");
	if (process.env.THERMAL_GUI_PROJECT) await initialResults.getByRole("searchbox", { name: "Search results" }).fill("Synthetic pin-fin cold plate");
	const cold = initialResults.locator(".file-list li").filter({ hasText: "Synthetic pin-fin cold plate" });
	await cold.getByRole("button", { name: "Open", exact: true }).click();
	await page.locator(".viewer canvas").first().waitFor();
	await page.getByRole("complementary", { name: "Project", exact: true }).waitFor({ state: "hidden" });
	if (process.env.THERMAL_GUI_PROJECT) {
		await page.getByRole("heading",{name:"Synthetic pin-fin cold plate",exact:true}).waitFor();
		await page.screenshot({path:join(evidence,"existing-cold-plate.png")});
		const stopped=fixture.contents.runs.find((run) => run.state==="stopped");
		if (stopped) {
			const results = await selectProjectTab(page, "results");
			await results.getByRole("searchbox", { name: "Search results" }).fill(stopped.runId);
			await results.locator(".file-list li").filter({hasText:stopped.title}).getByRole("button",{name:"Open",exact:true}).click();
			await page.getByRole("heading",{name:stopped.title,exact:true}).waitFor();
			assert.equal(await page.locator(".workspace-heading .status-chip").textContent(),"stopped");
			await page.screenshot({path:join(evidence,"existing-finned-base.png")});
		}
		assert.deepEqual(errors,[]);
		record("existing cold-plate and stopped finned-base records/cache render without commands, providers or source-data writes");
	} else if (fixture.modelReview) {
		await checkModelReview(page, name => page.screenshot({ path: join(evidence, name) }), record, fixture);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--camera-controls")) {
		await checkCameraControls(page,app,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--contours")) {
		await checkContours(page,app,capture,record,profile);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--attachments")) {
		await checkAttachments(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--cloud-resident")) {
		await checkCloudResident(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--cloud-jobs")) {
		await checkCloudJobs(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--review-checkpoints")) {
		await checkReviewCheckpoints(page, capture, record);
		assert.deepEqual(errors, []);
	} else if (process.argv.includes("--cloud-solve")) {
		await checkCloudSolve(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--solver-results")) {
		await checkSolverResults(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (fixture.historicalSection) {
		await checkHistoricalSection(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (fixture.historicalMesh) {
		await checkHistoricalMesh(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--simulation-workflow")) {
		await checkSimulationWorkflow(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--desktop-control")) {
		await checkDesktopControl(page,app,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--copy-context")) {
		await checkCopyContext(page,app,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--case-export")) {
		await checkCaseExport(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--project-switcher")) {
		await checkProjectSwitcher(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (projectNavigation) {
		await checkProjectNavigation(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (collaboration) {
		await checkCollaboration(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--resource-drawer")) {
		await checkResourceDrawer(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--project-delete")) {
		await checkProjectDeletion(page,capture,record);
		if (process.platform === "darwin") {
			const trashFixture = join(scratch, "generated-trash-smoke");
			mkdirSync(trashFixture);
			writeFileSync(join(trashFixture, "synthetic-result.txt"), "Isolated deletion test; no user data.");
			await app.evaluate(async ({ shell }, path) => shell.trashItem(path), trashFixture);
			assert.equal(existsSync(trashFixture), false);
			record("native macOS Trash accepts an isolated generated result folder; no production file is deleted");
		}
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--viewer-windows")) {
		await checkViewerWindows(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--model-parts-bulk")) {
		await checkModelPartsBulk(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (fixture.modelWindow) {
		await checkModelWindow(page, record);
		assert.deepEqual(errors, []);
	} else if (process.argv.includes("--model-preview")) {
		await checkModelPreview(page,capture,record,fixture);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--research")) {
		await checkResearch(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--preflight")) {
		await checkPreflight(page,capture,record,fixture);
		await checkCooling(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--mesh-back")) {
		await checkMeshBack(page,capture,record,fixture);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--mesh-progress")) {
		await checkMeshProgress(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--fluids")) {
		await checkFluids(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--cooling")) {
		await checkCooling(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--models")) {
		await checkModels(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--slices")) {
		await checkSlices(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--task-commands")) {
		await checkTaskCommands(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--tasks")) {
		await checkTasks(page,capture,record);
		assert.deepEqual(errors,[]);
	} else if (process.argv.includes("--markdown")) {
		await checkMarkdown(page,capture);
		assert.deepEqual(errors,[]);
		record("Markdown and formulas render locally without layout or runtime errors");
	} else if (process.argv.includes("--baseline")) {
		await page.screenshot({ path: join(evidence,"before.png") });
		console.log("Baseline screenshot: " + join(evidence,"before.png"));
	} else {
		await page.getByRole("heading", { name: "Synthetic pin-fin cold plate", exact: true }).waitFor();
		await page.getByText("120,096", { exact: true }).first().waitFor();
		await page.getByRole("button", { name: "Review verification notes", exact: false }).waitFor();
		assert.equal(await page.locator(".brand img").evaluate((image) => image.complete && image.naturalWidth > 0), true);
		record("renderer identity, meaningful content, actual WebGL canvas and original logo");
		const emit = async (event) => page.evaluate((payload) => window.__thermalQA.trigger("agent",payload), event);
		const show = async (runId) => page.evaluate((id) => window.__thermalQA.trigger("view",{runId:id}), runId);
		const [firstRun, secondRun] = fixture.contents.runs;
		await emit({kind:"toolStart",id:"b-metrics",name:"compute_metrics",args:{runId:secondRun.runId}});
		await emit({kind:"toolStart",id:"b-checks",name:"verify_results",args:{runId:secondRun.runId}});
		await show(secondRun.runId);
		await page.getByRole("heading",{name:secondRun.caseName,exact:true}).waitFor();
		assert.equal(await page.locator(".workspace-heading .status-chip").count(),0);
		assert.equal(await page.locator(".metric-summary").count(),0);
		await emit({kind:"toolStart",id:"a-metrics",name:"compute_metrics",args:{runId:firstRun.runId}});
		await emit({kind:"toolStart",id:"a-checks",name:"verify_results",args:{runId:firstRun.runId}});
		await emit({kind:"toolEnd",id:"a-metrics",name:"compute_metrics",isError:false,summary:"Late A metrics",details:{tool:"compute_metrics",metrics:[{metric:"maxTemperature",value:777,unit:"°C"}]}});
		await emit({kind:"toolEnd",id:"a-checks",name:"verify_results",isError:false,summary:"Late A checks",details:{tool:"verify_results",checks:[{name:"A only",status:"pass",detail:"A's checks"}]}});
		assert.equal(await page.locator(".metric-summary").count(),0,"A's late metrics must not appear on B");
		assert.equal(await page.locator(".checks li").count(),0,"A's late checks must not appear on B");
		await emit({kind:"toolEnd",id:"b-metrics",name:"compute_metrics",isError:false,summary:"B metrics",details:{tool:"compute_metrics",metrics:[{metric:"maxTemperature",value:88,unit:"°C"}]}});
		await emit({kind:"toolEnd",id:"b-checks",name:"verify_results",isError:false,summary:"B checks",details:{tool:"verify_results",checks:[{name:"B only",status:"fail",detail:"B stopped before convergence"}]}});
		await emit({kind:"toolEnd",id:"b-status",name:"run_solver",isError:false,summary:"B stopped",details:{tool:"run_solver",status:{runId:secondRun.runId,state:"stopped",iteration:2001,residuals:{},logTail:[]}}});
		await page.locator(".verification-alert").waitFor();
		assert.equal(await page.locator(".workspace-heading .status-chip").textContent(),"stopped");
		assert.match(await page.locator(".metrics-overview").textContent(),/88/);
		await show(firstRun.runId);
		await page.getByRole("heading",{name:firstRun.title,exact:true}).waitFor();
		assert.equal(await page.locator(".workspace-heading .status-chip").textContent(),"converged");
		assert.match(await page.locator(".metrics-overview").textContent(),/777/);
		const results = await selectProjectTab(page, "results");
		await results.locator(".file-list li").filter({hasText:firstRun.title}).getByRole("button",{name:"Open",exact:true}).click();
		record("view and out-of-order tool results stay bound to the correct run ID");
		const box = (selector) => page.locator(selector).boundingBox();
		const drag = async (label, dx, dy) => {
			const handle = page.getByRole("separator", { name: label, exact: true });
			const bounds = await handle.boundingBox();
			await page.mouse.move(bounds.x+bounds.width/2, bounds.y+bounds.height/2);
			await page.mouse.down();
			await page.mouse.move(bounds.x+bounds.width/2+dx,bounds.y+bounds.height/2+dy,{ steps: 12 });
			await page.mouse.up();
		};
		const before = await box("#workspace-first");
		await drag("Resize assistant and workspace",100,0);
		const after = await box("#workspace-first");
		assert.ok(after.width > before.width + 70, JSON.stringify({ before, after }));
		const topBefore = await box("#viewer-results-first");
		await drag("Resize 3D view and results",0,-80);
		const topAfter = await box("#viewer-results-first");
		assert.ok(topAfter.height < topBefore.height - 55);
		await page.waitForFunction(() => {
			const canvas = document.querySelector(".viewer canvas")?.getBoundingClientRect();
			const viewport = document.querySelector(".viewer-canvas")?.getBoundingClientRect();
			return canvas && viewport && Math.abs(canvas.width-viewport.width)<2 && Math.abs(canvas.height-viewport.height)<2;
		});
		const canvas = await box(".viewer canvas");
		const viewport = await box(".viewer-canvas");
		assert.ok(Math.abs(canvas.width - viewport.width) < 2 && Math.abs(canvas.height - viewport.height) < 2, JSON.stringify({ canvas,viewport }));
		record("both divider axes resize adjacent regions and vtk.js follows the actual viewport");
		const rememberedWidth = after.width;
		const rememberedHeight = topAfter.height;
		await page.reload();
		await page.getByRole("button", { name: "Choose project or conversation", exact: true }).waitFor();
		const restored = await box("#workspace-first");
		assert.ok(Math.abs(restored.width-rememberedWidth) < 3);
		assert.ok(Math.abs((await box("#viewer-results-first")).height-rememberedHeight) < 3);
		record("divider sizes persist across reload");
		const separator = page.getByRole("separator", { name: "Resize assistant and workspace", exact: true });
		await separator.focus();
		await page.keyboard.press("ArrowLeft");
		assert.ok((await box("#workspace-first")).width < restored.width-7);
		await page.keyboard.press("Home");
		assert.ok((await box("#workspace-first")).width >= 299);
		await page.keyboard.press("End");
		assert.ok((await box("#workspace-second")).width >= 479);
		await page.keyboard.press("Enter");
		const resetWidth = (await box("#workspace-first")).width;
		await drag("Resize assistant and workspace",70,0);
		await separator.dblclick();
		assert.ok(Math.abs((await box("#workspace-first")).width-resetWidth) < 3);
		record("keyboard adjustment, minimum sizes, Enter and double-click reset");
		const cancelBox = await separator.boundingBox();
		const cancelWidth = (await box("#workspace-first")).width;
		await page.mouse.move(cancelBox.x+3,cancelBox.y+60); await page.mouse.down();
		await page.mouse.move(cancelBox.x+95,cancelBox.y+60,{ steps: 6 });
		await page.keyboard.press("Escape"); await page.mouse.up();
		assert.ok(Math.abs((await box("#workspace-first")).width-cancelWidth)<3);
		assert.equal(await page.evaluate(() => document.body.style.cursor),"");
		record("Escape cancels a drag and releases the global cursor");
		const originalCanvas = await page.locator(".viewer canvas").first().elementHandle();
		const originalCanvasWidth = (await box(".viewer-canvas")).width;
		await page.getByRole("button",{ name:"Project & results",exact:true }).click();
		await page.getByRole("heading",{ name:/^Project/ }).waitFor();
		const drawerBefore = await box("#resources-second");
		await drag("Resize resource drawer",-65,0);
		assert.ok((await box("#resources-second")).width > drawerBefore.width+40);
		assert.equal(await originalCanvas.evaluate((element) => element.isConnected),true);
		assert.ok(Math.abs((await box(".viewer-canvas")).width-originalCanvasWidth)<1);
		await page.keyboard.press("Escape");
		await page.locator(".resource-layer").waitFor({ state:"detached" });
		record("resource drawer can be resized and dismissed without squeezing or remounting the viewport");
		await selectProjectTab(page, "results");
		await results.locator(".file-list li").filter({ hasText:"Synthetic pin-fin cold plate" }).getByRole("button",{ name:"Open",exact:true }).click();
		await page.getByRole("button",{ name:/Review verification notes/ }).click();
		assert.equal(await page.getByRole("tab",{ name:/Checks/ }).getAttribute("aria-selected"),"true");
		await page.getByText("UI fixture: review this stated limitation",{ exact:true }).waitFor();
		await page.getByRole("tab",{ name:"Overview",exact:true }).click();
		await page.getByRole("button",{ name:"Objects",exact:true }).click();
		await page.locator("#viewer-object-menu:popover-open").waitFor();
		assert.equal(await page.locator("#viewer-object-menu input").isChecked(),true);
		await page.locator("#viewer-object-menu input").uncheck();
		await page.locator("#viewer-object-menu input").check();
		await page.keyboard.press("Escape");
		await chooseOption(page.getByRole("combobox",{ name:"Colour map",exact:true }), "viridis");
		await page.getByRole("button",{ name:"Dark viewport background",exact:true }).click();
		assert.equal(await page.getByRole("button",{ name:"Dark viewport background",exact:true }).getAttribute("aria-pressed"),"true");
		await page.getByRole("button",{ name:"Light viewport background",exact:true }).click();
		await chooseOption(page.getByRole("combobox",{ name:"Colour map",exact:true }), "inferno");
		record("result tabs, verification notes, object visibility, colour maps and viewport backgrounds");
		await selectProjectTab(page, "results");
		await results.locator(".file-list li").filter({ hasText:"Finned base plate" }).getByRole("button",{ name:"Open",exact:true }).click();
		await page.locator(".verification-alert").waitFor();
		assert.equal(await page.locator(".workspace-heading .status-chip").textContent(),"stopped");
		await page.getByRole("tab",{ name:"Checks",exact:false }).click();
		await page.getByText("UI fixture: run was stopped",{ exact:true }).waitFor();
		record("a stopped run and failed verification remain distinct and visible");
		await page.getByRole("button",{ name:"Open settings",exact:true }).click();
		await page.getByRole("dialog",{ name:"Settings",exact:true }).waitFor();
		assert.equal(await page.evaluate(() => document.querySelector("dialog").contains(document.activeElement)),true);
		await page.keyboard.press("Shift+Tab");
		assert.equal(await page.evaluate(() => document.querySelector("dialog").contains(document.activeElement)),true);
		await page.keyboard.press("Escape");
		assert.equal(await page.getByRole("dialog").count(),0);
		assert.equal(await page.getByRole("button",{ name:"Open settings",exact:true }).evaluate((button) => document.activeElement === button),true);
		record("settings modal contains and restores keyboard focus, including Escape");
		await page.evaluate(() => window.__thermalQA.trigger("review"));
		await page.getByRole("dialog",{ name:"Review simulation setup",exact:true }).waitFor();
		await page.keyboard.press("Escape");
		assert.equal(await page.getByRole("dialog",{ name:"Review simulation setup",exact:true }).isVisible(),true);
		assert.equal((await page.evaluate(() => window.__thermalQA.calls())).filter((call) => call.name==="respondReview").length,0);
		await page.getByRole("button",{ name:"Confirm setup",exact:true }).click();
		await page.getByRole("dialog").waitFor({ state:"detached" });
		await page.evaluate(() => window.__thermalQA.trigger("mesh"));
		await page.getByRole("dialog",{ name:"Choose the mesh",exact:true }).waitFor();
		await page.getByRole("button",{ name:"Use this mesh",exact:true }).click();
		await page.getByRole("dialog").waitFor({ state:"detached" });
		const decisions = await page.evaluate(() => window.__thermalQA.calls());
		assert.deepEqual(decisions.find((call) => call.name==="respondReview").args,["review-fixture",{ confirmed:true }]);
		assert.deepEqual(decisions.find((call) => call.name==="respondMesh").args,["mesh-fixture",{ optionId:"coarse" }]);
		record("review/mesh decisions preserve the IPC contract and never approve through Escape");
		await page.getByRole("button",{ name:"Materials",exact:true }).click();
		await page.getByRole("button",{ name:"Add material…",exact:true }).click();
		await page.getByLabel("Name",{ exact:true }).fill("Fixture TIM");
		await page.getByLabel("Density",{ exact:false }).fill("2000");
		await page.getByLabel("Specific heat",{ exact:false }).fill("1000");
		await page.getByLabel("Conductivity k",{ exact:false }).fill("4.2");
		await page.getByLabel("Method or source",{ exact:true }).fill("UI fixture measurement");
		await page.getByRole("button",{ name:"Save",exact:true }).click();
		await page.getByText(/UI fixture: values need review/).waitFor();
		assert.equal(await page.getByLabel("Name",{ exact:true }).inputValue(),"Fixture TIM");
		await page.getByRole("button",{ name:"Close",exact:true }).click();
		await page.getByRole("button",{ name:"Tutorials",exact:true }).click();
		await page.getByRole("button",{ name:"Start this tutorial",exact:true }).waitFor();
		assert.equal(await page.locator(".tutorials .tab").count(),3);
		await page.getByRole("button",{ name:"Close",exact:true }).click();
		record("material save errors keep inputs; all three tutorial guides remain available");
		const prompt = page.getByRole("textbox",{ name:"Message the assistant",exact:true });
		await page.evaluate(() => window.__thermalQA.setFailure("prompt"));
		await prompt.fill("Keep this draft on failure");
		await page.getByRole("button",{ name:"Send",exact:true }).click();
		await page.getByRole("alert").filter({ hasText:"UI fixture failure: prompt" }).waitFor();
		assert.equal(await prompt.inputValue(),"Keep this draft on failure");
		await page.evaluate(() => window.__thermalQA.setFailure(""));
		await prompt.fill("Draft preserved while collapsing");
		await page.getByRole("button",{ name:"Hide assistant",exact:true }).click();
		await page.getByRole("button",{ name:"Show assistant",exact:true }).click();
		assert.equal(await prompt.inputValue(),"Draft preserved while collapsing");
		record("failed sends and collapsing the assistant preserve its draft");
		await page.getByRole("button",{name:"Hide assistant",exact:true}).click();
		const modelList = await selectProjectTab(page, "models");
		await modelList.getByRole("button",{name:"Ask about it",exact:true}).click();
		await page.locator(".resource-layer").waitFor({state:"detached"});
		await page.getByRole("button",{name:"Hide assistant",exact:true}).waitFor();
		await page.waitForFunction(() => document.activeElement?.id === "assistant-prompt");
		assert.match(await prompt.inputValue(),/Please inspect cad\/cold-plate\.step/);
		assert.equal((await page.evaluate(() => window.__thermalQA.calls())).filter((call) => call.name==="prompt").length,1,"Seeding a question must not send it");
		await prompt.fill("Draft preserved while collapsing");
		record("Ask about it reveals and focuses the hidden assistant without sending");
		await page.evaluate(() => window.__thermalQA.trigger("long-history"));
		await page.getByText(/Earlier test message 49\./).waitFor();
		await page.locator(".chat-log").evaluate((element) => { element.scrollTop=0; element.dispatchEvent(new Event("scroll")); });
		await page.evaluate(() => window.__thermalQA.trigger("new-message"));
		await page.getByRole("button",{ name:"Jump to latest",exact:false }).waitFor();
		assert.ok(await page.locator(".chat-log").evaluate((element) => element.scrollTop<50));
		record("streaming activity does not force a reader away from earlier messages");
		await checkMarkdown(page,capture);
		record("Markdown, both formula delimiter styles, tables, literal code, local fonts, wide/invalid/streamed equations and safe links");
		await selectProjectTab(page, "results");
		const studies = results.getByRole("button", { name: /^Studies/ });
		if (await studies.getAttribute("aria-expanded") !== "true") await studies.click();
		await results.locator(".file-list li").filter({ hasText:"Flow and ports" }).getByRole("button",{ name:"Open",exact:true }).click();
		await page.getByRole("tab",{ name:"Study",exact:true }).click();
		await page.locator(".study-table").waitFor();
		await page.getByLabel("verified only",{ exact:false }).check();
		record("study table, filtering and goal chart render through the existing study data");
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1100,700));
		await page.waitForFunction(() => window.innerWidth===1100);
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
		await page.screenshot({ path:join(evidence,"desktop-1100.png") });
		await app.evaluate(({ BrowserWindow }) => { const window=BrowserWindow.getAllWindows()[0]; window.setContentSize(1440,900); window.webContents.setZoomFactor(2); });
		await page.waitForFunction(() => window.innerWidth <= 750);
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
		await page.getByRole("button",{ name:"Show assistant",exact:true }).click();
		assert.equal(await prompt.inputValue(),"Draft preserved while collapsing");
		await page.getByRole("button",{ name:"Close assistant",exact:true }).click();
		for (const name of ["Project & results","Materials","Tutorials"]) assert.equal(await page.getByRole("button",{name,exact:true}).isVisible(),true);
		await page.getByRole("button",{name:"Materials",exact:true}).click();
		await page.getByRole("button",{name:"Compare…",exact:true}).first().click();
		await page.locator(".resource-layer").waitFor({state:"detached"});
		await page.waitForFunction(() => document.activeElement?.id === "assistant-prompt");
		assert.match(await prompt.inputValue(),/^Compare my material/);
		await page.getByRole("button",{name:"Close assistant",exact:true}).click();
		await page.locator(".first-overlay").waitFor({state:"detached"});
		await capture("zoom-200.png");
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
		await page.waitForFunction(() => window.innerWidth===1440);
		record("1100×700 and 200% zoom retain named controls, one assistant, and visible Compare feedback");
		await page.evaluate(() => window.__thermalQA.setFailure("model-missing"));
		await page.reload();
		await page.getByText("Set up AI",{exact:true}).waitFor();
		const beforeMissing = (await page.evaluate(() => window.__thermalQA.calls())).filter((call) => call.name==="prompt").length;
		await prompt.fill("Keep this until a model is configured");
		assert.equal(await page.getByRole("button",{name:"Send",exact:true}).isDisabled(),true);
		await prompt.press("Enter");
		await page.getByRole("alert").filter({hasText:"Your draft has been kept"}).waitFor();
		assert.equal(await prompt.inputValue(),"Keep this until a model is configured");
		assert.equal((await page.evaluate(() => window.__thermalQA.calls())).filter((call) => call.name==="prompt").length,beforeMissing);
		await page.evaluate(() => window.__thermalQA.setFailure(""));
		await page.reload();
		await page.getByRole("button",{name:"Choose project or conversation",exact:true}).waitFor();
		record("missing-model sends keep the draft and do not call the unavailable agent");
		await selectProjectTab(page, "results");
		await results.locator(".file-list li").filter({ hasText:"Synthetic pin-fin cold plate" }).getByRole("button",{ name:"Open",exact:true }).click();
		await page.getByRole("tab",{ name:"Overview",exact:true }).click();
		await page.getByRole("separator",{ name:"Resize 3D view and results",exact:true }).focus();
		await page.keyboard.press("Enter");
		await page.locator(".workspace-heading h1").click();
		await capture("after.png");
		assert.deepEqual(errors,[], "Renderer errors must be explained or fixed.");
		record("console health and final screenshot");
	}
	if (process.env.THERMAL_IMPECCABLE_BIN) {
		const port = readFileSync(join(profile,"DevToolsActivePort"),"utf8").split("\n")[0];
		let result;
		try {
			result = await promisify(execFile)(process.env.THERMAL_IMPECCABLE_BIN,["detect","--cdp",port,"--target","ThermalSim","--json"],{cwd:root,timeout:55000});
		} catch (error) {
			if (error.code !== 2) throw error;
			result = error; // Completed scan with findings; retain them for review.
		}
		writeFileSync(join(evidence,"impeccable.json"),result.stdout);
		writeFileSync(join(evidence,"impeccable.log"),result.stderr);
		JSON.parse(result.stdout);
		console.log("Rendered Impeccable findings: " + join(evidence,"impeccable.json"));
	}
	writeFileSync(join(evidence,"qa.json"),JSON.stringify({ passed:true, browser:"Browser plugin not available; bundled Playwright with real Electron renderer", renderer, checks, errors, scratch, evidence },null,2));
	console.log(JSON.stringify({ passed:true, checks:checks.length, evidence, profile }));
} catch (error) {
	if (page) await page.screenshot({ path:join(evidence,"failure.png") }).catch(() => {});
	writeFileSync(join(evidence,"qa.json"),JSON.stringify({ passed:false, checks, errors, error:String(error), scratch, evidence },null,2));
	throw error;
} finally {
	await app.close();
}
