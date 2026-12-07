/**
 * Offline native preview integration. Use an isolated, already running v2512 Docker container
 * with Python 3.9+ and a previously verified public synthetic P1 return.
 * THERMAL_COLAB_PREVIEW_CONTAINER=... THERMAL_COLAB_PREVIEW_RETURN=... node scripts/test-cloud-colab-preview.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createColabCloudBackend } from "../src/app/main/cloud-jobs/colab-backend.ts";
import { remoteJob } from "../src/app/main/cloud-jobs/remote-job.ts";
import type { CloudJobBinding } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";
import { CLOUD_JOB_PREVIEW_MAX_BYTES, CLOUD_JOB_PREVIEW_MAX_POINTS, type CloudJobResultPreview } from "../src/app/shared/cloud-job.ts";
import type { CloudResultManifest } from "../src/engine/cloud-handoff/contract.ts";
import { sha } from "../src/engine/export/snapshot.ts";

const container = process.env.THERMAL_COLAB_PREVIEW_CONTAINER;
const fixturePath = process.env.THERMAL_COLAB_PREVIEW_RETURN;
if (!container || !fixturePath) throw new Error("Select an isolated v2512 Docker container and a public synthetic P1 return directory.");
const fixture = realpathSync(fixturePath);
const manifestBody = readFileSync(join(fixture, "result-manifest.json"));
const manifest: CloudResultManifest = JSON.parse(manifestBody.toString("utf8"));
const mesh = JSON.parse(readFileSync(join(fixture, "case/.thermal/mesh.json"), "utf8")) as { cells: number; regions: { name: string; cells: number }[] };
assert.equal(manifest.format, "thermal-cloud-result-v1");
assert.equal(manifest.environment.openfoam, "OpenCFD-v2512");
assert.ok(mesh.cells <= 100_000, "the independent comparison is limited to a small synthetic fixture");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-colab-preview-test-")));
const executable = join(scratch, "colab");
const jobId = randomUUID();
const shutdown = new AbortController();
const docker = (args: string[], input?: string) => execFileSync("docker", args, { input, encoding: "utf8" }).trim();
assert.equal(docker(["inspect", "--format", "{{.HostConfig.NetworkMode}}", container]), "none");
const inside = (code: string) => docker(["exec", "-i", container, "python3", "-"], code);
const define = `namespace = {'__name__': 'thermal_colab_test'}\nexec(compile(${JSON.stringify(remoteJob)}, '<thermal>', 'exec'), namespace)\nglobals().update(namespace)\n`;
let remote: string | undefined;

try {
	const boot = inside(define + "foundation(); print(boot_identity())");
	assert.match(boot, /^[a-f0-9]{64}$/);
	remote = `/content/thermal-sim-cloud-v1-${boot}/${jobId}`;
	const memoryGiB = 1;
	const contract = { id: jobId, exportId: manifest.handoffId, inputFingerprint: manifest.inputFingerprint,
		destinationIdentity: boot, cores: manifest.environment.cores, memoryGiB, wallSeconds: 120 };
	inside(define + `CONTENT.mkdir(exist_ok=True)
job_path = Path(${JSON.stringify(remote)})
directory(job_path.parent, True)
job_path.mkdir(mode=0o700)
(job_path / 'input').mkdir(mode=0o700)
`);
	docker(["cp", fixture, `${container}:${remote}/input/return`]);
	const native = inside(define + `job = Path(${JSON.stringify(remote)})
contract = json.loads(${JSON.stringify(JSON.stringify(contract))})
source, files, length = check_return(job, contract)
start = time.monotonic()
publish_preview(job, contract, source, files, length, lambda: False, 45)
atomic_record(job / 'binding.json', contract)
state_write(job, {'submitted': start, 'wallSeconds': 120}, 'succeeded')
print(json.dumps({'seconds': time.monotonic() - start, 'descriptor': preview_descriptor(job)}))
`);
	const { seconds, descriptor } = JSON.parse(native) as { seconds: number; descriptor: { bytes: number; sha256: string } };
	assert.ok(descriptor.bytes <= CLOUD_JOB_PREVIEW_MAX_BYTES);

	writeFileSync(executable, `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const root = ${JSON.stringify(scratch)}, docker = ${JSON.stringify(container)};
const [command, ...args] = process.argv.slice(2);
if (command === 'exec') {
	const source = readFileSync(args[args.indexOf('-f') + 1]);
	process.stdout.write(execFileSync('docker', ['exec', '-i', docker, 'python3', '-'], { input: source }));
} else if (command === 'download') {
	appendFileSync(root + '/download.log', args[2] + '\\n');
	execFileSync('docker', ['cp', docker + ':' + args[2], args[3]]);
	if (existsSync(root + '/tamper') && args[2].endsWith('/temperature-preview.json')) appendFileSync(args[3], '\\n');
} else process.exitCode = 99;
`, { mode: 0o700 });
	const backend = createColabCloudBackend({ cliPath: executable, session: "local-preview", limits: { maxCores: 32, maxMemoryGiB: memoryGiB } });
	const binding: CloudJobBinding = {
		jobId, exportId: contract.exportId, inputFingerprint: contract.inputFingerprint, destinationIdentity: boot,
		request: { attemptId: manifest.identity.attempt, targetId: backend.target.id, cores: contract.cores, memoryGiB, wallMinutes: 2 },
	};
	const signal = shutdown.signal;
	await assert.rejects(() => backend.downloadPreview!({ ...binding, destinationIdentity: "a".repeat(64) }, jobId, signal), /different Colab runtime/);
	await assert.rejects(async () => backend.downloadPreview!(binding, randomUUID(), signal), /identity/);
	writeFileSync(join(scratch, "tamper"), "");
	await assert.rejects(() => backend.downloadPreview!(binding, jobId, signal), /SHA-256/);
	rmSync(join(scratch, "tamper"));
	const artifact = await backend.downloadPreview!(binding, jobId, signal) as { data: CloudJobResultPreview; resultManifestSha256: string };
	assert.equal(artifact.resultManifestSha256, sha(manifestBody));
	const preview = artifact.data;
	assert.equal(preview.finalTime, manifest.finalTime);
	assert.equal(preview.cells, mesh.cells);
	assert.equal(preview.fullResultBytes, manifestBody.length + manifest.files.reduce((bytes, item) => bytes + item.bytes, 0));
	assert.ok(preview.samples.length <= Math.min(mesh.cells, CLOUD_JOB_PREVIEW_MAX_POINTS));
	assert.equal(inside(`from pathlib import Path; print((Path(${JSON.stringify(remote)}) / 'download').exists())`), "False");
	assert.ok(descriptor.bytes < preview.fullResultBytes);
	const downloaded = readFileSync(join(scratch, "download.log"), "utf8").trim().split("\n");
	assert.equal(downloaded.length, 2);
	assert.ok(downloaded.every(path => path.endsWith("/temperature-preview.json")));

	let min = Infinity, max = -Infinity, total = 0;
	for (const region of mesh.regions) {
		const field = readFileSync(join(fixture, "case", manifest.finalTime, region.name, "T"), "utf8");
		const uniform = /internalField\s+uniform\s+(\S+?)\s*;/.exec(field);
		const listing = /internalField\s+nonuniform\s+List<scalar>\s+(\d+)\s*\(([^)]*)\)/.exec(field);
		assert.ok(listing || uniform);
		const values = uniform ? Array<number>(region.cells).fill(Number(uniform[1])) : listing![2].trim().split(/\s+/).map(Number);
		assert.equal(values.length, region.cells);
		for (const value of values) { min = Math.min(min, value); max = Math.max(max, value); total += value; }
		if (mesh.cells <= CLOUD_JOB_PREVIEW_MAX_POINTS) {
			const regionSamples = preview.samples.filter(point => point.region === region.name);
			assert.deepEqual(regionSamples.map(point => point.temperatureK).sort((a, b) => a - b), values.sort((a, b) => a - b));
			assert.equal(new Set(regionSamples.map(({ x, y, z }) => [x, y, z].join(","))).size, region.cells);
		}
	}
	assert.equal(preview.temperatureK.min, min);
	assert.equal(preview.temperatureK.max, max);
	assert.ok(Math.abs(preview.temperatureK.mean - total / mesh.cells) < 1e-9);

	const full = join(scratch, "return");
	await assert.rejects(() => backend.download(binding, jobId, full, signal, () => {}, "e".repeat(64)), /differs from this job.s temperature preview/);
	assert.equal(readFileSync(join(scratch, "download.log"), "utf8").trim().split("\n").length, 2);
	await backend.download(binding, jobId, full, signal, () => {}, artifact.resultManifestSha256);
	assert.equal(sha(readFileSync(join(full, "result-manifest.json"))), artifact.resultManifestSha256);
	assert.equal(inside(`from pathlib import Path; print((Path(${JSON.stringify(remote)}) / 'download/layout.json').is_file())`), "True");
	console.log(JSON.stringify({ cells: preview.cells, samples: preview.samples.length, nativePreviewSeconds: seconds,
		previewBytes: descriptor.bytes, fullResultBytes: preview.fullResultBytes, temperaturesK: preview.temperatureK }));
} finally {
	try {
		if (remote) inside(`from pathlib import Path; import shutil; p=Path(${JSON.stringify(remote)}); shutil.rmtree(p) if p.exists() else None`);
	} finally { rmSync(scratch, { recursive: true, force: true }); }
}
