import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha, stable } from "../../../engine/export/snapshot.ts";
import { CloudJobBackendIssue } from "../simulation-workflow/cloud-job-backend.ts";
import { cachedSupervisorSource, type WireJob } from "./colab-supervisor.ts";
import { digestBuffer, partName, type TransferLayout } from "./transfer.ts";

export type ColabDownloadExperiment = "ssh-stream";

export interface ColabStreamRequest {
	job: WireJob;
	layout: TransferLayout;
	missing: number[];
	cache: string;
}

// The only SSH operation reads the existing job's verified transfer layout and parts.
const remoteResultStream = cachedSupervisorSource + String.raw`
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

def stream_result(request):
    contract = request['job']
    boot = _supervisor_boot()
    if boot != contract['destinationIdentity']:
        raise SystemExit(70)
    try:
        directory_fd = _supervisor_dir(boot)
    except FileNotFoundError:
        raise SystemExit(78)
    try:
        source = _supervisor_read(directory_fd)
    finally:
        os.close(directory_fd)
    if source is None:
        raise SystemExit(78)
    scope = {'__name__': 'thermal_colab_stream'}
    exec(compile(source, '<thermal-colab-supervisor>', 'exec'), scope)
    layout = scope['operation']({'op': 'result', 'job': contract}, None)
    scope['check_layout'](layout)
    encoded = json.dumps(layout, sort_keys=True, separators=(',', ':')).encode()
    if hashlib.sha256(encoded).hexdigest() != request['layoutSha256']:
        raise ValueError('wrong-layout')
    parts = layout['chunks']
    indices = request['missing']
    if (not isinstance(indices, list) or not indices or any(type(i) is not int or not 0 <= i < len(parts) for i in indices)
            or indices != sorted(set(indices))):
        raise ValueError('wrong-parts')
    folder = Path('/content') / ('thermal-sim-cloud-v1-' + boot) / contract['id'] / 'download'
    directory_fd = os.open(scope['directory'](folder), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for index in indices:
            part = parts[index]
            descriptor = os.open(scope['part_name'](index), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
            with os.fdopen(descriptor, 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != part['bytes']:
                    raise ValueError('unsafe-part')
                data = stream.read(part['bytes'] + 1)
            if len(data) != part['bytes'] or hashlib.sha256(data).hexdigest() != part['sha256']:
                raise ValueError('wrong-part')
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
    finally:
        os.close(directory_fd)

try:
    stream_result(json.loads(sys.argv[1]))
except BrokenPipeError:
    os._exit(1)
except Exception:
    raise SystemExit(71)
`;

async function saveChunk(cache: string, index: number, chunk: Buffer, signal: AbortSignal): Promise<void> {
	const path = join(cache, partName(index));
	const stage = path + ".stream-" + randomUUID();
	try {
		await writeFile(stage, chunk, { flag: "wx", mode: 0o600, signal });
		signal.throwIfAborted();
		await rename(stage, path);
	} finally { await rm(stage, { force: true }); }
}

/** Return false only when no payload was received and command mode failed to start. */
export async function runColabResultStream(path: string, session: string, request: ColabStreamRequest,
	signal: AbortSignal, onChunk: (index: number) => void): Promise<boolean> {
	signal.throwIfAborted();
	const { job, layout, missing, cache } = request;
	const args = ["ssh", "-s", session, "--", "python3", "-I", "-c", remoteResultStream,
		JSON.stringify({ job, layoutSha256: sha(stable(layout)), missing })];
	const group = process.platform !== "win32";
	const child = spawn(path, args, { shell: false, detached: group, stdio: ["ignore", "pipe", "ignore"] });
	let closed = false, spawnFailed = false, timeout = false, kill: NodeJS.Timeout | undefined;
	const exit = new Promise<number | null>(resolve => {
		child.once("error", () => { spawnFailed = true; });
		child.once("close", code => { closed = true; resolve(code); });
	});
	function sendSignal(kind: NodeJS.Signals): void {
		if (!child.pid) return;
		try { group ? process.kill(-child.pid, kind) : child.kill(kind); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
	}
	function stop(): void {
		if (closed || kill) return;
		sendSignal("SIGTERM");
		kill = setTimeout(() => sendSignal("SIGKILL"), 1000);
		kill.unref();
	}
	const timer = setTimeout(() => { timeout = true; stop(); }, 90_000);
	timer.unref();
	signal.addEventListener("abort", stop, { once: true });
	if (signal.aborted) stop();
	let part = 0, used = 0, received = false;
	let block: Buffer | undefined;
	try {
		for await (const data of child.stdout) {
			signal.throwIfAborted();
			timer.refresh();
			received = true;
			const bytes = data as Buffer;
			for (let offset = 0; offset < bytes.length;) {
				const index = missing[part], expected = layout.chunks[index];
				if (!expected) throw new Error("The Colab SSH stream contained unexpected trailing bytes.");
				block ??= Buffer.allocUnsafe(expected.bytes);
				const count = Math.min(block.length - used, bytes.length - offset);
				bytes.copy(block, used, offset, offset + count);
				offset += count;
				used += count;
				if (used !== block.length) continue;
				if (digestBuffer(block) !== expected.sha256) throw new Error("A Colab SSH stream chunk failed the SHA-256 check.");
				if (++part < missing.length) {
					await saveChunk(cache, index, block, signal);
					onChunk(index);
					block = undefined;
					used = 0;
				}
			}
		}
		const code = await exit;
		signal.throwIfAborted();
		if (timeout) throw new Error("The Colab SSH stream stopped responding. Reconnect the same job to continue.");
		if (code === 70) throw new CloudJobBackendIssue("This named session now points to a different Colab runtime. Recover the original live runtime to resume this job.");
		if (code === 71) throw new CloudJobBackendIssue("The Colab runtime could not verify the bound SSH result or its transfer files.");
		if (!received && (spawnFailed || code !== 0)) return false;
		if (code !== 0 || part !== missing.length || !block) throw new Error("The Colab SSH stream ended before completing the verified transfer.");
		// Require successful SSH exit before committing the last part, even when all bytes arrived.
		const last = missing[missing.length - 1];
		await saveChunk(cache, last, block, signal);
		onChunk(last);
		return true;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		stop();
		await exit;
		if (kill) clearTimeout(kill);
	}
}
