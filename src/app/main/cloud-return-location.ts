import { randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { access, mkdir, realpath, rename, stat, writeFile, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const settingsDir = (projectDir: string) => join(projectDir, ".thermal", "cloud-returns");
const locationFile = (projectDir: string) => join(settingsDir(projectDir), "location.json");

export function cloudReturnLocation(projectDir: string) {
	const defaultDestination = join(projectDir, "cases");
	let destination = defaultDestination;
	try {
		const saved = JSON.parse(readFileSync(locationFile(projectDir), "utf8"));
		if (typeof saved.directory !== "string" || !isAbsolute(saved.directory)) throw new Error("Invalid saved cloud return directory.");
		destination = saved.directory;
	} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	return {destination, defaultDestination, usingProjectDefault: destination === defaultDestination};
}

export async function setCloudReturnLocation(projectDir: string, directory?: string) {
	if (directory === undefined) {
		await rm(locationFile(projectDir), {force: true});
	} else {
		if (!isAbsolute(directory)) throw new Error("Select an absolute return directory.");
		const path = await realpath(directory);
		if (!(await stat(path)).isDirectory()) throw new Error("Select a folder for Colab results.");
		await access(path, constants.W_OK);
		await mkdir(settingsDir(projectDir), {recursive:true});
		const temp = join(settingsDir(projectDir), randomUUID() + ".tmp");
		try {
			await writeFile(temp, JSON.stringify({directory:path}), {flag:"wx", mode:0o600});
			await rename(temp, locationFile(projectDir));
		} finally { await rm(temp, {force:true}); }
	}
	return cloudReturnLocation(projectDir);
}
