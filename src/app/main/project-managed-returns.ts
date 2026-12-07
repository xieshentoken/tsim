import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkpointId } from "./review-checkpoint-results.ts";
import { cloudRelative, cloudTree } from "./simulation-workflow/cloud-files.ts";

const digest = /^[a-f0-9]{64}$/;
const jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const taskIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const goodSlot = /^cloud-[a-f0-9-]{36}-[a-f0-9]{64}$/;
type ReturnCandidate = { path: string; checkpoint?: { id: string; raw: unknown }; cloud?: { taskId: string; exportId: string; resultHash: string } };

export function inside(root: string, path: string) {
	const rel = relative(root, path);
	return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function managedDirectory(path: string) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return;
	if (!info.isDirectory() || realpathSync(path) !== path) throw new Error(`The project location is linked or is not a folder: ${path}`);
	return info;
}

function list(path: string) {
	return managedDirectory(path) ? readdirSync(path, { withFileTypes: true }) : [];
}

function json(path: string) {
	if (!managedDirectory(dirname(path))) return;
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return;
	if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error(`Invalid project record: ${path}`);
	const bytes = readFileSync(path);
	return { value: JSON.parse(bytes.toString("utf8")), hash: createHash("sha256").update(bytes).digest("hex") };
}

const cloudInProgress = new Set(["preparing", "uploading", "submission-unknown", "queued", "running", "cancelling", "downloading"]);
const caseInProgress = new Set(["queued", "meshing", "running"]);

function workflowTasks(project: string) {
	return list(join(project, ".thermal", "simulation-workflow")).filter(entry => entry.isDirectory() && taskIdPattern.test(entry.name)).map(entry => entry.name);
}

export function assertProjectStorageIdle(project: string) {
	for (const dir of list(join(project, "cases")).filter(entry => entry.isDirectory())) {
		for (const name of ["run.json", "coupled-run.json"]) {
			const run = json(join(project, "cases", dir.name, ".thermal", name))?.value;
			if (run && caseInProgress.has(run.state)) throw new Error("Stop active calculations in this project before deleting it.");
		}
	}
	for (const task of workflowTasks(project)) {
		const jobs = join(project, ".thermal", "simulation-workflow", task, "cloud", "jobs");
		for (const slot of list(jobs).filter(entry => entry.isDirectory() && jobId.test(entry.name))) {
			const record = json(join(jobs, slot.name, "job.json"))?.value;
			if (record && cloudInProgress.has(record.status)) throw new Error("Stop active cloud jobs in this project before deleting it.");
		}
	}
}

function externalCandidates(project: string, projectId: string) {
	const root = join(project, ".thermal", "cloud-returns");
	const candidates = new Map<string, ReturnCandidate>();
	const add = (value: ReturnCandidate) => {
		if (isAbsolute(value.path) && resolve(value.path) === value.path && !inside(project, value.path)) candidates.set(value.path, value);
	};
	for (const entry of list(join(root, "results")).filter(item => item.isFile() && digest.test(item.name.slice(0, -5)) && item.name.endsWith(".json"))) {
		const raw = json(join(root, "results", entry.name))?.value;
		const { checkpoint, archiveSha256, inputFingerprint } = raw ?? {};
		const id = entry.name.slice(0, -5);
		if (raw?.version === 1 && checkpoint?.id === id && checkpoint.project === projectId && typeof checkpoint.path === "string" &&
			taskIdPattern.test(checkpoint.taskId ?? "") && digest.test(archiveSha256?.checkpoint ?? "") && digest.test(inputFingerprint ?? "") &&
			checkpointId(checkpoint, archiveSha256.checkpoint, inputFingerprint) === id &&
			basename(checkpoint.path) === id && basename(dirname(checkpoint.path)) === "colab-checkpoints") {
			add({ path: checkpoint.path, checkpoint: { id, raw } });
		}
	}
	const location = json(join(root, "location.json"))?.value?.directory;
	for (const taskId of workflowTasks(project)) {
		const cloudRoot = join(project, ".thermal", "simulation-workflow", taskId, "cloud");
		const copies = join(cloudRoot, "managed-returns");
		const legacy = join(cloudRoot, "imports");
		for (const entry of list(copies).filter(item => item.isFile() && digest.test(item.name.slice(0, -5)) && item.name.endsWith(".json"))) {
			const saved = json(join(copies, entry.name))?.value;
			if (saved?.version === 1 && typeof saved.path === "string" && jobId.test(saved.exportId ?? "") && digest.test(saved.resultHash ?? ""))
				add({ path: saved.path, cloud: { taskId, exportId: saved.exportId, resultHash: saved.resultHash } });
		}
		if (typeof location !== "string" || !isAbsolute(location)) continue;
		for (const entry of list(legacy).filter(item => item.isFile() && item.name.endsWith(".json") && jobId.test(item.name.slice(0, -5)))) {
			const saved = json(join(legacy, entry.name))?.value;
			if (saved?.version !== 1 || saved.exportId !== entry.name.slice(0, -5) || !digest.test(saved.resultHash ?? "")) continue;
			add({ path: join(location, "cloud-returns", taskId, `cloud-${saved.exportId}-${saved.resultHash}`),
				cloud: { taskId, exportId: saved.exportId, resultHash: saved.resultHash } });
		}
	}
	return [...candidates.values()];
}

async function verified(candidate: ReturnCandidate, cloudProjectId: string | undefined) {
	const { path, checkpoint, cloud } = candidate;
	if (checkpoint) {
		const files = await cloudTree(path);
		return isDeepStrictEqual(json(join(path, "checkpoint.json"))?.value, checkpoint.raw) &&
			isDeepStrictEqual(files.sort(), ["checkpoint.json", "provenance.json", "temperature-surface.v8", "thermal-checkpoint.zip", "thermal-review-grid.zip"]);
	}
	if (!cloud || !cloudProjectId || !goodSlot.test(basename(path)) || basename(dirname(path)) !== cloud.taskId ||
		basename(dirname(dirname(path))) !== "cloud-returns" || basename(path) !== `cloud-${cloud.exportId}-${cloud.resultHash}`) return false;
	const manifest = json(join(path, "result-manifest.json"));
	const data = manifest?.value;
	if (manifest?.hash !== cloud.resultHash || data?.format !== "thermal-cloud-result-v1" || data.handoffId !== cloud.exportId ||
		data.identity?.project !== cloudProjectId || data.identity?.task !== cloud.taskId || !Array.isArray(data.files)) return false;
	const names = ["result-manifest.json"];
	for (const file of data.files) {
		if (typeof file?.path !== "string" || !cloudRelative(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) return false;
		names.push(file.path);
	}
	if (!isDeepStrictEqual((await cloudTree(path)).sort(), names.sort())) return false;
	return data.files.every((file: { path: string; bytes: number }) => {
		const current = lstatSync(join(path, file.path));
		return current.isFile() && current.size === file.bytes;
	});
}

export async function projectManagedReturns(project: string, projectId: string) {
	const fingerprint: Array<[string, number, number, number]> = [];
	const preserved: string[] = [];
	const cloudProjectId = json(join(project, ".thermal", "cloud-project.json"))?.value?.id;
	for (const candidate of externalCandidates(project, projectId).sort((a, b) => a.path.localeCompare(b.path))) {
		try {
			const info = managedDirectory(candidate.path);
			if (!info) continue;
			if (await verified(candidate, cloudProjectId)) fingerprint.push([candidate.path, info.dev, info.ino, info.ctimeMs]);
			else preserved.push(candidate.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(candidate.path, { throwIfNoEntry: false })) preserved.push(candidate.path);
		}
	}
	return { fingerprint, preserved };
}
