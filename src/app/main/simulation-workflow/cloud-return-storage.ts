import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CloudResultManifest } from "../../../engine/cloud-handoff/contract.ts";
import { cloudReturnLocation } from "../cloud-return-location.ts";
import { cloudDigest, cloudTree, copyCloudFile } from "./cloud-files.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { writeWorkflowRecord } from "./execution-store.ts";

async function checkedDirectory(path: string): Promise<void> {
	if (!(await lstat(path)).isDirectory() || await realpath(path) !== path)
		throw new Error("The cloud return destination must be a local directory without links.");
}

async function childDirectory(parent: string, name: string): Promise<string> {
	const path = join(parent, name);
	try { await mkdir(path); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	await checkedDirectory(path);
	return path;
}

/** Keep an exact reusable return at a custom location, alongside the native project result. */
export async function persistCloudSolveReturn(projectDir: string, taskId: string, source: string,
	result: CloudResultManifest, resultHash: string, signal?: AbortSignal): Promise<string | undefined> {
	const location = cloudReturnLocation(projectDir);
	if (location.usingProjectDefault) return undefined;
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || !/^[a-f0-9-]{36}$/.test(result.handoffId) || !/^[a-f0-9]{64}$/.test(resultHash))
		throw new Error("The cloud return storage identity is invalid.");
	const destination = resolve(location.destination);
	await checkedDirectory(destination);
	const sourceRelative = relative(resolve(source), join(destination, "cloud-returns"));
	if (!isAbsolute(sourceRelative) && sourceRelative !== ".." && !sourceRelative.startsWith("../"))
		throw new Error("Choose a cloud return destination outside the source return package.");
	const parent = await childDirectory(await childDirectory(destination, "cloud-returns"), taskId);
	const final = join(parent, `cloud-${result.handoffId}-${resultHash}`);
	const register = () => {
		const folder = projectGeometryDirectory(projectDir, `.thermal/simulation-workflow/${taskId}/cloud/managed-returns`);
		const id = createHash("sha256").update(final).digest("hex");
		writeWorkflowRecord(join(folder, `${id}.json`), { version: 1, path: final, exportId: result.handoffId, resultHash });
		return final;
	};
	const files = [{ path: "result-manifest.json", sha256: resultHash }, ...result.files];
	const verify = async (directory: string) => {
		signal?.throwIfAborted();
		const names = await cloudTree(directory, signal);
		if (names.length !== files.length || new Set(files.map(file => file.path)).size !== files.length)
			throw new Error("The saved cloud return contains missing or unlisted files.");
		for (const file of files) {
			const actual = await cloudDigest(directory, file.path, signal);
			if (actual.sha256 !== file.sha256 || "bytes" in file && actual.size !== file.bytes)
				throw new Error("The saved cloud return differs from its verified source. Existing files were preserved.");
		}
	};
	let exists = true;
	try { await lstat(final); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; exists = false; }
	if (exists) { await verify(final); return register(); }
	const stage = join(parent, `.cloud-return-${randomUUID()}`);
	await mkdir(stage);
	try {
		for (const file of files) {
			signal?.throwIfAborted();
			await copyCloudFile(source, stage, file.path);
		}
		await verify(stage);
		signal?.throwIfAborted();
		try { await rename(stage, final); }
		catch (error) {
			if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			await verify(final);
		}
		return register();
	} finally { await rm(stage, { recursive: true, force: true }); }
}
