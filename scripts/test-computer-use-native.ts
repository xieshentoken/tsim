/** Opt-in native daemon diagnostics only: no screen capture, UI input or permission request. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { helperCommand, stopOwnedHelper } from "../src/agent/computer-use/helper-transport.ts";
import { isRecord } from "../src/agent/computer-use/protocol.ts";
import { verifyComputerUseAssets } from "./lib/computer-use-assets.ts";

if (process.platform !== "darwin") throw new Error("This native helper check requires macOS.");
const root = resolve(import.meta.dirname, "..");
const assets = join(root, "dist/app/computer-use");
const manifest = verifyComputerUseAssets(assets);
const helper = join(assets, manifest.helper.appPath);
const temporary = mkdtempSync("/private/tmp/thermal-cu-native-");
const socket = join(temporary, "bridge.sock");
let diagnostics: Record<string, unknown> | undefined;
let stopped = false;
try {
	await promisify(execFile)("/usr/bin/open", ["-n", "-g", helper, "--args", "serve", "--socket", socket], { timeout: 8000, maxBuffer: 16384 });
	const deadline = Date.now() + 8000;
	while (!diagnostics) {
		try {
			const result = await helperCommand(socket, "diagnostics", undefined, 1000);
			assert.ok(isRecord(result)); diagnostics = result;
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await new Promise(resolve => setTimeout(resolve, 100));
		}
	}
	assert.equal(diagnostics.protocolVersion, 6);
	assert.equal(await realpath(String(diagnostics.executablePath)), await realpath(join(helper, "Contents/MacOS/bridge")));
	assert.ok(Number.isSafeInteger(diagnostics.pid));
	assert.equal(typeof diagnostics.accessibility, "boolean");
	assert.equal(typeof diagnostics.screenRecording, "boolean");
	console.log("ok real application-owned native helper launches and reports protocol 6 from its exact staged executable");
} finally {
	stopped = await stopOwnedHelper(socket, helper);
	if (stopped && diagnostics) {
		const deadline = Date.now() + 4000;
		while (true) {
			try { process.kill(Number(diagnostics.pid), 0); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") break; throw error; }
			if (Date.now() > deadline) throw new Error("The owned native helper did not exit after shutdown.");
			await new Promise(resolve => setTimeout(resolve, 100));
		}
	}
	if (stopped) rmSync(temporary, { recursive: true, force: true });
}
assert.equal(stopped, true, "The application-owned native helper must close cleanly.");
const evidence = join(mkdtempSync("/private/tmp/thermal-cu-native-evidence-"), "acceptance.json");
writeFileSync(evidence, JSON.stringify({ passed: true, protocolVersion: diagnostics!.protocolVersion, helperBundleId: manifest.helper.bundleId, preflight: { accessibility: diagnostics!.accessibility, screenRecording: diagnostics!.screenRecording }, desktopOperations: 0, permissionRequests: 0, helperExited: stopped }, null, 2) + "\n");
console.log("ok native helper exits cleanly; no screen capture, desktop operation or macOS permission request");

console.log("native diagnostic evidence:", evidence);
