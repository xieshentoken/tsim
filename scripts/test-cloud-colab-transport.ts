/**
 * Offline integration for the production Colab adapter and its Python worker.
 * Requires Docker and an already available Debian Python image:
 *   THERMAL_COLAB_TEST_IMAGE=python:3.13.12-slim-bookworm node scripts/test-cloud-colab-transport.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { connectColabCloudBackend, createColabCloudBackend } from "../src/app/main/cloud-jobs/colab-backend.ts";
import { remoteJob } from "../src/app/main/cloud-jobs/remote-job.ts";
import { CHUNK_BYTES } from "../src/app/main/cloud-jobs/transfer.ts";
import type { CloudJobBinding } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";
import { rpc } from "../src/app/main/cloud-jobs/colab-supervisor.ts";
import { ColabCli } from "../src/app/main/cloud-jobs/colab-cli.ts";
import type { CloudMpiTrialReceipt } from "../src/app/shared/cloud-mpi.ts";
import { sha, stable } from "../src/engine/export/snapshot.ts";

const image = process.env.THERMAL_COLAB_TEST_IMAGE;
if (!image) throw new Error("Set THERMAL_COLAB_TEST_IMAGE to a local Debian Python image. This test uses no network.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cloud-colab-test-")));
const name = "thermal-colab-test-" + randomUUID().slice(0, 8);
const executable = join(root, "colab");
const signal = new AbortController().signal;
const docker = (args: string[], input?: string) => execFileSync("docker", args, { input, encoding: "utf8" }).trim();
const inside = (code: string) => docker(["exec", "-i", name, "python3", "-"], code);
const setup = String.raw`
import os
from pathlib import Path
Path('/content').mkdir()
foam = Path('/usr/lib/openfoam/openfoam2512/etc')
foam.mkdir(parents=True)
(foam / 'bashrc').write_text('export WM_PROJECT_VERSION=2512\n')
for cmd in ('checkMesh', 'chtMultiRegionSimpleFoam'):
    path = Path('/usr/local/bin') / cmd
    path.write_text('#!/bin/sh\necho "Using: OpenFOAM-v2512 (openfoam.com)"\n')
    path.chmod(0o755)
`;
const runner = (hold: boolean) => String.raw`
from pathlib import Path
import hashlib
import json
import os
import subprocess
import sys
if int(sys.argv[sys.argv.index('--cores') + 1]) > 1:
    assert os.environ.get('OMPI_MCA_hwloc_base_use_hwthreads_as_cpus') == '1'
root = Path(__file__).parent
(root / 'solver-started').write_text(str(__import__('os').getpid()))
if ${hold ? "True" : "False"}:
    process = subprocess.Popen(['sleep', '180'])
    (root / 'child-pid').write_text(str(process.pid))
    process.wait()
manifest = json.loads((root / 'input-manifest.json').read_text())
result = root / 'return'
result.mkdir()
data = (root / 'case' / 'mesh').read_bytes()
(result / 'fields.bin').write_bytes(data)
(result / 'result-manifest.json').write_text(json.dumps({
    'format': 'thermal-cloud-result-v1',
    'handoffId': manifest['handoffId'],
    'inputFingerprint': manifest['inputFingerprint'],
    'state': 'converged',
    'files': [{'path': 'fields.bin', 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}],
}))
`;

try {
	docker(["run", "--rm", "--pull=never", "--network=none", "--cpus=1", "--memory=768m", "-d", "--name", name, image, "sleep", "600"]);
	inside(setup);
	writeFileSync(executable, String.raw`#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, unlinkSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const root = ${JSON.stringify(root)}, host = ${JSON.stringify(name)};
const [command, ...args] = process.argv.slice(2);
appendFileSync(root + '/calls.log', command + ' ' + (command === 'upload' ? args[3] : command === 'download' ? args[2] : '') + '\n');
if (command === 'version') console.log('Version: 0.8.0');
else if (command === 'usage') console.log(existsSync(root + '/invalid-usage') ?
	'Usage rate: NaN/hr\nActive assignments: 7' :
	'Current balance: 8178.12 compute units\nUsage rate: 2.17/hr\nActive assignments: 3');
else if (command === 'status') console.log('[' + args[1] + '] fake-endpoint | Hardware: CPU | Shape: Standard | Variant: DEFAULT | Status: IDLE');
else if (command === 'exec') {
	const source = readFileSync(args[args.indexOf('-f') + 1]);
	const entry = source.toString().match(/^_supervisor_dispatch\(.+?, json\.loads\((.*)\)\)$/m);
	const op = entry ? JSON.parse(JSON.parse(entry[1])).op : /^_supervisor_install\(/m.test(source.toString()) ? 'install' : 'other';
	const response = execFileSync('docker', ['exec', '-i', host, 'python3', '-'], { input: source });
	const cacheMiss = response.includes(Buffer.from('"cacheMiss"'));
	appendFileSync(root + '/exec.log', JSON.stringify({ op, bytes: source.length, cacheMiss }) + '\n');
	const dropReply = root + '/drop-' + op + '-ack';
	if ((op === 'submit' || op === 'install' || op === 'result') && !cacheMiss && existsSync(dropReply)) {
		unlinkSync(dropReply);
		process.exit(76);
	}
	process.stdout.write(response);
} else if (command === 'upload' || command === 'download') {
	execFileSync('docker', command === 'upload' ? ['cp', args[2], host + ':' + args[3]] : ['cp', host + ':' + args[2], args[3]]);
	const fault = root + '/drop-' + command;
	if (existsSync(fault) && (args[command === 'upload' ? 3 : 2] || '').endsWith(readFileSync(fault, 'utf8'))) {
		unlinkSync(fault);
		console.error('Mock connection reset after copy');
		process.exitCode = 1;
	}
} else process.exitCode = 99;
`, { mode: 0o700 });

	const backend = await connectColabCloudBackend({ cliPath: executable, session: "thermal" }, signal);
	const alternate = createColabCloudBackend({ cliPath: executable, session: "another", limits: { maxCores: 1, maxMemoryGiB: 1 } });
	assert.notEqual(backend.target.id, alternate.target.id);
	assert.match(backend.target.label, /thermal$/);
	assert.equal(backend.target.maxCores, 1);
	assert.equal(backend.target.maxMemoryGiB, 0.7, "detected capacity reflects the 768 MiB runtime cap");
	const account = await backend.accountUsage!(signal);
	assert.equal(account?.computeUnitsPerHour, 2.17);
	assert.equal(account?.activeAssignments, 3);
	assert.ok(account?.observedAt && Number.isFinite(Date.parse(account.observedAt)));
	assert.doesNotMatch(JSON.stringify(account), /balance|8178/);
	writeFileSync(join(root, "invalid-usage"), "");
	assert.equal(await backend.accountUsage!(signal), undefined);

	const destination = await backend.identify(signal);
	assert.match(destination, /^[a-f0-9]{64}$/);
	const counts = (kind: string) => readFileSync(join(root, "calls.log"), "utf8").split("\n").filter(line => line.startsWith(kind + " ")).length;
	const calls = () => readFileSync(join(root, "exec.log"), "utf8").trim().split("\n")
		.map(line => JSON.parse(line) as { op: string; bytes: number; cacheMiss: boolean });
	const supervisorDirectory = `/content/thermal-sim-supervisors-v1-${destination}`;
	const supervisor = `${supervisorDirectory}/${sha(remoteJob)}.py`;
	const readSupervisorSha = () => inside(`import hashlib; from pathlib import Path; print(hashlib.sha256(Path(${JSON.stringify(supervisor)}).read_bytes()).hexdigest())`);

	function makeJob(hold = false, cores = 1) {
		const jobId = randomUUID(), exportId = randomUUID(), pkg = join(root, jobId);
		mkdirSync(join(pkg, "case"), { recursive: true });
		const payload = Buffer.alloc(CHUNK_BYTES + 16, 0x5a);
		const code = runner(hold);
		writeFileSync(join(pkg, "case/mesh"), payload);
		writeFileSync(join(pkg, "run-remote.py"), code);
		const files = [
			{ path: "case/mesh", bytes: payload.length, sha256: sha(payload), executable: false },
			{ path: "run-remote.py", bytes: Buffer.byteLength(code), sha256: sha(code), executable: true },
		];
		const hashed = { identity: { project: "isolated" }, files, stopPolicy: { kind: "test" } };
		const inputFingerprint = sha(stable(hashed));
		writeFileSync(join(pkg, "input-manifest.json"), JSON.stringify({ ...hashed, handoffId: exportId, format: "thermal-cloud-input-v1", inputFingerprint }));
		const binding: CloudJobBinding = {
			jobId, exportId, inputFingerprint, destinationIdentity: destination,
			request: { targetId: backend.target.id, attemptId: "isolated", cores, memoryGiB: 0.1, wallMinutes: 1 },
		};
		const remote = `/content/thermal-sim-cloud-v1-${destination}/${jobId}`;
		return { binding, pkg, payload, jobId, remote };
	}

	async function waitState(job: ReturnType<typeof makeJob>, state: string, timeoutMs = 15_000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const row = await backend.query(job.binding, job.jobId, signal);
			if (row?.status === state) return;
			if (row && ["succeeded", "cancelled", "failed", "timed-out"].includes(row.status)) throw new Error(`Unexpected terminal status ${row.status}; expected ${state}`);
			await setTimeout(200);
		}
		throw new Error(`Timed out observing ${state}`);
	}

	const first = makeJob(true);
	const beforeMismatch = calls().length;
	await assert.rejects(() => backend.upload({ ...first.binding, destinationIdentity: "f".repeat(64) }, first.pkg, signal, () => {}), /different Colab runtime/);
	assert.deepEqual(calls().slice(beforeMismatch).map(call => [call.op, call.cacheMiss]), [["plan", false]], "wrong boot is rejected before any cache install");
	await assert.rejects(() => backend.upload({ ...first.binding, request: { ...first.binding.request, memoryGiB: 1 } }, first.pkg, signal, () => {}), /does not have the memory/);
	assert.equal(counts("upload"), 0);
	assert.equal(await backend.query(first.binding, undefined, signal), undefined);
	assert.equal(await backend.resumeSubmission!(first.binding, signal), undefined);
	writeFileSync(join(root, "drop-upload"), "");
	await assert.rejects(() => backend.upload(first.binding, first.pkg, signal, () => {}), /Colab CLI operation failed/);
	assert.equal(counts("upload"), 1);
	await backend.upload(first.binding, first.pkg, signal, value => assert.ok(value.bytes <= value.totalBytes));
	assert.equal(counts("upload"), 2, "the committed chunk is not resent after a lost acknowledgement");
	assert.equal(await backend.query(first.binding, undefined, signal), undefined, "upload does not submit");
	inside(`from pathlib import Path; Path(${JSON.stringify(first.remote + "/input/run-remote.py")}).write_text("modified")`);
	await assert.rejects(() => backend.resumeSubmission!(first.binding, signal), /package differs/);
	assert.equal(await backend.query(first.binding, undefined, signal), undefined);
	docker(["cp", join(first.pkg, "run-remote.py"), name + ":" + first.remote + "/input/run-remote.py"]);
	const [recovered, delayed] = await Promise.all([
		backend.resumeSubmission!(first.binding, signal),
		backend.submit(first.binding, signal),
	]);
	assert.equal(recovered?.id, first.jobId, "same-ID recovery launches an authoritative prepared package");
	assert.equal(delayed.id, first.jobId, "a late original request uses the same remote claim");
	await waitState(first, "running");
	assert.equal((await backend.resumeSubmission!(first.binding, signal))?.status, "running");

	const beforeWarm = calls().length;
	assert.equal((await backend.query(first.binding, first.jobId, signal))?.status, "running");
	const warm = calls().slice(beforeWarm);
	const previous = Buffer.byteLength(JSON.stringify(remoteJob));
	assert.equal(warm.length, 1);
	assert.equal(warm[0].op, "query");
	assert.ok(warm[0].bytes < previous / 5, "a warm lookup sends a fraction of the former supervisor bytes");
	assert.equal(readSupervisorSha(), sha(remoteJob));
	inside(`import shutil; shutil.rmtree(${JSON.stringify(supervisorDirectory)})`);
	const beforeMissing = calls().length;
	assert.equal((await backend.query(first.binding, first.jobId, signal))?.id, first.jobId);
	const cold = calls().slice(beforeMissing);
	assert.deepEqual(cold.map(call => call.op), ["query", "install", "query"]);
	assert.equal(cold[0].cacheMiss, true);
	assert.equal(readSupervisorSha(), sha(remoteJob));
	const changed = `from pathlib import Path; Path('/content/unverified-supervisor-executed').touch()\n`;
	inside(`from pathlib import Path; p=Path(${JSON.stringify(supervisor)}); p.write_bytes(${JSON.stringify(changed)}.encode().ljust(p.stat().st_size, b' '))`);
	const beforeChanged = calls().length;
	const recoveredCache = await Promise.all([
		backend.query(first.binding, first.jobId, signal),
		backend.query(first.binding, first.jobId, signal),
	]);
	assert.ok(recoveredCache.every(row => row?.status === "running"));
	assert.ok(calls().slice(beforeChanged).some(call => call.op === "install"));
	assert.equal(readSupervisorSha(), sha(remoteJob));
	assert.equal(inside("from pathlib import Path; print(Path('/content/unverified-supervisor-executed').exists())"), "False");
	inside(`from pathlib import Path; p=Path(${JSON.stringify(supervisor)}); fake=Path('/content/unverified.py'); fake.write_text(${JSON.stringify(changed)}); p.unlink(); p.symlink_to(fake)`);
	assert.equal((await backend.query(first.binding, first.jobId, signal))?.status, "running");
	assert.equal(readSupervisorSha(), sha(remoteJob));
	assert.equal(inside("from pathlib import Path; print(Path('/content/unverified.py').exists(), Path('/content/unverified-supervisor-executed').exists())"), "True False");
	console.log(JSON.stringify({ warmQueryExecs: warm.length, warmQueryBytes: warm[0].bytes, formerInlineSupervisorBytes: previous,
		cacheRecoveryExecs: cold.length, cacheRecoveryBytes: cold.reduce((sum, call) => sum + call.bytes, 0) }));

	const second = makeJob();
	await backend.upload(second.binding, second.pkg, signal, () => {});
	inside(`from pathlib import Path; Path(${JSON.stringify(supervisor)}).unlink()`);
	writeFileSync(join(root, "drop-install-ack"), "");
	const beforeInstall = calls().length;
	await assert.rejects(() => backend.submit(second.binding, signal), /Colab CLI operation failed/);
	assert.deepEqual(calls().slice(beforeInstall).map(call => [call.op, call.cacheMiss]), [["submit", true], ["install", false]]);
	assert.equal(readSupervisorSha(), sha(remoteJob));
	assert.equal(await backend.query(second.binding, undefined, signal), undefined, "a lost installer acknowledgement cannot submit a job");
	writeFileSync(join(root, "drop-submit-ack"), "");
	const beforeSubmit = calls().length;
	await assert.rejects(() => backend.submit(second.binding, signal), /Colab CLI operation failed/);
	assert.deepEqual(calls().slice(beforeSubmit).map(call => call.op), ["submit"], "a lost acknowledgement does not trigger another submission");
	assert.equal((await backend.query(second.binding, undefined, signal))?.status, "queued");
	assert.equal((await backend.resumeSubmission!(second.binding, signal))?.id, second.jobId);
	const queued = makeJob();
	await backend.upload(queued.binding, queued.pkg, signal, () => {});
	assert.equal((await backend.submit(queued.binding, signal)).status, "queued");
	await backend.cancel(queued.binding, queued.jobId, signal);
	await waitState(queued, "cancelled");
	assert.equal(inside(`from pathlib import Path; print(Path(${JSON.stringify(queued.remote + "/input/solver-started")}).exists())`), "False");

	await backend.cancel(first.binding, first.jobId, signal);
	await waitState(first, "cancelled");
	assert.equal(inside(`from pathlib import Path
p=Path(${JSON.stringify(first.remote + "/input/child-pid")})
if not p.is_file(): print("missing")
else:
    stat=Path("/proc") / p.read_text() / "stat"
    print(not stat.exists() or stat.read_text().rsplit(") ",1)[1].startswith("Z"))
`), "True", "the active job's child process is confirmed dead");
	await waitState(second, "succeeded");
	await assert.rejects(async () => backend.download(second.binding, queued.jobId, join(root, "wrong"), signal, () => {}), /identity/);
	const result = join(root, "verified-return");
	const solverPid = inside(`from pathlib import Path; print(Path(${JSON.stringify(second.remote + "/input/solver-started")}).read_text())`);
	// Hold the worker at its terminal-write boundary. Exercise the real cancellation operation
	// after an accepted return and again while the job can still be stopped.
	const terminalOutcomes = JSON.parse(inside(String.raw`
import json, shutil, time, uuid
from pathlib import Path
scope = {'__name__': 'thermal_test_completion'}
exec(compile(${JSON.stringify(remoteJob)}, '<thermal-test-completion>', 'exec'), scope)
source = Path(${JSON.stringify(second.remote)})
binding = scope['read_record'](source, 'binding.json')
outcomes = []
for expected in ('late-cancel', 'late-time-limit', 'active-cancel'):
    contract = {**binding, 'id': str(uuid.uuid4())}
    job = scope['directory'](source.parent / contract['id'], True)
    shutil.copytree(source / 'input' / 'return', job / 'input' / 'return')
    scope['atomic_record'](job / 'binding.json', contract)
    scope['state_write'](job, {'submitted': time.monotonic(), 'wallSeconds': 60}, 'running')
    def fake_run(job, contract, state):
        if expected != 'active-cancel':
            scope['check_return'](job, contract)
        if expected == 'late-time-limit':
            state['submitted'] -= 61
        else:
            scope['operation']({'op': 'cancel', 'job': contract}, None)
        return scope['stopping'](job, state) if expected == 'active-cancel' else 'succeeded'
    scope['run_solver'] = fake_run
    scope['worker'](job)
    outcomes.append(scope['public_status'](job, contract)['status'])
print(json.dumps(outcomes))
`));
	assert.deepEqual(terminalOutcomes, ["succeeded", "succeeded", "cancelled"]);
	assert.equal(inside(`from pathlib import Path; print(Path(${JSON.stringify(second.remote + "/download")}).exists())`), "False");
	inside(`from pathlib import Path; Path(${JSON.stringify(supervisor)}).unlink()`);
	const beforeResult = calls().length;
	writeFileSync(join(root, "drop-result-ack"), "");
	await assert.rejects(() => backend.download(second.binding, second.jobId, result, signal, () => {}), /Colab CLI operation failed/);
	assert.deepEqual(calls().slice(beforeResult).map(call => [call.op, call.cacheMiss]), [["result", true], ["install", false], ["result", false]],
		"the first full retrieval reinstalls the verified cache and starts preparation through the production dispatch");
	assert.equal((await backend.cancel(second.binding, second.jobId, signal)).status, "succeeded", "a late cancellation preserves the completed job");
	writeFileSync(join(root, "drop-download"), "00000001.bin");
	await assert.rejects(() => backend.download(second.binding, second.jobId, result, signal, () => {}), /Colab CLI operation failed/);
	const failedDownloads = counts("download");
	await backend.download(second.binding, second.jobId, result, signal, () => {});
	assert.equal(counts("download") - failedDownloads, 1, "a verified local chunk is not downloaded again");
	assert.deepEqual(readFileSync(join(result, "fields.bin")), second.payload);
	const completeDownloads = counts("download");
	await backend.download(second.binding, second.jobId, result, signal, () => {});
	assert.equal(counts("download"), completeDownloads, "complete verified result is reused offline");
	assert.equal(inside(`from pathlib import Path; print(Path(${JSON.stringify(second.remote + "/input/solver-started")}).read_text())`), solverPid,
		"recovery must never start another solver");
	const damaged = makeJob();
	await backend.upload(damaged.binding, damaged.pkg, signal, () => {});
	await backend.submit(damaged.binding, signal);
	await waitState(damaged, "succeeded");
	inside(`from pathlib import Path
p=Path(${JSON.stringify(damaged.remote + "/input/return/fields.bin")})
with p.open('r+b') as out:
    byte=out.read(1)
    out.seek(0)
    out.write(bytes([byte[0] ^ 1]))
`);
	const brokenResult = join(root, "corrupt-return");
	const beforeDamage = counts("download");
	await assert.rejects(() => backend.download(damaged.binding, damaged.jobId, brokenResult, signal, () => {}), /failed its manifest, size or SHA-256 check/);
	assert.equal(counts("download"), beforeDamage);
	assert.equal((await backend.query(damaged.binding, damaged.jobId, signal))?.status, "succeeded", "transfer corruption cannot rewrite the solver result");
	assert.equal(inside(`from pathlib import Path; print(Path(${JSON.stringify(damaged.remote + "/download")}).exists())`), "False");
	inside(`from pathlib import Path
import tempfile
job=Path(${JSON.stringify(damaged.remote)})
(job / 'input' / 'return' / 'fields.bin').write_bytes((job / 'input' / 'case' / 'mesh').read_bytes())
stage = Path(tempfile.mkdtemp(dir=job, prefix='.return-'))
(stage / '00000000.bin').write_bytes(b'interrupted splitter stage')
`);
	await backend.download(damaged.binding, damaged.jobId, brokenResult, signal, () => {});
	assert.deepEqual(readFileSync(join(brokenResult, "fields.bin")), damaged.payload);
	assert.equal(inside(`from pathlib import Path; print(len(list(Path(${JSON.stringify(damaged.remote)}).glob('.return-*'))))`), "0");
	console.log("Colab first full return passed missing cache, bounded preparation, lost preparation reply, multi-chunk resume, corrupted content and late cancellation coverage.");

	writeFileSync(join(result, "fields.bin"), "tampered");
	await backend.download(second.binding, second.jobId, result, signal, () => {});
	assert.deepEqual(readFileSync(join(result, "fields.bin")), second.payload);
	const quarantine = readdirSync(root).find(entry => entry.startsWith("verified-return.rejected-"));
	assert.ok(quarantine);
	assert.equal(readFileSync(join(root, quarantine, "fields.bin"), "utf8"), "tampered");
	const layoutPath = join(root, "verified-return.chunks-" + second.jobId, "layout.json");
	writeFileSync(layoutPath, "malformed");
	await backend.download(second.binding, second.jobId, result, signal, () => {});
	assert.deepEqual(readFileSync(join(result, "fields.bin")), second.payload);
	const checkpointQuarantine = readdirSync(join(root, "verified-return.chunks-" + second.jobId)).find(entry => entry.startsWith("layout.json.rejected-"));
	assert.ok(checkpointQuarantine);
	const checkpoint = JSON.parse(readFileSync(layoutPath, "utf8"));
	writeFileSync(layoutPath, JSON.stringify({ ...checkpoint, job: { ...checkpoint.job, id: randomUUID() } }));
	await assert.rejects(() => backend.download(second.binding, second.jobId, result, signal, () => {}), /different job/);

	const unsent = makeJob();
	assert.equal(await backend.cancelUnconfirmed!(unsent.binding, signal), undefined, "an absent remote binding cannot be reported as cancelled");
	await backend.upload(unsent.binding, unsent.pkg, signal, () => {});
	assert.equal((await backend.cancelUnconfirmed!(unsent.binding, signal))?.status, "cancelled");
	assert.equal((await backend.submit(unsent.binding, signal)).status, "cancelled", "the cancellation claim blocks delayed submission");
	assert.equal((await backend.resumeSubmission!(unsent.binding, signal))?.status, "cancelled", "the cancellation claim blocks same-ID recovery");
	assert.equal(inside(`from pathlib import Path; print(Path(${JSON.stringify(unsent.remote + "/input/solver-started")}).exists())`), "False");

	const legacy = makeJob(true);
	await backend.upload(legacy.binding, legacy.pkg, signal, () => {});
	const legacySource = remoteJob + "\n# Previous supervisor build\n";
	const legacyWire = { id: legacy.jobId, exportId: legacy.binding.exportId, inputFingerprint: legacy.binding.inputFingerprint,
		destinationIdentity: destination, cores: 1, memoryGiB: 0.1, wallSeconds: 60 };
	const legacyRequest = JSON.stringify({ op: "submit", job: legacyWire });
	const legacyDirectory = supervisorDirectory.replace("-v1-", "-v0-");
	inside(`import json
from pathlib import Path
scope = {'__name__': 'legacy_rpc'}
source = ${JSON.stringify(legacySource)}
previous = Path(${JSON.stringify(legacyDirectory)})
previous.mkdir(mode=0o700)
(previous / ${JSON.stringify(sha(legacySource) + ".py")}).write_text(source)
exec(compile(source, '<legacy-colab>', 'exec'), scope)
scope['rpc'](json.loads(${JSON.stringify(legacyRequest)}), source)
Path(${JSON.stringify(supervisor)}).unlink()
`);
	await waitState(legacy, "running");
	assert.equal((await backend.query(legacy.binding, undefined, signal))?.id, legacy.jobId, "upgrade reuses the original job ID");
	assert.equal(inside(`import hashlib; from pathlib import Path; print(hashlib.sha256(Path(${JSON.stringify(legacy.remote + "/supervise.py")}).read_bytes()).hexdigest())`),
		sha(legacySource), "upgrading the cache does not replace a running worker's supervisor");
	await backend.cancel(legacy.binding, legacy.jobId, signal);
	await waitState(legacy, "cancelled");

	const late = makeJob(true);
	await backend.upload(late.binding, late.pkg, signal, () => {});
	await backend.submit(late.binding, signal);
	await waitState(late, "running");
	await waitState(late, "timed-out", 75_000);
	console.log("Colab transport passed replacement checks, upload resume, queue, cancellation cleanup and delayed submit blocking, authorized same-ID recovery and deduplicated submit, download verification and local corruption recovery, usage sanitization, and wall-clock timeout.");
	// Exercise the actual detached trial supervisor and verified transfer path with deterministic OpenFOAM command fixtures.
	docker(["update", "--cpus=2.5", name]);
	const mpiBackend = await connectColabCloudBackend({ cliPath: executable, session: "thermal" }, signal);
	inside(`from pathlib import Path; Path(${JSON.stringify(supervisor)}).unlink()`);
	const transfersBeforeCapacity = counts("upload") + counts("download");
	const capacity = await mpiBackend.mpiCapacity!(signal);
	assert.equal(counts("upload") + counts("download"), transfersBeforeCapacity);
	assert.equal(inside(`from pathlib import Path; print(Path(${JSON.stringify(supervisor)}).exists())`),
		"False", "automatic recommendation must not populate the supervisor cache");
	assert.equal(capacity.destinationIdentity, destination);
	assert.equal(capacity.cores, 2);
	assert.equal(capacity.cpuQuotaCores, 2.5);
	assert.ok(capacity.memoryAvailableGiB > 0.1 && capacity.memoryAvailableGiB < 0.75);
	assert.ok(capacity.diskFreeBytes > 0);
	const mpiFormal = makeJob(false, 2);
	await mpiBackend.upload(mpiFormal.binding, mpiFormal.pkg, signal, () => {});
	await mpiBackend.submit(mpiFormal.binding, signal);
	await waitState(mpiFormal, "succeeded");
	inside(String.raw`
from pathlib import Path
programs = {
    'chtMultiRegionSimpleFoam': r"""#!/usr/bin/env python3
import re, sys, time
from pathlib import Path
if '-help' in sys.argv:
    print('Using: OpenFOAM-v2512 (openfoam.com)')
else:
    args = sys.argv[1:]
    assert sorted(args) in (['-noFunctionObjects'], ['-noFunctionObjects','-parallel'])
    assert Path('constant/alpha/polyMesh/points').read_text() == 'original topology'
    assert Path('0/alpha/T').read_text() == 'initial field'
    assert ('-parallel' in args) == Path('processor1').is_dir()
    control = Path('system/controlDict').read_text()
    assert re.search(r'^startFrom +startTime;', control, re.M)
    assert re.search(r'^runTimeModifiable +false;', control, re.M)
    iterations = int(re.search(r'^endTime +(\d+);', control, re.M)[1])
    assert int(re.search(r'^writeInterval +(\d+);', control, re.M)[1]) == iterations + 1
    Path('0/alpha/T').write_text('trial-only mutation')
    print('trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).')
    for iteration in range(1, iterations + (0 if Path('0/early-exit').exists() else 1)):
        print('Time = ' + str(iteration))
    time.sleep(0.12)
    print('End')
""",
    'decomposePar': """#!/usr/bin/env python3
from pathlib import Path
import sys
assert sys.argv[1:] == ['-allRegions', '-force', '-time', '0']
for path in [Path('system/decomposeParDict'), Path('system/alpha/decomposeParDict')]:
    assert 'numberOfSubdomains 2;' in path.read_text()
Path('processor1').mkdir()
""",
    'mpirun': '#!/bin/sh\n[ "$1" = "-np" ] && [ "$2" = "2" ] || exit 3\n[ "$OMPI_MCA_hwloc_base_use_hwthreads_as_cpus" = "1" ] || exit 4\nshift 2\nexec "$@"\n',
    'blockMesh': '#!/bin/sh\nexit 99\n',
    'checkMesh': '#!/bin/sh\nexit 99\n',
}
for command, source in programs.items():
    path = Path('/usr/local/bin') / command
    path.write_text(source)
    path.chmod(0o755)
`);
	function makeMpiTrial(earlyExit: boolean) {
		const jobId = randomUUID(), exportId = randomUUID(), pkg = join(root, jobId);
		const trial = { taskId: "mpi-task", attemptId: randomUUID(), setupFingerprint: "1".repeat(64), meshSha256: "2".repeat(64),
			inputsSha256: "3".repeat(64), cells: 240, ranks: [1, 2], iterations: 4 };
		const regions = [{ name: "alpha", cells: 240 }];
		const source: Record<string, string> = {
			"case/.thermal/case.json": JSON.stringify({ spec: { physics: { time: { kind: "steady" } } } }),
			"case/.thermal/mesh.json": JSON.stringify({ cells: 240, regions, checkMeshPassed: true, problems: [],
				quality: { mode: "strict", passed: true, exitCode: 0 } }),
			"case/constant/alpha/polyMesh/points": "original topology",
			"case/0/alpha/T": "initial field",
			"case/system/controlDict": "startFrom latestTime;\nstartTime 0;\nstopAt endTime;\nendTime 1000;\ndeltaT 1;\nrunTimeModifiable true;\nwriteControl timeStep;\nwriteInterval 1000;\n",
			"case/system/decomposeParDict": "numberOfSubdomains 1;",
			"case/system/alpha/decomposeParDict": "numberOfSubdomains 1;",
		};
		if (earlyExit) source["case/0/early-exit"] = "";
		const files = Object.entries(source).map(([path, value]) => {
			mkdirSync(join(pkg, path, ".."), { recursive: true });
			writeFileSync(join(pkg, path), value);
			return { path, bytes: Buffer.byteLength(value), sha256: sha(value), executable: false };
		});
		const hashed = { identity: { task: trial.taskId, attempt: trial.attemptId, fingerprint: trial.setupFingerprint,
			meshHash: trial.meshSha256, inputsHash: trial.inputsSha256 }, files, stopPolicy: { kind: "thermal-steady-strict-v1" } };
		const inputFingerprint = sha(stable(hashed));
		writeFileSync(join(pkg, "input-manifest.json"), JSON.stringify({ ...hashed, handoffId: exportId, format: "thermal-cloud-input-v1", inputFingerprint,
			openfoam: "OpenCFD-v2512", solver: "chtMultiRegionSimpleFoam", regions }));
		const binding: CloudJobBinding = {
			jobId, exportId, inputFingerprint, destinationIdentity: destination, mode: "mpi-trial", trial,
			request: { kind: "mpi-trial", targetId: mpiBackend.target.id, attemptId: trial.attemptId, ranks: trial.ranks,
				iterations: trial.iterations, cores: 2, memoryGiB: 0.45, wallMinutes: 1 },
		};
		return { binding, pkg, jobId, payload: Buffer.alloc(0), capacity, remote: `/content/thermal-sim-cloud-v1-${destination}/${jobId}` };
	}
	const mpi = makeMpiTrial(false);
	await mpiBackend.upload(mpi.binding, mpi.pkg, signal, () => {});
	await mpiBackend.submit(mpi.binding, signal);
	await waitState(mpi, "succeeded");
	const trialReceipt = JSON.parse(await mpiBackend.downloadMpiTrial!(mpi.binding, mpi.jobId, signal)) as CloudMpiTrialReceipt;
	assert.deepEqual(trialReceipt.groups.map(row => [row.ranks, row.iterations]), [[1, 4], [2, 4]]);
	assert.equal(trialReceipt.groups[0].decompositionMs, 0);
	assert.ok(trialReceipt.groups[1].decompositionMs > 0);
	assert.ok(trialReceipt.groups.every(row => row.rssSamples > 0 && row.workCaseAllocatedBytes! > 0));
	assert.deepEqual(trialReceipt.trial, mpi.binding.trial);
	assert.equal(trialReceipt.inputFingerprint, mpi.binding.inputFingerprint);
	const trialRoot = JSON.stringify(mpi.remote);
	assert.equal(inside(`from pathlib import Path; p=Path(${trialRoot}); print((p/'input/case/0/alpha/T').read_text(), (p/'input/return').exists(), (p/'temperature-preview.json').exists())`),
		"initial field False False");
	const trialWire = { id: mpi.jobId, exportId: mpi.binding.exportId, inputFingerprint: mpi.binding.inputFingerprint, destinationIdentity: destination,
		cores: 2, memoryGiB: 0.45, wallSeconds: 60, mode: "mpi-trial" as const, trial: mpi.binding.trial };
	const cli = new ColabCli({ cliPath: executable, session: "thermal" });
	for (const op of ["preview", "result"] as const)
		await assert.rejects(() => rpc(cli, op, signal, trialWire), /could not complete/);

	const early = makeMpiTrial(true);
	await mpiBackend.upload(early.binding, early.pkg, signal, () => {});
	await mpiBackend.submit(early.binding, signal);
	await waitState(early, "failed");
	assert.equal((await mpiBackend.query(early.binding, early.jobId, signal))?.diagnostic, "mpi-trial-iterations");
	await assert.rejects(() => mpiBackend.downloadMpiTrial!(early.binding, early.jobId, signal), /has not published/);
	console.log("Colab MPI supervisor used effective fractional quota, copied identical accepted inputs, ran exact serial and parallel iterations, rejected early exits and published only its bounded receipt.");

} finally {
	try { docker(["rm", "-f", name]); } finally { rmSync(root, { recursive: true, force: true }); }
}
