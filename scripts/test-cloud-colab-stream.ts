/** THERMAL_COLAB_TEST_IMAGE=python:3.13.12-slim-bookworm node scripts/test-cloud-colab-stream.ts */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, platform, release, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createColabCloudBackend } from "../src/app/main/cloud-jobs/colab-backend.ts";
import { remoteJob } from "../src/app/main/cloud-jobs/remote-job.ts";
import { CHUNK_BYTES, partName } from "../src/app/main/cloud-jobs/transfer.ts";
import type { CloudJobBinding } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";

interface Fixture { host: string; alternate: string; job: CloudJobBinding; remote: string; manifestSha256: string; bytes: number }
interface Event { attempt: string; command: string; bytes?: number; indices?: number[]; pid?: number }
interface Attempt { destination: string; mode: "chunks" | "ssh-stream"; fault?: string; cancelled?: boolean; manifest?: string }
interface Measurement { elapsedMs: number; desktopChildMaxRssKiB: number; error?: string }
const mib = 1024 ** 2;
const payloadBytes = 32 * mib;
const interruptionBytes = 4 * CHUNK_BYTES + CHUNK_BYTES / 2;
const filename = fileURLToPath(import.meta.url);
const docker = (args: string[], input?: string) => execFileSync("docker", args, { input, encoding: "utf8" }).trim();
const inside = (host: string, code: string) => docker(["exec", "-i", host, "python3", "-"], code);
const getFixture = (root: string): Fixture => JSON.parse(readFileSync(join(root, "fixture.json"), "utf8"));

async function runAttempt(root: string, attempt: Attempt): Promise<void> {
	const fixture = getFixture(root);
	const backend = createColabCloudBackend({ cliPath: join(root, "colab"), session: "thermal-test", limits: { maxCores: 1, maxMemoryGiB: 1 } },
		attempt.mode === "ssh-stream" ? "ssh-stream" : undefined);
	const controller = new AbortController();
	const started = performance.now();
	let error: string | undefined;
	try {
		await backend.download(fixture.job, fixture.job.jobId, join(root, attempt.destination), controller.signal, transfer => {
			if (attempt.cancelled && transfer.bytes >= CHUNK_BYTES) controller.abort();
		}, attempt.manifest ?? fixture.manifestSha256);
	} catch (caught) { error = String(caught); }
	console.log(JSON.stringify({ elapsedMs: Math.round(performance.now() - started), desktopChildMaxRssKiB: process.resourceUsage().maxRSS, error }));
}

const streamOutput = (buffer: Buffer) => new Promise<void>((resolve, reject) => {
	process.stdout.write(buffer, error => { if (error) reject(error); else resolve(); });
});

/** A local CLI shape used only by this script. The SSH command executes the adapter's exact Python argv. */
export async function runFakeColab(root: string, args: string[]): Promise<void> {
	const fixture = getFixture(root);
	const attempt = process.env.THERMAL_COLAB_TEST_ATTEMPT!;
	const fault = process.env.THERMAL_COLAB_TEST_FAULT;
	const [command, ...params] = args;
	const observe = (details: Omit<Event, "attempt" | "command"> = {}) =>
		appendFileSync(join(root, "calls.jsonl"), JSON.stringify({ attempt, command, ...details }) + "\n");
	assert.deepEqual(params.slice(0, 2), ["-s", "thermal-test"]);
	if (command === "exec") {
		const swapped = fault === "unavailable-renamed" && readFileSync(join(root, "calls.jsonl"), "utf8").split("\n").some(line => {
			const event: Event | undefined = line ? JSON.parse(line) : undefined;
			return event?.attempt === attempt && event.command === "ssh";
		});
		observe();
		const source = readFileSync(params[params.indexOf("-f") + 1], "utf8");
		process.stdout.write(inside(swapped ? fixture.alternate : fixture.host, source) + "\n");
		return;
	}
	if (command === "download") {
		const [remote, local] = params.slice(2);
		assert.match(remote, /^\/content\/thermal-sim-cloud-v1-[a-f0-9]{64}\/[a-f0-9-]{36}\/download\/\d{8}\.bin$/);
		const index = Number(basename(remote, ".bin"));
		if (fault === "interrupt" && index === 4) {
			const half = execFileSync("docker", ["exec", fixture.host, "head", "-c", String(CHUNK_BYTES / 2), remote], { maxBuffer: CHUNK_BYTES });
			writeFileSync(local, half);
			process.exitCode = 1;
		} else docker(["cp", fixture.host + ":" + remote, local]);
		observe({ bytes: statSync(local).size, indices: [index] });
		return;
	}
	assert.equal(command, "ssh");
	assert.deepEqual(params.slice(2, 6), ["--", "python3", "-I", "-c"]);
	assert.equal(params.length, 8);
	const request = JSON.parse(params[7]);
	observe({ pid: process.pid, indices: request.missing });
	if (fault === "unavailable" || fault === "unavailable-renamed") { process.exitCode = 2; return; }
	let restore: (() => void) | undefined;
	if (fault === "unsafe-part") {
		const part = fixture.remote + "/download/" + partName(0);
		inside(fixture.host, `from pathlib import Path\np=Path(${JSON.stringify(part)})\np.rename(str(p)+'.original')\np.symlink_to(str(p)+'.original')`);
		restore = () => { inside(fixture.host, `from pathlib import Path\np=Path(${JSON.stringify(part)})\np.unlink()\nPath(str(p)+'.original').rename(p)`); };
	} else if (fault === "wrong-layout") {
		const path = fixture.remote + "/download/layout.json";
		inside(fixture.host, `from pathlib import Path\nimport json\np=Path(${JSON.stringify(path)})\ndata=p.read_bytes()\nPath(str(p)+'.original').write_bytes(data)\nlayout=json.loads(data)\nlayout['files'][0]['sha256']='f'*64\np.write_text(json.dumps(layout))`);
		restore = () => { inside(fixture.host, `from pathlib import Path\np=Path(${JSON.stringify(path)})\nPath(str(p)+'.original').replace(p)`); };
	}
	const container = fault === "runtime-changed" ? fixture.alternate : fixture.host;
	const source = spawn("docker", ["exec", container, ...params.slice(3)], { stdio: ["ignore", "pipe", "ignore"] });
	const closed = new Promise<number | null>(resolve => source.once("close", resolve));
	let bytes = 0;
	try {
		for await (const raw of source.stdout) {
			const buffer = raw as Buffer;
			if (fault === "corrupt-byte" && bytes === 0) buffer[0] ^= 0xff;
			const part = fault === "interrupt" ? buffer.subarray(0, interruptionBytes - bytes) : buffer;
			await streamOutput(part);
			bytes += part.length;
			if (fault === "interrupt" && bytes === interruptionBytes) {
				source.stdout.destroy();
				source.kill("SIGKILL");
				await closed;
				process.exitCode = 1;
				return;
			}
		}
		const code = await closed;
		if (fault === "trailing-content") await streamOutput(Buffer.from("unexpected"));
		if (fault === "exit-after-data") process.exitCode = 1;
		else process.exitCode = code ?? 1;
		if (fault === "cancel") await setTimeout(10_000);
	} finally {
		observe({ bytes });
		restore?.();
	}
}

function suite(): void {
	const image = process.env.THERMAL_COLAB_TEST_IMAGE;
	if (!image) throw new Error("Set THERMAL_COLAB_TEST_IMAGE to an available Debian Python image. No image is pulled.");
	const hosts = Array.from({ length: 2 }, () => "thermal-stream-test-" + randomUUID().slice(0, 8));
	const [host, alternate] = hosts;
	const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cloud-colab-stream-")));
	const command = JSON.stringify(import.meta.url);
	writeFileSync(join(root, "colab"), `#!/usr/bin/env node\nimport(${command}).then(m => m.runFakeColab(${JSON.stringify(root)}, process.argv.slice(2)));\n`, { mode: 0o700 });
	try {
		for (const slot of hosts) docker(["run", "--rm", "--pull=never", "--network=none", "--cpus=1", "--memory=768m", "-d", "--name", slot, image, "sleep", "600"]);
		const jobId = randomUUID(), exportId = randomUUID(), inputFingerprint = "a".repeat(64);
		const seed = JSON.stringify({ id: jobId, exportId, inputFingerprint, cores: 1, memoryGiB: 0.1, wallSeconds: 60 });
		const fixture = JSON.parse(inside(host, String.raw`
import json, hashlib, random, time
from pathlib import Path
scope = {'__name__': 'test_fixture'}
exec(compile(${JSON.stringify(remoteJob)}, '<thermal-stream-fixture>', 'exec'), scope)
Path('/content').mkdir()
job = json.loads(${JSON.stringify(seed)})
job['destinationIdentity'] = boot = scope['boot_identity']()
root = scope['directory'](Path('/content') / ('thermal-sim-cloud-v1-' + boot), True)
folder = scope['directory'](root / job['id'], True)
result = folder / 'input' / 'return'
result.mkdir(parents=True)
digest = hashlib.sha256()
rng = random.Random(16425)
with (result / 'fields.bin').open('wb') as out:
    for _ in range(${payloadBytes / CHUNK_BYTES}):
        data = rng.randbytes(scope['CHUNK'])
        digest.update(data)
        out.write(data)
manifest = {'format': 'thermal-cloud-result-v1', 'handoffId': job['exportId'], 'inputFingerprint': job['inputFingerprint'],
    'state': 'converged', 'files': [{'path': 'fields.bin', 'bytes': ${payloadBytes}, 'sha256': digest.hexdigest()}]}
manifest_data = json.dumps(manifest).encode()
(result / 'result-manifest.json').write_bytes(manifest_data)
scope['atomic_record'](folder / 'binding.json', job)
scope['state_write'](folder, {'submitted': time.monotonic(), 'wallSeconds': 60}, 'succeeded')
scope['split_return'](folder, job, lambda: False)
print(json.dumps({'boot': boot, 'remote': str(folder), 'manifestSha256': hashlib.sha256(manifest_data).hexdigest(), 'bytes': ${payloadBytes} + len(manifest_data)}))
`));
		const backend = createColabCloudBackend({ cliPath: join(root, "colab"), session: "thermal-test", limits: { maxCores: 1, maxMemoryGiB: 1 } });
		const job: CloudJobBinding = { jobId, exportId, inputFingerprint, destinationIdentity: fixture.boot,
			request: { targetId: backend.target.id, attemptId: "isolated", cores: 1, memoryGiB: 0.1, wallMinutes: 1 } };
		writeFileSync(join(root, "fixture.json"), JSON.stringify({ ...fixture, job, host, alternate } satisfies Fixture));
		const events = (name: string): Event[] => readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Event)
			.filter(row => row.attempt === name);
		const payload = (name: string) => events(name).reduce((total, row) => total + (row.bytes ?? 0), 0);
		const cache = (dir: string) => join(root, dir + ".chunks-" + jobId);
		const parts = (dir: string) => readdirSync(cache(dir)).filter(file => file !== "layout.json").sort();
		const readAttempt = (name: string, attempt: Attempt, error?: RegExp): Measurement => {
			const record = JSON.parse(execFileSync(process.execPath, [filename, "--attempt", root, JSON.stringify(attempt)], { encoding: "utf8",
				env: { ...process.env, THERMAL_COLAB_TEST_ATTEMPT: name, THERMAL_COLAB_TEST_FAULT: attempt.fault ?? "" } })) as Measurement;
			if (error) {
				assert.match(record.error ?? "", error);
				assert.ok(!existsSync(join(root, attempt.destination)), "a failed transfer did not publish");
			} else {
				assert.equal(record.error, undefined);
				assert.equal(statSync(join(root, attempt.destination, "fields.bin")).size, payloadBytes);
			}
			return record;
		};

		// Prime the same remote supervisor cache for both channels without downloading payload.
		readAttempt("wrong-manifest", { destination: "wrong-manifest", mode: "ssh-stream", manifest: "f".repeat(64) }, /differs from this job's temperature preview/);
		assert.ok(!events("wrong-manifest").some(event => event.indices));
		const samples = [];
		for (const mode of ["chunks", "ssh-stream"] as const) {
			const full = readAttempt(mode + "-full", { destination: mode + "-full", mode });
			const interrupted = readAttempt(mode + "-interrupted", { destination: mode + "-resumed", mode, fault: "interrupt" }, /operation failed|ended before completing/);
			assert.deepEqual(parts(mode + "-resumed"), [0, 1, 2, 3].map(partName));
			const resumed = readAttempt(mode + "-resumed", { destination: mode + "-resumed", mode });
			const fullBytes = payload(mode + "-full"), interruptedBytes = payload(mode + "-interrupted"), resumedBytes = payload(mode + "-resumed");
			assert.equal(fullBytes, fixture.bytes);
			assert.equal(interruptedBytes, interruptionBytes, JSON.stringify(events(mode + "-interrupted")));
			assert.equal(resumedBytes, fixture.bytes - 4 * CHUNK_BYTES);
			assert.deepEqual(events(mode + "-resumed").flatMap(row => row.indices ?? []), [4, 5, 6, 7, 8]);
			const dataCalls = (step: string) => events(mode + step).filter(row => row.indices).length;
			assert.equal(dataCalls("-full"), mode === "chunks" ? 9 : 1);
			samples.push({ mode, full: { ...full, bytes: fullBytes, dataCalls: dataCalls("-full") },
				interrupted: { ...interrupted, bytes: interruptedBytes, dataCalls: dataCalls("-interrupted") },
				resumed: { ...resumed, bytes: resumedBytes, dataCalls: dataCalls("-resumed") }, repeatedBytes: interruptedBytes + resumedBytes - fullBytes });
		}

		const mode = "ssh-stream" as const;
		const beforeFallback = readAttempt("fallback-seed", { destination: "fallback", mode, fault: "interrupt" }, /ended before completing/);
		assert.ok(beforeFallback.elapsedMs > 0);
		readAttempt("fallback", { destination: "fallback", mode, fault: "unavailable" });
		assert.deepEqual(events("fallback").filter(row => row.command === "download").flatMap(row => row.indices ?? []), [4, 5, 6, 7, 8]);
		assert.equal(payload("fallback"), fixture.bytes - 4 * CHUNK_BYTES);
		const firstFallback = events("fallback").findIndex(event => event.command === "download");
		const failedSsh = events("fallback").findIndex(event => event.command === "ssh");
		assert.ok(events("fallback").slice(failedSsh + 1, firstFallback).some(event => event.command === "exec"), "fallback revalidates the bound layout");
		readAttempt("unavailable-offline", { destination: "fallback", mode, fault: "unavailable" });
		assert.equal(events("unavailable-offline").length, 0);
		readAttempt("unavailable-renamed", { destination: "unavailable-renamed", mode, fault: "unavailable-renamed" }, /different Colab runtime/);
		assert.ok(!events("unavailable-renamed").some(event => event.command === "download"));

		for (const [fault, error] of [["wrong-layout", /verify the bound SSH result/], ["runtime-changed", /different Colab runtime/],
			["unsafe-part", /verify the bound SSH result/], ["corrupt-byte", /SHA-256 check/],
			["trailing-content", /unexpected trailing bytes/], ["exit-after-data", /ended before completing/]] as const) {
			readAttempt(fault, { destination: fault, mode, fault }, error);
			assert.equal(events(fault).filter(event => event.command === "download").length, 0, "integrity and runtime failures stop the transfer");
			const verified = fault === "exit-after-data" || fault === "trailing-content" ? [0, 1, 2, 3, 4, 5, 6, 7].map(partName) : [];
			assert.deepEqual(parts(fault), verified);
		}
		readAttempt("exit-retry", { destination: "exit-after-data", mode });
		assert.equal(payload("exit-retry"), fixture.bytes - payloadBytes);
		mkdirSync(join(root, "outside-cache"));
		symlinkSync(join(root, "outside-cache"), cache("unsafe-cache"));
		readAttempt("unsafe-cache", { destination: "unsafe-cache", mode }, /transfer directory is unsafe/);
		assert.deepEqual(readdirSync(join(root, "outside-cache")), []);
		assert.equal(events("unsafe-cache").length, 0);
		readAttempt("cancel", { destination: "cancel", mode, fault: "cancel", cancelled: true }, /AbortError/);
		assert.deepEqual(parts("cancel"), [partName(0)]);
		const cancelledPid = events("cancel").find(event => event.command === "ssh")?.pid;
		assert.ok(cancelledPid);
		assert.throws(() => process.kill(cancelledPid, 0), { code: "ESRCH" });

		console.log(JSON.stringify({ image, host: { platform: platform(), arch: arch(), release: release(), node: process.version },
			engine: docker(["version", "--format", "{{.Server.Version}}"]), python: docker(["exec", host, "python3", "--version"]),
			payloadBytes, resultBytes: fixture.bytes, samples,
			measurement: "One fresh local Node app process per attempt. Peak RSS excludes the CLI relay, Docker client, and runtime. Payload bytes count transferred result data only." }, null, 2));
	} finally {
		for (const slot of hosts) {
			try { docker(["rm", "-f", slot]); } catch { /* A failed run may already have removed this isolated runtime. */ }
		}
		rmSync(root, { recursive: true, force: true });
	}
}

if (process.argv[1] === filename) {
	if (process.argv[2] === "--attempt") await runAttempt(process.argv[3], JSON.parse(process.argv[4]));
	else suite();
}
