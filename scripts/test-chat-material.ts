/** The ordinary local chat Send path, with no provider, through real AgentHost persistence. */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import type { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import type { EngineerSetup } from "../src/app/main/engineer-setup/service.ts";
import type { GeometryReport } from "../src/engine/types.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import { materialCommand } from "../src/app/shared/chat-commands.ts";
import { parseChatMaterial } from "../src/app/main/engineer-setup/chat-material.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import type { ProjectState, SpecChange } from "../src/agent/project-state.ts";
import type { AppUi, SimulationEngine } from "../src/engine/types.ts";
process.env.PI_OFFLINE = "1";
let networkRequests = 0;
globalThis.fetch = async () => { networkRequests++; throw new Error("Network forbidden in offline chat material test."); };
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-chat-material-")));
const home = homeLayout(join(scratch, "home")); ensureHome(home);
const events: AgentEvent[] = [];
const resources = { ...resolveResources(false, "", resolve(".")), computerUse: undefined };
const make = () => new AgentHost(home, resources, { agentEvent: event => events.push(event), view() {}, reviewRequest() {}, meshRequest() {} });
const fixture: GeometryReport = { format: "step", lengthUnit: "mm", bodyCount: 2, families: [], overlaps: [], notes: [], mesher: "rectilinear", bodies: [
	{ cadName: "COPPER_PLATE", minMm: [0,0,0], maxMm: [10,10,2], volumeMm3: 200, thinnestMm: 2, boxShaped: true },
	{ cadName: "AIR_GAP", minMm: [0,0,2], maxMm: [10,10,4], volumeMm3: 200, thinnestMm: 2, boxShaped: true },
] };
let host = make();
try {
	await host.open("default");
	((host as unknown as { agent: { session: { agent: { state: { model?: unknown } } } } }).agent.session.agent.state).model = undefined;
	assert.equal((await host.status()).model, undefined);
	const taskId = host.tasks().activeId, scope = { project: "default", taskId };
	const source = join(scratch, "layer.step"); writeFileSync(source, "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
	const imported = host.importModels([source]);
	const internal = host as unknown as { workflow: ConversationSimulation; agent: { state: { draft: Record<string, unknown> } } };
	// Geometry is a native boundary fixture here; host, command dispatch, evidence and task I/O are real.
	(internal.workflow.engineerSetup as unknown as { engine: { inspectGeometry(): Promise<GeometryReport> } }).engine = { inspectGeometry: async () => fixture };
	await host.simulationWorkflowAction(scope, { kind: "engineer-bind-project", revision: 0, file: imported.paths[0]! });
	let view = await host.simulationWorkflow(scope);
	assert.ok(!view.setupProblems.some(problem => /Draft the operating conditions in the conversation|Ask the assistant/.test(problem)), "GUI partial setups give local-panel guidance");
	assert.ok(view.setupProblems.some(problem => problem.includes("Complete component materials")));
	assert.ok(view.engineerSetup?.inspection); assert.ok(view.guidedRepair, "initial scan is attempted at binding even with no materials");
	const nativeBefore = structuredClone(internal.agent.state.draft);
	const input = { stepSha256: view.draft.model!.sha256, components: ["COPPER_PLATE"], name: "Measured copper", conductivity: { value: 398, unit: "W/(m*K)" }, density: { value: 8960, unit: "kg/m^3" }, specificHeat: { value: 385, unit: "J/(kg*K)" }, source: "Supplier copper test sheet, sample A", stationaryAir: false };
	const command = "/material " + JSON.stringify(input);
	assert.ok(materialCommand(command)); assert.ok(materialCommand("/material malformed"));
	await host.prompt(command);
	view = await host.simulationWorkflow(scope);
	assert.equal(view.engineerSetup?.assignments[0]?.material?.conductivity.kind, "isotropic");
	assert.equal(view.engineerSetup?.assignments[0]?.material?.name, "Measured copper");
	assert.equal(view.engineerSetup?.assignments[1]?.status, "missing");
	assert.equal(view.engineerSetup?.confirmedSpecHash, undefined); assert.equal(view.setup, undefined);
	assert.deepEqual(internal.agent.state.draft, nativeBefore, "chat material intake must not replace or approve native physics settings");
	assert.equal(view.engineerSetup?.chatMaterialEvidence?.[0]?.command, command);
	assert.equal(view.engineerSetup?.chatMaterialEvidence?.[0]?.taskId, taskId);
	assert.ok(host.history().some(item => item.kind === "user" && item.text === command));
	assert.ok(events.some(event => event.kind === "openSetupReview" && event.taskId === taskId));
	assert.ok(events.some(event => event.kind === "openModelReview" && event.taskId === taskId && event.step === "domains"), "Chat material commands open the current native domain/material review.");
	const accepted = host.history().length;
	for (const invalid of [
		{ ...input, components: ["COPPER*"] }, { ...input, components: ["OTHER_BODY"] }, { ...input, stepSha256: "f".repeat(64) },
		{ ...input, conductivity: { value: 398, unit: "W/(mm*K)" } }, { ...input, density: { value: -2, unit: "kg/m^3" } },
	]) await assert.rejects(host.prompt("/material " + JSON.stringify(invalid)));
	assert.equal(host.history().length, accepted, "invalid inputs never become accepted chat evidence");
	assert.throws(() => parseChatMaterial("/material {}"), /SI values/);
	const airCommand = "/material " + JSON.stringify({ ...input, components: ["AIR_GAP"], name: "Measured dry air", conductivity: { value: .0257, unit: "W/(m*K)" }, density: { value: 1.184, unit: "kg/m^3" }, specificHeat: { value: 1005, unit: "J/(kg*K)" }, source: "Air lab measurement at 25 C", stationaryAir: true });
	await host.prompt(airCommand);
	view = await host.simulationWorkflow(scope); assert.equal(view.engineerSetup?.assignments[0]?.material?.name, "Measured copper"); assert.equal(view.engineerSetup?.assignments[1]?.stationaryAir, true);
	assert.equal(view.engineerSetup?.settings?.mode, "conduction", "material input does not approve or infer the physical analysis mode");
	await host.dispose(); host = make(); await host.open("default");
	view = await host.simulationWorkflow(scope); assert.equal(view.engineerSetup?.assignments[1]?.material?.name, "Measured dry air");
	assert.ok(host.history().some(item => item.kind === "user" && item.text === airCommand));
	assert.equal(view.engineerSetup?.chatMaterialEvidence?.length, 2); assert.equal(view.engineerSetup?.confirmedSpecHash, undefined);

	const active = host as unknown as { workflow: ConversationSimulation; agent: { state: ProjectState } };
	const write = createThermalTools({ state: active.agent.state, engine: {} as SimulationEngine, ui: {} as AppUi })
		.find(tool => tool.name === "update_spec")!;
	const change = (path: string, value: unknown): SpecChange => ({ path, value, source: "user", rationale: "Offline conversation test" });
	const update = (...changes: SpecChange[]) => write.execute("offline-chat", { changes }, undefined, undefined, undefined as never);
	await update(change("/geometry", { kind: "cad", format: "step", file: imported.paths[0], units: "mm", unitsConfirmedByUser: true,
		bodies: [{ id: "plate", cadName: "COPPER_PLATE", role: "solid", material: "copper" }, { id: "gap", cadName: "AIR_GAP", role: "solid", material: "polymer" }] }),
	change("/materials", { copper: { ...view.engineerSetup!.assignments[0]!.material, emissivity: .9 }, air: { kind: "fluid", name: "Air", preset: "air" } }),
	change("/heatSources", [{ id: "motorHeat", body: "plate", powerW: 35 }]));
	view = await host.simulationWorkflow(scope);
	assert.equal(view.chatSetupReview?.components[0]?.material?.name, "Measured copper");
	assert.equal(view.chatSetupReview?.components[1]?.material, undefined);
	assert.deepEqual(view.chatSetupReview?.draft.heatSources, [{ id: "motorHeat", body: "plate", powerW: 35 }]);
	assert.ok(view.setupProblems.some(problem => problem.includes("AIR_GAP")));
	assert.equal(view.setup, undefined, "Partial chat inputs are visible before the spec is approvable.");

	const oldCopper = view.chatSetupReview!.components[0]!.material!;
	await update(change("/materials/polymer", { ...oldCopper, name: "PC-GF30" }), change("/title", "Chat thermal fixture"), change("/scale", "device"),
		change("/fluidDomain", { kind: "enclosure", material: "air", paddingMm: { xMin: 12, xMax: 12, yMin: 12, yMax: 12, zMin: 6, zMax: 30 } }),
		change("/physics", { time: { kind: "steady" }, gravity: { kind: "on", directionDown: [0, 0, -1] }, radiation: "fvDOM", flowRegime: "laminar", initialTemperatureC: 40 }),
		change("/mesh", { mesher: "gmsh", resolution: "coarse", maxCells: 2000000, boundaryLayers: false }),
		change("/outputs", { metrics: ["maxTemperature"], probes: [] }),
		change("/boundaries", ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"].map(face => ({ id: `wall${face}`, where: { kind: "domainFace", face }, condition: { kind: "fixedTemperature", temperatureC: 40 } }))));
	(active.workflow as unknown as { hasRuntime: boolean }).hasRuntime = true;
	view = await host.simulationWorkflow(scope);
	assert.ok(view.setup, view.setupProblems.join("\n"));
	assert.equal(view.chatSetupReview?.components[1]?.material?.name, "PC-GF30");
	assert.equal(view.setup.spec.fluidDomain?.kind, "enclosure");
	assert.equal(view.setup.spec.physics.radiation, "fvDOM");
	assert.equal(view.setup.spec.boundaries.length, 6);
	assert.equal(active.agent.state.isConfirmed(), false);
	assert.equal(view.guidedMesh?.chatSelected, false);
	active.workflow.decisions.append({ stage: "mesh", by: "user", kind: "decision", summary: "The user chose the mesh 'Coarse'.", evidence: [], specHash: active.agent.state.hash() });
	view = await host.simulationWorkflow(scope);
	assert.equal(view.guidedMesh?.chatSelected, true);
	const staleHash = view.setup!.hash;
	await assert.rejects(host.simulationWorkflowAction(scope, { kind: "engineer-confirm", revision: view.draft.revision,
		modelSha256: input.stepSha256, input: { assignments: view.engineerSetup!.assignments, settings: view.engineerSetup!.settings! } }), /setup comes from the conversation/);
	await host.prompt("/material " + JSON.stringify({ ...input, name: "Updated copper" }));
	view = await host.simulationWorkflow(scope);
	assert.equal(view.chatSetupReview?.components[0]?.material?.name, "Updated copper");
	assert.deepEqual(view.chatSetupReview?.draft.fluidDomain, active.agent.state.draft.fluidDomain);
	assert.equal(view.setup?.spec.physics.radiation, "fvDOM");
	assert.equal(view.guidedMesh?.chatSelected, false);
	await assert.rejects(host.simulationWorkflowAction(scope, { kind: "prepare", revision: view.draft.revision, specHash: staleHash }), /settings changed/);
	assert.equal(view.execution, undefined);
	await host.dispose(); host = make(); await host.open("default");
	view = await host.simulationWorkflow(scope);
	assert.equal(view.chatSetupReview?.components[0]?.material?.name, "Updated copper");
	assert.equal(view.reviewSpec?.heatSources[0]?.powerW, 35);
	assert.equal(view.execution, undefined);
	assert.equal(networkRequests, 0);
	console.log("offline chat material: local/native commands, real update_spec, same-STEP mapping, partial and full conditions, approval freshness and reopen passed (0 network requests)");
} finally { await host.dispose(); rmSync(scratch, { recursive: true, force: true }); }
