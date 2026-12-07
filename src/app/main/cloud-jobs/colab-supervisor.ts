import { createHash } from "node:crypto";
import type { CloudJobMode, ResidentSource } from "../../../engine/cloud-handoff/resident-contract.ts";
import { CloudJobBackendIssue, CloudJobReturnIssue } from "../simulation-workflow/cloud-job-backend.ts";
import type { ColabCli } from "./colab-cli.ts";
import { remoteJob } from "./remote-job.ts";
import { remoteBootIdentity } from "./remote-runtime.ts";
import type { CloudMpiTrialPlan } from "../../shared/cloud-mpi.ts";
import type { TransferLayout } from "./transfer.ts";

export type WireJob = { id: string; exportId: string; inputFingerprint: string; destinationIdentity: string; cores: number; memoryGiB: number; wallSeconds: number; mode?: CloudJobMode; residentSource?: ResidentSource; trial?: CloudMpiTrialPlan };
type Operation = "probe" | "plan" | "assemble" | "submit" | "resume" | "query" | "cancel" | "cancel-unconfirmed" | "preview" | "result" | "mesh-receipt" | "mpi-receipt";
const PREFIX = "THERMAL_COLAB_V1 ";
const SHA = /^[a-f0-9]{64}$/;
const SUPERVISOR_CACHE_VERSION = 1;
const digest = createHash("sha256").update(remoteJob).digest("hex");
const remoteErrors: Record<string, string> = {
	"openfoam-missing": "Prepare OpenCFD OpenFOAM v2512 on this named runtime using the Cloud Solve notebook's installation cell, then reconnect.",
	"runtime-changed": "This named session now points to a different Colab runtime. Recover the original live runtime to resume this job.",
	"insufficient-cores": "The Colab runtime has fewer CPU cores than approved for this job.",
	"insufficient-memory": "The Colab runtime does not have the memory requested for this job.",
	"insufficient-disk": "The Colab runtime does not have room for this package and solver working files.",
	"wrong-package": "The approved cloud input package differs from the remote job binding.",
	"job-mismatch": "The Colab job does not match the frozen local job binding.",
	"job-missing": "The bound job is missing on the Colab runtime.",
	"upload-incomplete": "The Colab upload is incomplete. Reconnect the same job to resume verified chunks.",
	"retained-mesh-changed": "The approved mesh or receipt is missing or changed on its original runtime.",
	"invalid-mesh-receipt": "The retained mesh evidence is incomplete or exceeds its transfer limit.",
	"invalid-return": "The Colab return package failed its manifest, size or SHA-256 check. The completed remote job is still recorded.",
	"return-split-failed": "Colab could not prepare this job’s full result. Retrieve the same job again to retry preparation.",
	"return-not-ready": "The Colab job has not published a complete return package.",
	"supervisor-cache-invalid": "The Colab job supervisor cache could not be verified or restored. Reconnect the original runtime to check this job.",
};

// Validate the opened file and execute the verified bytes, even if its pathname is replaced.
export const cachedSupervisorSource = String.raw`
import errno
import hashlib
import os
import stat
from pathlib import Path
` + remoteBootIdentity + String.raw`
_supervisor_filename = '${digest}.py'
_supervisor_size = ${Buffer.byteLength(remoteJob)}
_supervisor_boot = boot_identity

def _supervisor_dir(boot, create=False):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open('/content', flags)
    folder = 'thermal-sim-supervisors-v${SUPERVISOR_CACHE_VERSION}-' + boot
    try:
        if create:
            try:
                os.mkdir(folder, mode=0o700, dir_fd=parent)
            except FileExistsError:
                pass
        fd = os.open(folder, flags, dir_fd=parent)
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            os.close(fd)
            raise PermissionError('unsafe supervisor directory')
        return fd
    finally:
        os.close(parent)

def _supervisor_read(folder):
    try:
        fd = os.open(_supervisor_filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except FileNotFoundError:
        return None
    except OSError as problem:
        if problem.errno == errno.ELOOP:
            return None
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size != _supervisor_size:
            return None
        with os.fdopen(fd, 'rb', closefd=False) as source:
            data = source.read(_supervisor_size + 1)
    finally:
        os.close(fd)
    return data if hashlib.sha256(data).hexdigest() == '${digest}' else None
`;

const bootstrap = cachedSupervisorSource + String.raw`
import json

def _supervisor_reply(**response):
    print('THERMAL_COLAB_V1 ' + json.dumps(response, separators=(',', ':')), flush=True)

def _supervisor_for(expected):
    boot = _supervisor_boot()
    if expected is not None and boot != expected:
        _supervisor_reply(ok=False, error='runtime-changed')
        return None
    return boot

def _supervisor_dispatch(expected, request):
    boot = _supervisor_for(expected)
    if boot is None:
        return
    try:
        folder = _supervisor_dir(boot)
    except FileNotFoundError:
        _supervisor_reply(cacheMiss=boot)
        return
    except OSError:
        _supervisor_reply(ok=False, error='supervisor-cache-invalid')
        return
    try:
        source = _supervisor_read(folder)
    except OSError:
        _supervisor_reply(ok=False, error='supervisor-cache-invalid')
        return
    finally:
        os.close(folder)
    if source is None:
        _supervisor_reply(cacheMiss=boot)
        return
    scope = {'__name__': 'thermal_colab_rpc'}
    exec(compile(source, '<thermal-colab>', 'exec'), scope)
    scope['rpc'](request, source.decode('utf-8') if request['op'] in ('submit', 'resume', 'result') else None)
`;

const installSupervisor = String.raw`
def _supervisor_install(expected, source):
    import uuid
    boot = _supervisor_for(expected)
    if boot is None:
        return
    raw = source.encode('utf-8')
    if len(raw) != _supervisor_size or hashlib.sha256(raw).hexdigest() != '${digest}':
        _supervisor_reply(ok=False, error='supervisor-cache-invalid')
        return
    try:
        folder = _supervisor_dir(boot, create=True)
        try:
            if _supervisor_read(folder) is None:
                name = '.pending-' + uuid.uuid4().hex
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
                try:
                    with os.fdopen(fd, 'wb') as stage:
                        stage.write(raw)
                        stage.flush()
                        os.fsync(stage.fileno())
                    os.replace(name, _supervisor_filename, src_dir_fd=folder, dst_dir_fd=folder)
                finally:
                    try:
                        os.unlink(name, dir_fd=folder)
                    except FileNotFoundError:
                        pass
        finally:
            os.close(folder)
    except OSError:
        _supervisor_reply(ok=False, error='supervisor-cache-invalid')
        return
    _supervisor_reply(installed=boot)
`;

interface Response { ok?: unknown; value?: unknown; error?: unknown; cacheMiss?: unknown; installed?: unknown }

async function execute(cli: ColabCli, source: string, signal: AbortSignal, timeout: number): Promise<Response> {
	const output = await cli.execute(source, signal, timeout);
	const responses = output.split(/\r?\n/).filter(line => line.startsWith(PREFIX));
	if (responses.length !== 1) throw new Error("The Colab runtime did not return a valid job response.");
	let response: Response | null;
	try { response = JSON.parse(responses[0].slice(PREFIX.length)); }
	catch { throw new Error("Invalid Colab job data."); }
	if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("Invalid Colab job data.");
	return response;
}

function operationValue(response: Response, op: Operation): unknown {
	if (response.ok === true) return response.value;
	const error = response.error ?? (response.cacheMiss ? "supervisor-cache-invalid" : undefined);
	if (typeof error === "string" && Object.hasOwn(remoteErrors, error)) {
		if (op === "result" && ["invalid-return", "return-split-failed", "insufficient-disk", "return-not-ready"].includes(error))
			throw new CloudJobReturnIssue(remoteErrors[error]);
		throw new CloudJobBackendIssue(remoteErrors[error]);
	}
	throw new Error("The Colab runtime could not complete this job operation. Reconnect the same job to check its state.");
}

export async function rpc(cli: ColabCli, op: Operation, signal: AbortSignal, job?: WireJob, layout?: TransferLayout): Promise<unknown> {
	const request = JSON.stringify({ op, job, layout });
	const timeout = ["plan", "assemble", "submit", "resume", "cancel-unconfirmed"].includes(op) ? 240_000 : 35_000;
	const dispatch = (expected: string | undefined) => execute(cli, bootstrap +
		`_supervisor_dispatch(${expected ? JSON.stringify(expected) : "None"}, json.loads(${JSON.stringify(request)}))\n`, signal, timeout);
	const boot = job?.destinationIdentity;
	const response = await dispatch(boot);
	const missing = response.cacheMiss;
	// Only the pre-dispatch response permits a retry. A lost CLI response may have run the job operation.
	if (Object.keys(response).length !== 1 || typeof missing !== "string" || !SHA.test(missing) || (boot && boot !== missing))
		return operationValue(response, op);
	const installed = await execute(cli, bootstrap + installSupervisor +
		`_supervisor_install(${JSON.stringify(missing)}, ${JSON.stringify(remoteJob)})\n`, signal, 35_000);
	if (Object.keys(installed).length !== 1 || installed.installed !== missing) {
		operationValue(installed, op);
		throw new Error("The Colab runtime did not confirm the job supervisor installation.");
	}
	return operationValue(await dispatch(missing), op);
}
