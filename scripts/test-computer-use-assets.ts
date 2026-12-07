/** Real asset staging/signature checks; never launches a helper or requests desktop permissions. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPUTER_USE_ASSET_MANIFEST, COMPUTER_USE_HELPER_BUNDLE_ID, COMPUTER_USE_HELPER_NAME, stageComputerUseAssets, verifyComputerUseAssets } from "./lib/computer-use-assets.ts";

if (process.platform !== "darwin") throw new Error("The macOS helper asset test needs macOS codesign.");
const scratch = mkdtempSync("/private/tmp/thermal-cu-assets-");
const output = join(scratch, "original", "computer-use");
const dependencyPackage = fileURLToPath(import.meta.resolve("@injaneity/pi-computer-use/package.json"));
const dependencyBefore = readFileSync(dependencyPackage);
try {
	const first = await stageComputerUseAssets(output);
	assert.equal(first.changed, true);
	assert.equal(first.helperApp, join(output, COMPUTER_USE_HELPER_NAME));
	assert.equal(first.manifest.helper.bundleId, COMPUTER_USE_HELPER_BUNDLE_ID);
	assert.equal(first.manifest.helper.signing, "adhoc");
	const signature = spawnSync("/usr/bin/codesign", ["--display", "--verbose=4", first.helperApp], { encoding: "utf8" });
	assert.equal(signature.status, 0);
	assert.ok(signature.stderr.includes(`Identifier=${COMPUTER_USE_HELPER_BUNDLE_ID}`));
	assert.match(signature.stderr, /Signature=adhoc/);
	execFileSync("/usr/bin/codesign", ["--verify", "--strict", first.helperApp]);
	const plist = readFileSync(join(first.helperApp, "Contents", "Info.plist"), "utf8");
	assert.match(plist, /ThermalSim Computer Use/);
	assert.ok(!plist.includes("com.injaneity.pi-computer-use"));
	assert.ok(first.manifest.files[first.manifest.helper.executable]);
	assert.ok(readFileSync(join(output, "LICENSE.pi-computer-use"), "utf8").includes("MIT License"));
	const manifestText = readFileSync(join(output, COMPUTER_USE_ASSET_MANIFEST), "utf8");
	for (const privatePath of [scratch, "/Users/", "/node_modules/", "/.pi/"]) assert.ok(!manifestText.includes(privatePath));
	const architectures = execFileSync("/usr/bin/lipo", ["-archs", join(output, first.manifest.helper.executable)], { encoding: "utf8" });
	assert.ok(architectures.includes("arm64") && architectures.includes("x86_64"), architectures);
	console.log("ok private universal helper, independent bundle identity, valid local signature and license/hash manifest");

	writeFileSync(join(output, "worker.mjs"), "// unrelated generated worker fixture\n");
	const modifiedAt = statSync(join(output, COMPUTER_USE_ASSET_MANIFEST)).mtimeMs;
	const second = await stageComputerUseAssets(output);
	assert.equal(second.changed, false);
	assert.equal(statSync(join(output, COMPUTER_USE_ASSET_MANIFEST)).mtimeMs, modifiedAt);
	assert.equal(readFileSync(join(output, "worker.mjs"), "utf8"), "// unrelated generated worker fixture\n");
	assert.deepEqual(verifyComputerUseAssets(output), first.manifest);
	assert.deepEqual(readFileSync(dependencyPackage), dependencyBefore);
	console.log("ok unchanged builds reuse verified assets and preserve worker/source files");

	const relocated = join(scratch, "relocated", "with spaces", "computer-use");
	mkdirSync(resolve(relocated, ".."), { recursive: true });
	renameSync(output, relocated);
	assert.deepEqual(verifyComputerUseAssets(relocated), first.manifest);
	execFileSync("/usr/bin/codesign", ["--verify", "--strict", join(relocated, COMPUTER_USE_HELPER_NAME)]);
	assert.equal((await stageComputerUseAssets(relocated)).changed, false);
	console.log("ok relocated app resources retain integrity and signature without absolute build-machine paths");

	const licensePath = join(relocated, "LICENSE.pi-computer-use"), licenseBefore = readFileSync(licensePath);
	writeFileSync(licensePath, "altered");
	assert.throws(() => verifyComputerUseAssets(relocated), /hash mismatch/);
	await assert.rejects(stageComputerUseAssets(relocated), /hash mismatch/);
	writeFileSync(licensePath, licenseBefore);
	const extra = join(relocated, COMPUTER_USE_HELPER_NAME, "Contents", "extra.txt");
	writeFileSync(extra, "unexpected");
	assert.throws(() => verifyComputerUseAssets(relocated), /incomplete or unexpected/);
	rmSync(extra);
	const manifestPath = join(relocated, COMPUTER_USE_ASSET_MANIFEST), manifestBefore = readFileSync(manifestPath);
	const changed = JSON.parse(manifestBefore.toString());
	changed.helper.bundleId = "com.injaneity.pi-computer-use";
	writeFileSync(manifestPath, JSON.stringify(changed));
	assert.throws(() => verifyComputerUseAssets(relocated), /Invalid computer-use asset manifest/);
	writeFileSync(manifestPath, manifestBefore);
	assert.deepEqual(verifyComputerUseAssets(relocated), first.manifest);
	console.log("ok hash, completeness and identity tampering are rejected without silently replacing artifacts");

	const victim = join(scratch, "victim.txt");
	writeFileSync(victim, "untouched");
	const linkedOutput = join(scratch, "linked-output");
	mkdirSync(linkedOutput);
	symlinkSync(victim, join(linkedOutput, "LICENSE.pi-computer-use"));
	await assert.rejects(stageComputerUseAssets(linkedOutput), /Linked computer-use asset destination/);
	assert.equal(readFileSync(victim, "utf8"), "untouched");
	const linkedParent = join(scratch, "linked-parent");
	symlinkSync(relocated, linkedParent);
	await assert.rejects(stageComputerUseAssets(join(linkedParent, "nested")), /Linked computer-use asset destination/);
	assert.ok(!existsSync(join(relocated, "nested")));
	const unknown = join(scratch, "unknown-output");
	mkdirSync(join(unknown, COMPUTER_USE_HELPER_NAME), { recursive: true });
	writeFileSync(join(unknown, COMPUTER_USE_HELPER_NAME, "keep.txt"), "keep");
	await assert.rejects(stageComputerUseAssets(unknown), /Refusing to replace unrecognized/);
	assert.equal(readFileSync(join(unknown, COMPUTER_USE_HELPER_NAME, "keep.txt"), "utf8"), "keep");
	console.log("ok linked destinations and unknown existing helper directories remain untouched");

	const fixture = join(scratch, "unsupported-package");
	mkdirSync(fixture);
	copyFileSync(dependencyPackage, join(fixture, "package.json"));
	const pkg = JSON.parse(readFileSync(join(fixture, "package.json"), "utf8")); pkg.version = "99.0.0";
	writeFileSync(join(fixture, "package.json"), JSON.stringify(pkg));
	await assert.rejects(stageComputerUseAssets(join(scratch, "unsupported-output"), { packageRoot: fixture }), /Expected @injaneity\/pi-computer-use 0\.5\.1/);
	assert.ok(!existsSync(join(scratch, "unsupported-output")));
	console.log("ok dependency version validation occurs before creating output; no helper/install/TCC execution");
} finally { rmSync(scratch, { recursive: true, force: true }); }
