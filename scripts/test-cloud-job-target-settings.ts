import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createColabCloudBackend } from "../src/app/main/cloud-jobs/colab-backend.ts";
import { ColabTargetSettings } from "../src/app/main/cloud-jobs/target-settings.ts";

const directory = mkdtempSync(join(tmpdir(), "thermal-cloud-targets-"));
try {
	const executable = join(directory, "colab"), alias = join(directory, "local-colab");
	const log = join(directory, "calls.txt");
	const fixture = join(directory, "assignments.json");
	const savedFile = join(directory, "cloud-job-targets.json");
	const base = (endpoint: string, ready = true) => ({
		endpoint, boot: "a".repeat(64), hardware: "CPU", shape: "Standard", variant: "DEFAULT", ready,
		installOutcome: "lost-success", failProbe: false,
	});
	const initial = { alpha: base("alpha-endpoint"), beta: base("beta-endpoint", false),
		gpu: { ...base("gpu-endpoint"), hardware: "T4", variant: "GPU" } };
	const mutate = (session: string, info: Partial<ReturnType<typeof base>>) => {
		const entries = JSON.parse(readFileSync(fixture, "utf8"));
		entries[session] = { ...entries[session], ...info };
		writeFileSync(fixture, JSON.stringify(entries));
	};
	writeFileSync(fixture, JSON.stringify(initial));
	writeFileSync(executable, String.raw`#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2), [command, flag, session] = args;
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args.slice(0, command === "exec" ? 3 : args.length)) + "\n");
const file = ${JSON.stringify(fixture)};
const rows = JSON.parse(readFileSync(file, "utf8"));
const row = rows[session];
const line = (name, state) =>
	"[" + name + "] " + state.endpoint + " | Hardware: " + state.hardware + " | Shape: " + state.shape + " | Variant: " + state.variant;
if (command === "version") console.log("Version: 0.8.0");
else if (command === "sessions" && Object.keys(rows).length)
	for (const [name, state] of Object.entries(rows)) console.log(line(name, state));
else if (command === "sessions") console.log("[colab] No active sessions found on server.");
else if (command === "status" && flag === "-s" && row) console.log(line(session, row) + " | Status: IDLE");
else if (command === "new" && flag === "-s" && !row) {
	console.log("[colab] Creating session '" + session + "'...");
	if (session === "denied") {
		console.error("[colab] Allocation refused (precondition failed). This can mean too many active sessions.");
		process.exit(1);
	}
	if (session === "unknown") process.exit(1);
	rows[session] = {
		endpoint: session + "-new-endpoint", boot: "b".repeat(64), hardware: "CPU",
		shape: args.includes("--high-mem") ? "High-RAM" : "Standard", variant: "DEFAULT", ready: false,
	};
	writeFileSync(file, JSON.stringify(rows));
	if (session === "late") process.exit(1);
	console.log("[colab] Session READY.");
} else if (command === "exec" && row) {
	const source = readFileSync(args[args.indexOf("-f") + 1], "utf8");
	if (source.includes("THERMAL_COLAB_INSTALL_V1")) {
		const wanted = source.match(/if boot_identity\(\) != "([a-f0-9]{64})":/)[1];
		if (wanted !== row.boot) {
			console.log("THERMAL_COLAB_INSTALL_V1 changed");
		} else {
			if (!source.includes("test OpenCFD install script")) process.exit(98);
			if (row.installOutcome === "apt-lock" || row.installOutcome === "double-failure") {
				console.error("synthetic-sensitive-value");
				console.log("THERMAL_COLAB_INSTALL_V1 failed " + JSON.stringify({
					step: "install-package", reason: "package-lock", exitCode: 100,
				}));
				if (row.installOutcome === "double-failure") {
					row.failProbe = true;
					writeFileSync(file, JSON.stringify(rows));
				}
				process.exit(0);
			}
			if (row.installOutcome === "wrong-receipt") {
				console.log("THERMAL_COLAB_INSTALL_V1 failed " + JSON.stringify({
					step: "install-package", reason: "synthetic-sensitive-value", exitCode: 100,
				}));
				process.exit(0);
			}
			if (row.installOutcome === "not-ready") {
				console.log("THERMAL_COLAB_INSTALL_V1 checked");
				process.exit(0);
			}
			row.ready = true;
			writeFileSync(file, JSON.stringify(rows));
			// Lose the installation response. A fresh probe must determine readiness.
			process.exit(1);
		}
	} else if (source.includes("THERMAL_COLAB_RUNTIME_V1")) {
		if (row.failProbe) {
			console.error("synthetic-sensitive-value");
			process.exit(1);
		}
		console.log("THERMAL_COLAB_RUNTIME_V1 " + JSON.stringify({
			boot: row.boot, cores: 40, memoryGiB: 12, diskFreeBytes: 234567890, openFoamReady: row.ready,
		}));
	} else process.exit(99);
} else { console.error("synthetic-sensitive-value"); process.exitCode = 1; }
`, { mode: 0o700 });
	symlinkSync(executable, alias);
	const calls = (): string[][] => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
	const allocations = (session: string) => calls().filter(row => row[0] === "new" && row[2] === session);
	const approval = async () => true;

	const settings = new ColabTargetSettings(directory);
	assert.equal(settings.get(), undefined);
	await assert.rejects(settings.connect("--bad", () => assert.fail("Invalid session opened the CLI picker")), /Enter the session name/);
	assert.equal(await settings.connect("alpha", async () => undefined), false);
	assert.equal(existsSync(savedFile), false);
	const legacy = createColabCloudBackend({ cliPath: executable, session: "alpha", limits: { maxCores: 2, maxMemoryGiB: 12 } });
	const legacyIdentity = createHash("sha256").update(JSON.stringify({
		provider: "colab-standard-cpu", cliPath: realpathSync(executable), session: "alpha",
	})).digest("hex");
	assert.equal(legacy.target.id, "colab-" + legacyIdentity.slice(0, 32));
	writeFileSync(savedFile, JSON.stringify({ version: 1, selected: legacy.target.id, targets: [
		{ cliPath: executable, session: "alpha", limits: { maxCores: 2, maxMemoryGiB: 12 } },
	] }));
	assert.equal(new ColabTargetSettings(directory).get()?.target.id, legacy.target.id);
	assert.equal(existsSync(log), false, "version 1 connection settings restore offline");

	const listed = await settings.list(async () => alias);
	assert.deepEqual(listed?.sessions.map(row => row.session), ["alpha", "beta"]);
	assert.doesNotMatch(JSON.stringify(listed), /alpha-endpoint|beta-endpoint/);
	const [alphaChoice, betaChoice] = listed!.sessions;
	mutate("alpha", { endpoint: "different-endpoint" });
	await assert.rejects(settings.connectListed(alphaChoice), /assignment changed/);
	mutate("alpha", { endpoint: "alpha-endpoint" });

	assert.equal(await settings.connect("alpha", async () => alias), true);
	const alpha = settings.get()!.target;
	assert.equal(alpha.id, legacy.target.id);
	assert.equal(alpha.maxCores, 32);
	assert.equal(settings.runtime()?.cores, 40);
	assert.equal(settings.runtime()?.origin, "borrowed");
	assert.equal(await settings.connectListed(betaChoice), true);
	const beta = settings.get()!.target;
	assert.notEqual(alpha.id, beta.id);
	assert.equal(settings.runtime()?.openFoamReady, false);
	assert.equal(settings.runtime()?.diskFreeBytes, 234567890);
	const requests = calls();
	const restored = new ColabTargetSettings(directory);
	assert.equal(restored.get()!.target.id, beta.id);
	assert.equal(restored.get(alpha.id)!.target.id, alpha.id);
	assert.deepEqual(calls(), requests, "restore makes no CLI calls");
	await assert.rejects(restored.connect("missing", async () => executable), (error: Error) =>
		error.message.includes("Colab CLI operation failed") && !error.message.includes("synthetic-sensitive-value"));
	assert.equal(restored.get()!.target.id, beta.id);

	const betaObservation = restored.runtime()!.observedAt;
	await assert.rejects(restored.install(alpha.id, betaObservation, () => assert.fail("Wrong target reached approval"), () => ""));
	await assert.rejects(restored.install(beta.id, "old observation", () => assert.fail("Old observation reached approval"), () => ""));
	assert.equal(await restored.install(beta.id, betaObservation, async () => false, () => assert.fail("Installer was read after cancellation")), false);
	mutate("beta", { boot: "c".repeat(64) });
	await assert.rejects(restored.install(beta.id, betaObservation, approval, () => assert.fail("Replaced instance reached install")), /instance was replaced/);
	mutate("beta", { boot: "a".repeat(64) });
	const install = () => restored.install(beta.id, restored.runtime()!.observedAt, approval, () => "# test OpenCFD install script");
	const safeError = (pattern: RegExp) => (error: Error) => {
		assert.match(error.message, pattern);
		assert.doesNotMatch(error.message, /synthetic-sensitive-value/);
		return true;
	};
	mutate("beta", { installOutcome: "apt-lock" });
	await assert.rejects(install(), safeError(/installing openfoam2512-default with APT \(exit code 100\).*APT lock/));
	assert.equal(restored.runtime()?.openFoamReady, false);
	mutate("beta", { installOutcome: "wrong-receipt" });
	await assert.rejects(install(), safeError(/did not confirm the OpenFOAM installation/));
	mutate("beta", { installOutcome: "not-ready" });
	await assert.rejects(install(), /follow-up check could not verify OpenCFD OpenFOAM v2512/);
	mutate("beta", { installOutcome: "double-failure" });
	await assert.rejects(install(), safeError(/APT lock.*follow-up runtime check also failed/));
	mutate("beta", { failProbe: false, installOutcome: "lost-success" });
	assert.equal(await install(), true);
	assert.equal(restored.runtime()?.openFoamReady, true);

	const cpu = (session: string) => ({ session, shape: "standard" });
	assert.equal(await restored.create(cpu("cancelled"), async () => false), false);
	assert.deepEqual(allocations("cancelled"), []);
	await assert.rejects(restored.create(cpu("gpu"), approval), /already in use/);
	assert.deepEqual(allocations("gpu"), []);
	await assert.rejects(restored.create({ session: "denied", shape: "high-ram" }, approval), /refused the allocation/);
	assert.deepEqual(restored.pendingCreations(), []);

	const duplicate = await Promise.allSettled([restored.create(cpu("unknown"), approval), restored.create(cpu("unknown"), approval)]);
	assert.ok(duplicate.every(result => result.status === "rejected"));
	assert.deepEqual(allocations("unknown"), [["new", "-s", "unknown"]]);
	assert.deepEqual(restored.pendingCreations(), [cpu("unknown")]);
	const afterLostReply = new ColabTargetSettings(directory);
	await assert.rejects(afterLostReply.reconcile("unknown"), /Reconcile Colab creation/);
	await assert.rejects(afterLostReply.create(cpu("unknown"), approval), /Reconcile Colab creation/);
	assert.equal(allocations("unknown").length, 1, "reconciliation plus attempted repeat never reallocates");

	assert.equal(await afterLostReply.create({ session: "large", shape: "high-ram" }, async (_title, detail) => {
		assert.match(detail, /large as High-RAM CPU/);
		return true;
	}), true);
	assert.deepEqual(allocations("large"), [["new", "-s", "large", "--high-mem"]]);
	assert.equal(afterLostReply.runtime()?.origin, "created");
	assert.equal(afterLostReply.runtime()?.shape, "high-ram");
	assert.deepEqual(afterLostReply.pendingCreations(), [cpu("unknown")]);
	assert.equal(await afterLostReply.create(cpu("late"), approval), true);
	assert.equal(afterLostReply.runtime()?.origin, "creation-unconfirmed");
	assert.equal(allocations("late").length, 1);
	const final = new ColabTargetSettings(directory);
	assert.equal(final.get(alpha.id)?.target.id, alpha.id);
	assert.equal(final.get(beta.id)?.target.id, beta.id);
	assert.equal(final.runtime()?.session, "late");
	assert.equal(final.runtime()?.origin, "creation-unconfirmed");
	assert.ok(calls().every(args => !["stop", "upload", "run"].includes(args[0])));
	console.log("ok CLI list, live identity, Standard and High-RAM creation, lost allocation recovery, exact-runtime OpenCFD install, approval and offline legacy restore");
} finally { rmSync(directory, { recursive: true, force: true }); }
