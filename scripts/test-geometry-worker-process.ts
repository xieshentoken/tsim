/** Real isolated Python processes exercise the CAD invocation protocol, without a CAD kernel or solver. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PROBE_LIMITS } from "../src/engine/cad/diagnostics.ts";
import { validateReconstructionJob } from "../src/engine/cad/reconstruction.ts";
import { GeometryWorker, geometryEvidenceOutputLimit, reconstructionTimeoutMs } from "../src/engine/cad/worker.ts";
import { GeometryWorkerError, runGeometryWorker, type GeometryProgress, type WorkerRunOptions } from "../src/engine/cad/worker-process.ts";

const cadScripts = join(import.meta.dirname, "../src/engine/cad");
const root = mkdtempSync(join(tmpdir(), "thermal-worker-boundary-"));
const assets = join(root, "worker's fixture files"); mkdirSync(assets);
const script = join(assets, "fake worker's.py"), envScript = join(assets, "python env.sh"), marker = join(root, "started.jsonl");
writeFileSync(envScript, "export GMSH_PYTHON=python3\n");
writeFileSync(script, `import json, os, signal, sys, time
from pathlib import Path
command, job_file = sys.argv[1:]
job = json.loads(Path(job_file).read_text())
out = Path(job['out'])
mode = job.get('mode', os.environ.get('THERMAL_TEST_WORKER_MODE', 'success'))
event = {'pid': os.getpid(), 'requestId': job['requestId'], 'out': str(out), 'jobFile': job_file, 'mode': mode}
fd = os.open(job.get('marker') or os.environ['THERMAL_TEST_WORKER_MARKER'], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
os.write(fd, (json.dumps(event) + '\\n').encode()); os.close(fd)
def emit():
    print('unrelated stdout', flush=True)
    print('THERMAL_GEOMETRY_PROGRESS not-json', flush=True)
    print('THERMAL_GEOMETRY_PROGRESS ' + json.dumps({'phase': 'step-read', 'elapsedMs': 1, 'details': {'completed': 0}}), flush=True)
    line = 'THERMAL_GEOMETRY_PROGRESS ' + json.dumps({'phase': 'section-pair', 'elapsedMs': 37, 'details': {'pair': [2, 5], 'completed': 4, 'total': 10}}) + '\\n'
    split = len(line) // 2
    sys.stdout.write(line[:split]); sys.stdout.flush(); time.sleep(0.01)
    sys.stdout.write(line[split:]); sys.stdout.flush()
    print('THERMAL_GEOMETRY_PROGRESS ' + json.dumps({'phase': 'stderr-is-not-progress', 'elapsedMs': 999}), file=sys.stderr, flush=True)
if mode in ['timeout', 'cancel', 'ignore-term']:
    if mode == 'ignore-term':
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    emit()
    time.sleep(30)
    sys.exit(99)
if mode == 'resource':
    sys.path.insert(0, job['cadScripts'])
    from geometry_memory import watch_memory
    with watch_memory(64 * 1024 * 1024, operation=job['operation']):
        memory = bytearray(96 * 1024 * 1024)
        for index in range(0, len(memory), 4096):
            memory[index] = 1
        time.sleep(30)
    sys.exit(99)
if mode == 'no-output':
    sys.exit(0)
if mode == 'malformed':
    out.write_text('{"ok":')
    sys.exit(0)
if mode == 'foreign-id':
    out.write_text(json.dumps({'requestId': 'foreign-request-id', 'ok': True, 'result': {'value': 'foreign'}}))
    sys.exit(0)
if mode == 'missing-result':
    out.write_text(json.dumps({'requestId': job['requestId'], 'ok': True}))
    sys.exit(0)
if mode == 'worker-error':
    out.write_text(json.dumps({'requestId': job['requestId'], 'ok': False, 'error': 'Unknown OpenCASCADE entity of dimension 3 with tag 3', 'failure': {'phase': 'occ-volume', 'dimension': 3, 'tag': 3}}))
    sys.exit(0)
result = {'value': job.get('value'), 'requestId': job['requestId'], 'pid': os.getpid(), 'out': str(out), 'jobFile': job_file, 'cacheDir': job.get('cacheDir')}
payload = {'requestId': job['requestId'], 'ok': True, 'result': result}
if 'outputBytes' in job:
    result['padding'] = ''
    baseline = json.dumps(payload, separators=(',', ':'))
    result['padding'] = 'x' * (job['outputBytes'] - len(baseline.encode()))
time.sleep(job.get('delay', 0))
out.write_text(json.dumps(payload, separators=(',', ':')))
if mode == 'success-nonzero':
    print('fixture exit failure after writing success', file=sys.stderr, flush=True)
    sys.exit(7)
`);

type Success = { value: unknown; requestId: string; pid: number; out: string; jobFile: string; cacheDir: string; padding?: string };
const maxOutputBytes = PROBE_LIMITS.maxOutputBytes;
assert.equal(maxOutputBytes, 2 * 1024 * 1024);
function run(job: Record<string, unknown>, workDir = join(root, "shared work directory"), options: WorkerRunOptions = {}, budget = 4000, command = "probe") {
	return runGeometryWorker<Success>({ envScript, script, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, command, job: { ...job, marker }, workDir, phase: "measuring fixture sections", budget, options, maxOutputBytes: geometryEvidenceOutputLimit(command) });
}
function started(): Array<{ pid: number; requestId: string; out: string; jobFile: string; mode: string }> {
	return existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}
async function failure(promise: Promise<unknown>, code: GeometryWorkerError["code"]): Promise<GeometryWorkerError> {
	try { await promise; assert.fail(`Expected ${code} failure`); }
	catch (error) { assert.ok(error instanceof GeometryWorkerError, String(error)); assert.equal(error.code, code); return error; }
}
function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}
type WorkerReconstructionJob = Parameters<GeometryWorker["repairReconstruction"]>[0];
function naturalJob(sizeBytes: number, assemblyBodyCount: number, boundaries: [number, number][], rayCount: number): WorkerReconstructionJob {
	const cadValidityEvidenceId = randomUUID(), geometryProbeEvidenceId = randomUUID();
	const source = { sha256: "b".repeat(64), sizeBytes, coordinateUnit: "mm" as const, lengthUnit: "mm" };
	const bodyIndices = boundaries.map((_, index) => index);
	const coverage = { complete: false, reasons: ["unattributed-native-failure"] };
	const cadValidityEvidence: WorkerReconstructionJob["cadValidityEvidence"] = {
		schemaVersion: 1, analysisVersion: 1, evidenceId: cadValidityEvidenceId, source, lengthUnit: "mm",
		reference: "xde-occurrence-face-edge-1-based", kernelVersion: "process-contract-fixture", coverageScope: "selected-bodies",
		coverage, assemblyBodyCount, bodies: boundaries.map(([faceCount, edgeCount], bodyIndex) => ({
			bodyIndex, name: `part${bodyIndex}`, instancePath: [`part${bodyIndex}`], identity: "geometry", signedVolumeMm3: 1,
			standard: true, exact: false, nativeStatusCodesAvailable: false, faceCount, edgeCount,
			failedFacesObserved: 1, relationsScanned: 0, coverage, policy: { status: "requires_reconstruction", reason: "fixture" }, faces: [],
		})),
	};
	const geometryProbeEvidence: WorkerReconstructionJob["geometryProbeEvidence"] = {
		schemaVersion: 1, evidenceId: geometryProbeEvidenceId, source, measuredAt: "2026-01-01T00:00:00.000Z", durationMs: 10,
		totals: { bodies: assemblyBodyCount, volumeMm3: assemblyBodyCount }, sections: [], limitations: [],
		limits: { ...PROBE_LIMITS, bodiesTruncated: assemblyBodyCount > bodyIndices.length },
		bodies: boundaries.map(([faceCount], index) => ({ index, cadName: `part${index}`, minMm: [0, 0, 0], maxMm: [1, 1, 1],
			bboxMinExtentMm: 1, volumeMm3: 1, surfaceMm2: 6, faceCount, boundaryShellCount: 1 })),
	};
	const hash = (record: object) => createHash("sha256").update(JSON.stringify(record)).digest("hex");
	const job: WorkerReconstructionJob = {
		file: join(root, "source.step"), candidateStep: join(root, "candidate.step"), sourceSha256: source.sha256,
		bodyIndices, cadValidityEvidenceId, geometryProbeEvidenceId, cadValidityEvidence, geometryProbeEvidence,
		evidenceHashes: { validity: hash(cadValidityEvidence), probe: hash(geometryProbeEvidence) },
		protection: { naturalInterfaces: [{ bodyIndices: [0, 1], retainedFaceIndices: [1], trimmedFaceIndices: [1],
			charts: [{ axis: "x", rayBodyIndices: [0, 1], rays: Array.from({ length: rayCount }, (_, rayIndex) => ({
				pointMm: [0, rayIndex / rayCount, 0], halfLengthMm: .01, sign: "overlap",
				sourceCrossingsMm: [.001, -.001], sourceFaceIndices: [[1], [1]],
			})) }],
		}] },
	};
	validateReconstructionJob(job);
	return job;
}
const originalFetch = globalThis.fetch;
let network = 0;
globalThis.fetch = async () => { network++; throw new Error("No network is permitted in worker-boundary tests."); };
try {
	const savedTimeout = process.env.THERMAL_WORKER_TIMEOUT_MIN;
	try {
		delete process.env.THERMAL_WORKER_TIMEOUT_MIN;
		const source = { sha256: "a".repeat(64), sizeBytes: 2000, lengthUnit: "mm" as const };
		const small = { bodyIndices: [0], cadValidityEvidence: {
			source, assemblyBodyCount: 3, bodies: [{ bodyIndex: 0, faceCount: 6, edgeCount: 12 }],
		} };
		const large = { bodyIndices: [38, 46, 219, 242], cadValidityEvidence: {
			source: { ...source, sizeBytes: 233_374_930 }, assemblyBodyCount: 252,
			bodies: [
				{ bodyIndex: 38, faceCount: 983, edgeCount: 2598 },
				{ bodyIndex: 46, faceCount: 396, edgeCount: 958 },
				{ bodyIndex: 219, faceCount: 485, edgeCount: 1283 },
				{ bodyIndex: 242, faceCount: 35, edgeCount: 78 },
			],
		} };
		assert.equal(reconstructionTimeoutMs(small), 900_000);
		assert.ok(reconstructionTimeoutMs(large) > 1_800_000 && reconstructionTimeoutMs(large) < 3_600_000);
		assert.equal(reconstructionTimeoutMs(large, 700), 700);
		assert.equal(reconstructionTimeoutMs(large, 4_000_000), 3_600_000);

		const smallNatural = naturalJob(2_000, 3, [[6, 12], [6, 12]], 2);
		assert.equal(reconstructionTimeoutMs(smallNatural), 900_000);
		assert.equal(reconstructionTimeoutMs(smallNatural, 4_000_000), 3_600_000);
		const largeNatural = naturalJob(233_000_000, 252, [[983, 2598], [396, 958]], 1700);
		const largePostcutMs = reconstructionTimeoutMs(largeNatural);
		assert.ok(largePostcutMs > 3 * 3_600_000 && largePostcutMs < 4 * 3_600_000);
		assert.equal(reconstructionTimeoutMs({ ...largeNatural, protection: undefined }, 4_000_000), 3_600_000);
		const explicitWindow = { ...largeNatural, protection: { overlapWindows: [{
			bodyIndices: [0, 1] as [number, number], axis: "x" as const,
			boundsMm: { min: [-1, -1, -1] as [number, number, number], max: [1, 1, 1] as [number, number, number] },
			rays: [{ pointMm: [0, 0, 0] as [number, number, number], halfLengthMm: .01 }],
			minPenetrationMm: .001, maxPenetrationMm: .002,
		}] } };
		validateReconstructionJob(explicitWindow);
		assert.equal(reconstructionTimeoutMs(explicitWindow, 4_000_000), 3_600_000);
		for (const probe of [
			{ ...largeNatural.geometryProbeEvidence, evidenceId: randomUUID() },
			{ ...largeNatural.geometryProbeEvidence, source: { ...largeNatural.geometryProbeEvidence.source, sha256: "c".repeat(64) } },
			{ ...largeNatural.geometryProbeEvidence, bodies: largeNatural.geometryProbeEvidence.bodies.slice(0, 1) },
		]) assert.equal(reconstructionTimeoutMs({ ...largeNatural, geometryProbeEvidence: probe }), 3_600_000);
		const cappedNatural = naturalJob(233_000_000, 252, [[1983, 5598], [896, 1958]], 1700);
		assert.equal(reconstructionTimeoutMs(cappedNatural), 14_400_000);
		assert.equal(reconstructionTimeoutMs(cappedNatural, 20_000_000), 14_400_000);
		assert.equal(reconstructionTimeoutMs(largeNatural, 700), 700);

		const worker = new GeometryWorker(envScript, { script, env: { ...process.env, THERMAL_TEST_WORKER_MARKER: marker,
			THERMAL_TEST_WORKER_MODE: "timeout" } });
		const reconstructionWork = join(root, "postcut worker");
		const stopped = await failure(worker.repairReconstruction(largeNatural, reconstructionWork, { timeoutMs: 700 }), "timeout");
		assert.equal(stopped.command, "repairReconstruction");
		assert.equal(stopped.details.budgetMs, 700);
		const controller = new AbortController();
		const aborted = await failure(worker.repairReconstruction(largeNatural, reconstructionWork, {
			signal: controller.signal, onProgress: event => { if (event.phase === "section-pair") controller.abort(); },
		}), "aborted");
		assert.equal(aborted.command, "repairReconstruction");
		assert.equal(aborted.details.budgetMs, largePostcutMs);
		assert.equal(aborted.phase, "section-pair");
		assert.equal(existsSync(largeNatural.candidateStep), false);
		process.env.THERMAL_WORKER_TIMEOUT_MIN = "25";
		assert.equal(reconstructionTimeoutMs(large), 1_500_000);
		assert.equal(reconstructionTimeoutMs(large, 500), 500);
		assert.equal(reconstructionTimeoutMs(largeNatural), 1_500_000);
		assert.equal(reconstructionTimeoutMs(largeNatural, 500), 500);
		process.env.THERMAL_WORKER_TIMEOUT_MIN = "180";
		assert.equal(reconstructionTimeoutMs(large), 3_600_000);
	} finally {
		if (savedTimeout === undefined) delete process.env.THERMAL_WORKER_TIMEOUT_MIN;
		else process.env.THERMAL_WORKER_TIMEOUT_MIN = savedTimeout;
	}
	console.log("ok bound natural post-cut work scales the wall budget while preserving ordinary limits, explicit stops and real process cancellation");
	const shared = join(root, "shared work directory"); mkdirSync(shared);
	const old = join(shared, "probe.out.json");
	writeFileSync(old, JSON.stringify({ ok: true, requestId: "old-root-result", result: { value: "stale" } }));
	const before = readFileSync(old, "utf8");
	const results = await Promise.all([
		run({ value: "slow", delay: 0.18, requestId: "caller-cannot-choose-this", out: old }, shared),
		run({ value: "fast", delay: 0.01 }, shared),
		run({ value: "middle", delay: 0.08 }, shared),
	]);
	assert.deepEqual(results.map(result => result.value), ["slow", "fast", "middle"]);
	assert.equal(new Set(results.map(result => result.requestId)).size, 3);
	assert.equal(new Set(results.map(result => dirname(result.out))).size, 3);
	for (const result of results) {
		assert.notEqual(result.requestId, "caller-cannot-choose-this");
		assert.notEqual(result.out, old); assert.ok(result.out.startsWith(shared));
		assert.equal(result.cacheDir, join(shared, "cad-cache"));
		assert.equal(JSON.parse(readFileSync(result.jobFile, "utf8")).requestId, result.requestId);
	}
	assert.equal(readFileSync(old, "utf8"), before);
	const absent = await failure(run({ mode: "no-output" }, shared), "crash");
	assert.equal(absent.details.exitCode, 0); assert.ok(existsSync(old));
	assert.notEqual(dirname(absent.jobFile), shared, "A previous root output must not be reused when this request produced none.");
	console.log("ok concurrent real Python jobs share a workDir without exchanging results; caller IDs/paths and stale root outputs cannot override request isolation");

	const nonzero = await failure(run({ mode: "success-nonzero" }), "crash");
	assert.equal(nonzero.details.exitCode, 7); assert.match(nonzero.message, /fixture exit failure/);
	const nonzeroJob = JSON.parse(readFileSync(nonzero.jobFile, "utf8"));
	assert.equal(JSON.parse(readFileSync(nonzeroJob.out, "utf8")).ok, true, "Even an otherwise valid success file is rejected after a nonzero exit.");
	await failure(run({ mode: "foreign-id" }), "invalid-output");
	await failure(run({ mode: "malformed" }), "invalid-output");
	await failure(run({ mode: "missing-result" }), "invalid-output");
	const workerError = await failure(run({ mode: "worker-error" }), "worker-error");
	assert.match(workerError.message, /Unknown OpenCASCADE entity/);
	assert.equal(workerError.details.dimension, 3); assert.equal(workerError.details.tag, 3);
	console.log("ok nonzero exits, foreign request IDs, malformed/missing results and explicit worker errors reject with attributable job evidence");

	const exact = await run({ outputBytes: maxOutputBytes });
	assert.equal(existsSync(exact.out), true); assert.equal(readFileSync(exact.out).length, maxOutputBytes);
	assert.ok(exact.padding?.length);
	const oversized = await failure(run({ outputBytes: maxOutputBytes + 1 }), "invalid-output");
	assert.match(oversized.message, /2 MiB/);
	console.log("ok the actual 2 MiB evidence boundary accepts exact-size JSON and rejects one byte over the limit");

	const reconstructionLimit = geometryEvidenceOutputLimit("repairReconstruction");
	assert.equal(reconstructionLimit, 8 * 1024 * 1024);
	const fullReport = await run({ outputBytes: reconstructionLimit }, shared, {}, 8000, "repairReconstruction");
	assert.equal(readFileSync(fullReport.out).length, reconstructionLimit);
	const largeReport = await failure(run({ outputBytes: reconstructionLimit! + 1 }, shared, {}, 8000, "repairReconstruction"), "invalid-output");
	assert.match(largeReport.message, /repairReconstruction worker output exceeded its 8 MiB/);

	const progress: GeometryProgress[] = [];
	const timeout = await failure(run({ mode: "timeout" }, shared, { onProgress: event => progress.push(event) }, 700), "timeout");
	assert.deepEqual(progress.map(event => event.phase), ["step-read", "section-pair"]);
	assert.equal(progress.at(-1)!.elapsedMs, 37);
	assert.equal(timeout.phase, "section-pair"); assert.equal(timeout.command, "probe");
	assert.deepEqual(timeout.details.pair, [2, 5]); assert.equal(timeout.details.completed, 4);
	assert.match(timeout.message, /Last phase: section-pair/); assert.match(timeout.message, /"pair":\[2,5\]/);
	assert.ok(existsSync(timeout.jobFile)); assert.equal(timeout.details.budgetMs, 700);
	assert.match(timeout.message, /does not establish a stall, invalid STEP, or an unsuitable mesh size/);
	console.log("ok split stdout progress is parsed, stderr/non-JSON noise is ignored and timeout retains the last phase/pair/job/budget evidence");

	const pre = new AbortController(); pre.abort();
	const untouched = join(root, "pre-aborted-never-created");
	const countBefore = started().length;
	await assert.rejects(run({ mode: "cancel" }, untouched, { signal: pre.signal }), /Stopped before/);
	assert.equal(started().length, countBefore); assert.equal(existsSync(untouched), false);
	const controller = new AbortController();
	const aborted = await failure(run({ mode: "cancel" }, shared, { signal: controller.signal, onProgress: event => { if (event.phase === "section-pair") controller.abort(); } }), "aborted");
	assert.equal(aborted.phase, "section-pair"); assert.deepEqual(aborted.details.pair, [2, 5]);
	assert.ok(started().length > countBefore);
	console.log("ok pre-aborted requests do not create jobs/spawn; cancellation during real progress stops and reaps the worker");

	// Both cancellation and the budget event occur while Python ignores TERM and awaits the five-second KILL grace.
	const abortFirst = new AbortController();
	const abortStarted = Date.now();
	const firstAbort = await failure(run({ mode: "ignore-term" }, shared, { signal: abortFirst.signal, onProgress: event => { if (event.phase === "section-pair") abortFirst.abort(); } }, 1000), "aborted");
	assert.ok(abortFirst.signal.aborted); assert.ok(Date.now() - abortStarted >= 4500, "The Python fixture must survive TERM until KILL, leaving time for the later budget event.");
	assert.equal(firstAbort.phase, "section-pair"); assert.equal(firstAbort.details.budgetMs, 1000);
	assert.deepEqual(firstAbort.details.pair, [2, 5]);
	console.log("ok cancellation remains the first stopping cause when the budget expires during TERM grace");

	const timeoutFirst = new AbortController();
	let lateAbort: ReturnType<typeof setTimeout> | undefined;
	let lateAbortFired = false;
	const timeoutStarted = Date.now();
	try {
		const firstTimeout = await failure(run({ mode: "ignore-term" }, shared, {
			signal: timeoutFirst.signal,
			onProgress: event => {
				if (event.phase === "section-pair") lateAbort = setTimeout(() => { lateAbortFired = true; timeoutFirst.abort(); }, 1500);
			},
		}, 1000), "timeout");
		assert.ok(lateAbortFired && timeoutFirst.signal.aborted, "A later abort must actually occur before the ignored-TERM process exits.");
		assert.ok(Date.now() - timeoutStarted >= 5500, "The fixture must reach timeout and wait for the KILL grace.");
		assert.equal(firstTimeout.phase, "section-pair"); assert.equal(firstTimeout.details.budgetMs, 1000);
		assert.deepEqual(firstTimeout.details.pair, [2, 5]);
	} finally { clearTimeout(lateAbort); }
	console.log("ok timeout remains the first stopping cause when cancellation arrives during TERM grace");

	if (process.platform === "darwin" || process.platform === "linux") {
		for (const operation of ["assembly-repair", "strict-mesh"]) {
			const budget = await failure(run({ mode: "resource", cadScripts, operation }), "resource");
			assert.equal(budget.phase, `${operation}-memory-limit`);
			assert.ok(Number(budget.details.residentBytes) > Number(budget.details.maximumBytes));
			const job = JSON.parse(readFileSync(budget.jobFile, "utf8"));
			assert.equal(existsSync(job.out), false);
		}
		console.log("ok real resident-memory watchdog terminates a Python worker during an over-budget operation");
	}
	assert.ok(started().every(event => !alive(event.pid)), "All actual Python worker processes must be gone after completion, timeout or cancellation.");
	assert.ok(readdirSync(shared).some(name => name.startsWith("probe-")));
	assert.equal(network, 0);
	console.log("ok every real Python worker is reaped after completion, timeout/cancellation and stopping-cause races; zero CAD/solver/network calls");
} finally {
	globalThis.fetch = originalFetch;
	rmSync(root, { recursive: true, force: true });
}
