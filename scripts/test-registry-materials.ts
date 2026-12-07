import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { Registry } from "../../thermal-registry/src/store.ts";
import { Accounts } from "../../thermal-registry/src/server/auth.ts";
import { startServer } from "../../thermal-registry/src/server/api.ts";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { WorkflowDraftStore } from "../src/agent/workflow-draft/store.ts";
import { EngineerSetup } from "../src/app/main/engineer-setup/service.ts";
import { RegistryMaterials } from "../src/app/main/registry-materials/client.ts";
import { installRegistryMaterialsIpc } from "../src/app/main/registry-materials/ipc.ts";
import { componentMaterialQuery, REGISTRY_CHANNELS, type RegistryMaterialChoice, type RegistryMaterialPreview } from "../src/app/shared/registry-materials.ts";
import type { GeometryReport } from "../src/engine/types.ts";

const scratch = mkdtempSync(join(tmpdir(), "thermal-registry-material-"));
const reg = Registry.open(join(scratch, "registry"));
const report: GeometryReport = { format: "step", lengthUnit: "mm", bodyCount: 2, families: [], overlaps: [], notes: [], mesher: "rectilinear", bodies: [
	{ cadName: "PLATE_AL5052", minMm: [0, 0, 0], maxMm: [10, 10, 2], volumeMm3: 200, thinnestMm: 2, boxShaped: true },
	{ cadName: "Body_12", minMm: [0, 0, 2], maxMm: [10, 10, 4], volumeMm3: 200, thinnestMm: 2, boxShaped: true },
] };
let closeServer: (() => Promise<void>) | undefined;
try {
	const login = new Accounts(join(reg.dir, "registry.db"));
	const token = login.createToken("Synthetic ThermalSim test", "viewer", "admin").token;
	login.close();
	assert.deepEqual(reg.putMaterial({ id: "al-5052", kind: "solid", name: { en: "Alloy 5052" }, aliases: ["5052"], category: "structural" }), []);
	const installed = reg.addCard({ material: "al-5052", variant: "reference", provenance: "measured",
		values: { k: { v: 138 }, density: { v: 2680 }, cp: { v: 880 } } }, { status: "approved", by: "fixture" });
	assert.ok(installed.ok, JSON.stringify(installed.issues));
	const revision = installed.revision!;
	const { server, url } = await startServer({ registry: reg, host: "127.0.0.1", port: 0,
		documents: { ocr: { off: "fixture" }, extractor: { off: "fixture" } } });
	closeServer = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	let requests = 0;
	server.on("request", () => { requests++; });

	const project = join(scratch, "thermal-project");
	mkdirSync(join(project, "cad"), { recursive: true });
	writeFileSync(join(project, "cad", "test.step"), "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
	const state = new ProjectState(project, "v2512");
	const attachments = new AttachmentStore(project, "taskA");
	const workflow = new WorkflowDraftStore(project, attachments);
	const engine = { inspectGeometry: async () => structuredClone(report) };
	const setup = new EngineerSetup(state, workflow, attachments, engine, () => {});
	await setup.bindProject(0, "cad/test.step");
	const target = { project: "project", taskId: "taskA", revision: workflow.get().revision, sha256: workflow.get().model!.sha256, component: "part1" };
	const nativeBefore = structuredClone(state.draft);
	const source = new RegistryMaterials(scratch, { isAsyncEncryptionAvailable: async () => true,
		encryptStringAsync: async value => { assert.equal(value, token); return Buffer.from("fixture ciphertext"); },
		decryptStringAsync: async bytes => { assert.equal(bytes.toString(), "fixture ciphertext"); return token; } });
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	let activeTask = "taskA";
	installRegistryMaterialsIpc({ handle(channel, listener) {
		handlers.set(channel, (...args) => listener({} as IpcMainInvokeEvent, ...args));
	} }, source, current => {
		assert.equal(current.taskId, activeTask, "Lookup belongs to another task");
		return setup;
	});
	const invoke = <T = unknown>(channel: string, ...args: unknown[]) =>
		Promise.resolve().then(() => handlers.get(channel)!(...args)) as Promise<T>;

	await invoke(REGISTRY_CHANNELS.save, { url, token });
	assert.ok(!readFileSync(join(scratch, "registry-materials.json"), "utf8").includes(token));
	assert.equal(requests, 0, "configuration and local STEP binding do not contact Registry");
	const search = componentMaterialQuery(report.bodies[0]!.cadName);
	assert.equal(search, "5052");
	assert.equal(componentMaterialQuery(report.bodies[1]!.cadName), "");
	const lookup = randomUUID();
	const candidates = await invoke<RegistryMaterialChoice[]>(REGISTRY_CHANNELS.search, lookup, target, search);
	assert.deepEqual(candidates.map(c => c.ref), [revision.ref]);
	const preview = await invoke<RegistryMaterialPreview>(REGISTRY_CHANNELS.preview, lookup, target, revision.ref);
	assert.equal(preview.source.hash, revision.hash);
	assert.equal(requests, 2);
	await closeServer();
	closeServer = undefined;
	activeTask = "taskB";
	await assert.rejects(invoke(REGISTRY_CHANNELS.apply, lookup), /another task/);
	activeTask = "taskA";
	await invoke(REGISTRY_CHANNELS.apply, lookup);
	await assert.rejects(invoke(REGISTRY_CHANNELS.apply, lookup), /Preview/);
	const saved = setup.view()!;
	assert.deepEqual(saved.assignments[0]!.material, preview.material);
	assert.equal(saved.assignments[0]!.registry?.ref, revision.ref);
	assert.equal(saved.assignments[1]!.status, "missing");
	assert.equal(saved.confirmedSpecHash, undefined);
	assert.deepEqual(state.draft, nativeBefore);
	await setup.save(target.revision, target.sha256, {
		assignments: [saved.assignments[0]!, { ...saved.assignments[1]!, status: "assigned", material: preview.material }],
		settings: { ...saved.settings!, unitsConfirmed: true, heatBody: "part1", heatSide: "zMin", heatValue: 100,
			sinkBody: "part2", sinkSide: "zMax", sinkTemperatureC: 20, boundariesConfirmed: true },
	}, true);
	assert.equal(setup.confirmed(), true, "normal setup confirmation works with Registry offline");
	assert.match(JSON.stringify(state.spec()?.materials.material_part1?.source), new RegExp(revision.hash));
	const reopened = new EngineerSetup(state, new WorkflowDraftStore(project, attachments), attachments, engine, () => {});
	assert.deepEqual(reopened.view()?.assignments[0]?.registry, preview.source);
	assert.equal(reopened.confirmed(), true);
	await assert.rejects(invoke(REGISTRY_CHANNELS.search, randomUUID(), { ...target, component: "part1" }, search), /no longer missing/);
	assert.equal(requests, 2);
	console.log("Registry materials: read-only exact lookup, protected configuration, offline application and confirmation, scope, persisted provenance and no background requests passed");
} finally {
	await closeServer?.();
	reg.close();
	rmSync(scratch, { recursive: true, force: true });
}
