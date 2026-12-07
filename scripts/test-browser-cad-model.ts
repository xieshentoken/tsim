import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { ProjectState } from "../src/agent/project-state.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { TaskContinuation } from "../src/app/main/collaboration/continuation.ts";
import { CollaborationHost } from "../src/app/main/collaboration/host.ts";
import { browserStepLifetimeMs } from "../src/collaboration/browser-step.ts";
import { cadRevisionFile, maxCadCandidateBytes } from "../src/collaboration/cad.ts";
import { bindingOf, type CandidateResult } from "../src/collaboration/contracts.ts";
import { hashJson } from "../src/collaboration/json.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { inspectBrowserStepFile } from "../src/engine/cad/browser-candidate-file.ts";
import type { InspectedBody } from "../src/engine/cad/inspection-result.ts";
import type { Engines } from "../src/engine/engines.ts";
import { listModels } from "../src/engine/history.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const home = collaborationTestHome();
const project = "browser-cad-model";
const projectDir = join(home, "projects", project);
const cad = join(projectDir, "cad");
mkdirSync(cad, { recursive: true });
const sourceFile = join(cad, "source.step");
const sourceBytes = readFileSync("scripts/fixtures/collaboration/p6-source-plate.step");
writeFileSync(sourceFile, sourceBytes);
const identity = (bytes: Buffer) => ({ sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
const source = identity(sourceBytes);
const tasks = new TaskStore(projectDir);
let state = new ProjectState(projectDir, "v2512");
state.draft.geometry = { kind: "cad", file: "cad/source.step", format: "step", units: "mm", unitsConfirmedByUser: false, bodies: [] };
tasks.checkpoint({ draft: state.draft });
const target = { project, taskId: tasks.active.id };
let busy = false;
const host = new CollaborationHost(home, () => ({ project, state, tasks }), () => busy);
const service = openCollaboration(host.resolve(target).context);
const remoteTarget = { url: "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001", profile: "Default" };
const box: InspectedBody = { index: 0, cadName: "Plate", minMm: [0, 0, 0], maxMm: [10, 10, 1], volumeMm3: 100, thinnestMm: 1, boxShaped: true, surfaceMm2: 240 };
const runner = new TaskContinuation();
let starts = 0;
let promptCalls = 0;
const fakeSession = {
	agent: { toolExecution: "parallel", subscribe: () => () => {} },
	async prompt() { promptCalls++; throw new Error("Intent-only local fixture; no provider call."); },
} as unknown as AgentSession;
const engine = {
	async inspectCadInventory() {
		return { lengthUnit: "mm" as const, bodies: Array.from({ length: 235 }, (_, index) => ({ ...box, index, cadName: `Body ${index + 1}`, boxShaped: false })), overlaps: [],
			geometryIssues: [], overlapCheck: { complete: true, testedPairs: 0 } };
	},
	async probeCadTopology() { assert.fail("An over-limit quick mapping must stop before the topology probe."); },
	async previewGeometrySplit() { assert.fail("The local model import never splits geometry."); },
	async applyGeometrySplit() { assert.fail("The local model import never edits geometry."); },
};
const desktop = collaborationCoordinator(host, undefined, {
	assertReady() {}, isActive: runner.isActive,
	start(request) {
		runner.start(request, { session: fakeSession, state, engine: {} as Engines, checkpointRun() {}, onPromptStarted() {}, onSettled() {}, notice() {} });
		starts++;
	},
}, {
	async pick() { assert.fail("The browser candidate must never open a picker."); },
	async save() { assert.fail("This test does not export anything."); },
	engine: () => engine,
});

function received(bytes: Buffer, status: "received" | "cancelled" = "received") {
	const { requestId } = host.proposeBrowserStep(target, `Local receipt fixture ${randomUUID()}`);
	const binding = desktop.publishSavedDraft(target, bindingOf(desktop.details(target, requestId).snapshot));
	const basis = host.basis(target, service.getShared(binding).shared);
	// Transfer is already complete and its original live grant expired, with no connection running.
	const at = Date.now() - browserStepLifetimeMs - 1000;
	const nonce = randomUUID().replaceAll("-", "").slice(0, 24);
	const resultId = randomUUID();
	const returned = identity(bytes);
	const returnedFile = join(projectDir, `${resultId}.step`);
	writeFileSync(returnedFile, bytes);
	service.recordBrowserStep(binding, { kind: "browser_prepared", binding, at, nonce, target: remoteTarget, source, expiresAt: at + browserStepLifetimeMs }, basis, sourceFile);
	service.recordBrowserStep(binding, { kind: "browser_uploading", at, nonce }, basis);
	service.recordBrowserStep(binding, { kind: "browser_receiving", at, nonce, fileIdHash: "f".repeat(64), candidate: returned }, basis);
	const proposal: CandidateResult["proposal"] = { kind: "cad", markdown: "Local receipt fixture; no remote transfer.", evidence: [], assumptions: [], unresolvedIssues: [],
		cad: { kind: "downloadedStep", fileName: "receipt.step", browserJob: nonce, ...returned } };
	const candidate: CandidateResult = { ...binding, resultId, idempotencyKey: nonce, receivedAt: new Date(at).toISOString(), status: "received", contentHash: hashJson(proposal), proposal };
	if (status === "received") service.recordBrowserStep(binding, { kind: "browser_received", at, nonce, candidate }, basis, returnedFile);
	else service.recordBrowserStep(binding, { kind: "browser_cancelled", at, nonce });
	return { binding, resultId, basis, candidate, returned, nonce, path: join(cad, `thermalsim-${resultId}.step`) };
}

const multi = Buffer.from(`ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;
#1=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
${Array.from({ length: 235 }, (_, index) => `#${100 + index}=BREP_WITH_VOIDS('curved label ${index} 関',#2,(#3));`).join("\n")}
#2=CYLINDRICAL_SURFACE('curved part',#3,4.5);ENDSEC;END-ISO-10303-21;`);
const a = received(multi);
const startImport = () => desktop.importBrowserCadModel(target, a.binding, a.resultId);
const draftHash = hashJson(state.draft);
const originalFile = readFileSync(sourceFile);
await assert.rejects(async () => desktop.validate(target, a.binding, a.resultId), /at most 8 solids/);
const opening = startImport();
await assert.rejects(startImport(), { code: "HOST_BUSY" });
const imported = await opening;
assert.deepEqual(imported, { path: `cad/thermalsim-${a.resultId}.step`, ...a.returned, units: "mm", reused: false });
assert.deepEqual(readFileSync(a.path), multi);
assert.equal(statSync(a.path).mode & 0o777, 0o400);
assert.equal(hashJson(state.draft), draftHash);
assert.equal(desktop.result(target, a.binding.requestId, a.resultId).validation, undefined);
assert.equal(desktop.result(target, a.binding.requestId, a.resultId).decision, "none");
assert.ok(listModels(projectDir).some(model => model.path === imported.path));
assert.deepEqual(await collaborationCoordinator(host).importBrowserCadModel(target, a.binding, a.resultId), { ...imported, reused: true });
assert.deepEqual(readFileSync(sourceFile), originalFile);
console.log("ok 235 labeled solid records and curved geometry enter ordinary project models independently of the eight-solid quick mapping; expired transport does not block local import");

busy = true;
await assert.rejects(startImport(), { code: "HOST_BUSY" });
busy = false;
await assert.rejects(desktop.importBrowserCadModel(target, { ...a.binding, requestRevision: a.binding.requestRevision + 1 }, a.resultId), { code: "REVISION_CONFLICT" });
writeFileSync(sourceFile, Buffer.concat([sourceBytes, Buffer.from(" ")]));
await assert.rejects(startImport(), { code: "REVISION_CONFLICT" });
writeFileSync(sourceFile, sourceBytes);

const cancelled = received(multi, "cancelled");
await assert.rejects(desktop.importBrowserCadModel(target, cancelled.binding, cancelled.resultId), { code: "NOT_SHARED" });
assert.equal(existsSync(cancelled.path), false);

const interrupted = received(multi);
const pending = desktop.importBrowserCadModel(target, interrupted.binding, interrupted.resultId);
desktop.revoke(target, interrupted.binding);
await assert.rejects(pending, { code: "REVOKED" });
assert.equal(existsSync(interrupted.path), false);
const switched = received(multi);
const switching = desktop.importBrowserCadModel(target, switched.binding, switched.resultId);
state = new ProjectState(projectDir, "v2512");
state.restoreDraft(tasks.active.draft!);
await assert.rejects(switching, { code: "TARGET_INACTIVE" });
assert.equal(existsSync(switched.path), false);
const rejected = received(multi);
desktop.reject(target, rejected.binding, rejected.resultId);
await assert.rejects(desktop.importBrowserCadModel(target, rejected.binding, rejected.resultId), { code: "REVISION_CONFLICT" });
assert.equal(existsSync(rejected.path), false);

const tampered = received(multi);
const saved = service.getBrowserStepFiles(tampered.binding, tampered.nonce).candidate!.path;
const damaged = Buffer.from(multi);
damaged[damaged.indexOf("curved")] ^= 1;
chmodSync(saved, 0o600);
writeFileSync(saved, damaged);
chmodSync(saved, 0o400);
await assert.rejects(desktop.importBrowserCadModel(target, tampered.binding, tampered.resultId), /SHA-256|match/);
assert.equal(existsSync(tampered.path), false);

const recovery = received(multi);
const stage = mkdtempSync(join(cad, `.browser-model-${recovery.resultId}-`));
const alias = join(stage, "model.step");
writeFileSync(alias, damaged);
linkSync(alias, recovery.path);
const recoverImport = () => desktop.importBrowserCadModel(target, recovery.binding, recovery.resultId);
await assert.rejects(recoverImport(), /SHA-256|match/);
assert.deepEqual(readFileSync(recovery.path), damaged);
assert.equal(statSync(alias).nlink, 2);
writeFileSync(alias, multi);
assert.equal((await recoverImport()).reused, true);
assert.equal(existsSync(alias), false);
assert.equal(statSync(recovery.path).nlink, 1);
assert.equal(readdirSync(cad).filter(name => name.startsWith(".browser-model-")).length, 1, "Only the deliberately seeded empty recovery directory remains.");
rmSync(stage, { recursive: true });
console.log("ok mismatched/stale/rejected/cancelled/busy guards, no-overwrite collision, interrupted publication recovery and cleanup");

const one = readFileSync("scripts/fixtures/collaboration/p6-plate-20mm-planar.step");
const large = Buffer.concat([one, Buffer.from(`/*${"x".repeat(maxCadCandidateBytes)}*/`)]);
const b = received(large);
const importedLarge = await desktop.importBrowserCadModel(target, b.binding, b.resultId);
assert.ok(importedLarge.sizeBytes > maxCadCandidateBytes);
const revisedFile = cadRevisionFile(b.candidate);
const revisedPath = join(projectDir, revisedFile);
mkdirSync(dirname(revisedPath), { recursive: true });
writeFileSync(revisedPath, large);
service.validateCadResult(b.binding, b.resultId, b.basis, { kind: "cadRevision", source: "downloadedStep", ...b.returned,
	file: revisedFile, units: "mm", testedPairs: 0, bodies: [{ cadName: box.cadName, minMm: box.minMm, maxMm: box.maxMm,
		volumeMm3: box.volumeMm3, thinnestMm: box.thinnestMm, boxShaped: true }] });
assert.equal(desktop.adopt(target, b.binding, b.resultId, true, { bodies: [{ cadName: box.cadName, materialId: "copper" }],
	boundaries: [{ cadName: box.cadName, side: "zMax", temperatureC: 25 }], heatSources: [], interfaces: [] }), "applied");
desktop.continueSimulation(target, b.binding, b.resultId);
await runner.settled();
assert.equal(starts, 1);
assert.equal(promptCalls, 1);
assert.equal(desktop.result(target, b.binding.requestId, b.resultId).continuation?.retryable, true);
console.log("ok over-16 MiB validated browser artifact starts a continuation; no provider or solver was invoked");

// Opening/closing comment and escaped apostrophe delimiters cross the 64 KiB reader boundary.
async function envelope(bytes: Buffer, name: string) {
	const file = join(projectDir, name + ".step");
	writeFileSync(file, bytes);
	return inspectBrowserStepFile(file, identity(bytes));
}
const prefix = "ISO-10303-21;HEADER;FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;DATA;\n";
const suffix = "#1=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));ENDSEC;END-ISO-10303-21;";
const quote = "#5=BREP_WITH_VOIDS('";
const spanning = Buffer.from(prefix + quote + "a".repeat(65_535 - prefix.length - quote.length) + "''鋳 EXTERNAL_SOURCE(''#ignored'',#2);',#2,(#3));" + suffix);
assert.equal((await envelope(spanning, "spanning-quotes")).manifold, 1);
const openComment = prefix + " ".repeat(65_535 - prefix.length) + "/* 詳細 ; EXTERNAL_SOURCE('inert'); */";
assert.equal((await envelope(Buffer.from(openComment + "#5=BREP_WITH_VOIDS('name',#2,(#3));" + suffix), "spanning-comment")).manifold, 1);
await assert.rejects(envelope(Buffer.from(prefix + "#5=BREP_WITH_VOIDS('label',#2,(#3));外" + suffix), "non-ascii-syntax"), /must be ASCII/);
await assert.rejects(envelope(Buffer.from(prefix + "#5=BREP_WITH_VOIDS('label\u0000',#2,(#3));" + suffix), "control"), /control character/);
await assert.rejects(envelope(Buffer.from(prefix + "#5=BREP_WITH_VOIDS('label',#2,(#3));#6=EXTERNAL_SOURCE('外');" + suffix), "external"), /external references/);
console.log("ok opaque label/comment bytes, delimiters across stream chunks, and rejection of non-ASCII syntax, control bytes and external references");
