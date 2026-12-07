import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function openModelPeek(file: string): Promise<void> {
	const app = join(homedir(), "Documents", "Codex", "ModelPeek", "dist", "ModelPeek.app");
	if (process.platform !== "darwin" || !existsSync(join(app, "Contents", "MacOS", "ModelPeek")))
		throw new Error(`ModelPeek is unavailable at ${app}.`);
	try { await run("/usr/bin/open", ["-a", app, file], { timeout: 10_000 }); }
	catch (error) {
		throw new Error(`Could not open the STEP in ModelPeek. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
}
