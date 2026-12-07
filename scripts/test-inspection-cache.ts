/** Actual file identities and cache reads; no CAD kernel, provider or solver. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { inspectedSource, inspectionCacheKey, readInspectionCache, sameInspectedSource } from "../src/engine/cad/inspection-cache.ts";

const root = mkdtempSync("/private/tmp/thermal-inspection-cache-");
const source = join(root, "assembly.step"), cacheFile = join(root, "inspect-cache.json");
const contentA = "Synthetic STEP payload A", contentB = "Synthetic STEP payload B";
try {
	writeFileSync(source, contentA); utimesSync(source, 1_700_000_000, 1_700_000_000);
	const before = await inspectedSource(source), again = await inspectedSource(source);
	assert.equal(before.sha256, createHash("sha256").update(contentA).digest("hex"));
	assert.ok(sameInspectedSource(before, again));
	assert.equal(inspectionCacheKey(before, 5), inspectionCacheKey(again, 5));
	assert.notEqual(inspectionCacheKey(before, 5), inspectionCacheKey(before, 6));
	assert.ok(inspectionCacheKey(before, 5).startsWith(`${before.path}\u0000`));
	const stamp = statSync(source);
	writeFileSync(source, contentB); utimesSync(source, stamp.atimeMs / 1000, stamp.mtimeMs / 1000);
	assert.equal(statSync(source).size, stamp.size); assert.equal(statSync(source).mtimeMs, stamp.mtimeMs);
	const changed = await inspectedSource(source);
	assert.equal(changed.sha256, createHash("sha256").update(contentB).digest("hex"));
	assert.ok(!sameInspectedSource(before, changed));
	assert.notEqual(inspectionCacheKey(before, 5), inspectionCacheKey(changed, 5));
	console.log("ok actual SHA256/stable identity binds cache keys and detects equal-size content changes with restored mtime");

	const controller = new AbortController(); controller.abort();
	await assert.rejects(inspectedSource(join(root, "does-not-exist.step"), controller.signal), /Stopped/);
	const large = join(root, "large.step"); writeFileSync(large, "synthetic"); truncateSync(large, 256 * 1024 * 1024);
	const mid = new AbortController(); const started = Date.now();
	const reading = inspectedSource(large, mid.signal);
	const timer = setTimeout(() => mid.abort(), 10);
	try { await assert.rejects(reading, /Stopped/); } finally { clearTimeout(timer); }
	assert.ok(Date.now() - started < 5000);
	const smaller = join(root, "small-again.step"); writeFileSync(smaller, "small");
	assert.equal((await inspectedSource(smaller)).sha256, createHash("sha256").update("small").digest("hex"));
	console.log("ok pre-abort bypasses filesystem reads and streaming SHA256 cancels promptly without blocking later identities");

	let mutated = false;
	const mutating = inspectedSource(large);
	const mutateTimer = setTimeout(() => {
		const fd = openSync(large, "r+");
		try { writeSync(fd, Buffer.from("changed!"), 0, 8, 0); } finally { closeSync(fd); }
		mutated = true;
	}, 10);
	try { await assert.rejects(mutating, /source changed/); } finally { clearTimeout(mutateTimer); }
	assert.ok(mutated);
	const replacement = join(root, "replacement.step"); writeFileSync(replacement, "replacement"); truncateSync(replacement, 256 * 1024 * 1024);
	let replaced = false;
	const replacing = inspectedSource(large);
	const replaceTimer = setTimeout(() => { renameSync(replacement, large); replaced = true; }, 10);
	try { await assert.rejects(replacing, /source changed/); } finally { clearTimeout(replaceTimer); }
	assert.ok(replaced);
	console.log("ok in-place mutation and pathname replacement during actual streaming reject instead of publishing an unstable identity");

	assert.deepEqual(readInspectionCache(cacheFile), {});
	for (const invalid of ["", "null", "[]", '"text"', "1", "{broken"] ) {
		writeFileSync(cacheFile, invalid); assert.deepEqual(readInspectionCache(cacheFile), {});
	}
	writeFileSync(cacheFile, JSON.stringify({ fixture: { bodies: [], overlaps: [] } }));
	assert.deepEqual(readInspectionCache(cacheFile), { fixture: { bodies: [], overlaps: [] } });
	writeFileSync(cacheFile, "{}"); truncateSync(cacheFile, 32 * 1024 * 1024 + 1);
	assert.deepEqual(readInspectionCache(cacheFile), {});
	console.log("ok partial/non-object/array/oversized JSON is regenerated while ordinary keyed cache objects remain readable");

	const linkedSource = join(root, "linked.step"), linkedCache = join(root, "linked-cache.json");
	symlinkSync(source, linkedSource); symlinkSync(source, linkedCache);
	await assert.rejects(inspectedSource(linkedSource), /regular, non-linked/);
	assert.throws(() => readInspectionCache(linkedCache), /regular, non-linked/);
	const directory = join(root, "directory.step"); mkdirSync(directory);
	await assert.rejects(inspectedSource(directory), /regular, non-linked/);
	assert.throws(() => readInspectionCache(directory), /regular, non-linked/);
	assert.equal(readFileSync(source, "utf8"), contentB);
	console.log("ok linked/non-regular sources and result caches are rejected and source data stays unchanged");
} finally { rmSync(root, { recursive: true, force: true }); }
