import { maxBrowserStepBytes } from "../../../collaboration/cad.ts";
import { chmodSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { copyBrowserStepSync } from "../../../collaboration/browser-step-file.ts";
import { recordIdPattern } from "../../../collaboration/contracts.ts";
import { inspectBrowserStepFile } from "../../../engine/cad/browser-candidate-file.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { BrowserCadModelImport } from "../../shared/collaboration.ts";

function fileStat(path: string) {
	try { return lstatSync(path, { bigint: true }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function syncDirectory(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try { fsyncSync(fd); }
	finally { closeSync(fd); }
}

/** Locate the temporary alias if the app stopped between publishing the file and unlinking its stage. */
function publishedAlias(directory: string, prefix: string, current: NonNullable<ReturnType<typeof fileStat>>) {
	if (current.nlink !== 2n) return;
	for (const name of readdirSync(directory)) {
		if (!name.startsWith(prefix)) continue;
		const stage = join(directory, name);
		if (!fileStat(stage)?.isDirectory()) continue;
		const alias = join(stage, "model.step");
		const staged = fileStat(alias);
		if (!staged?.isFile() || staged.ino !== current.ino || staged.dev !== current.dev) continue;
		return alias;
	}
}

/** A separate project model. The completed browser receipt and the file hash identify the import on reopen. */
export async function importBrowserCadModel(options: {
	projectDir: string;
	resultId: string;
	receivedStep: string;
	identity: { sha256: string; sizeBytes: number };
	assertCurrent(): void;
}): Promise<BrowserCadModelImport> {
	const { projectDir, resultId, receivedStep, identity, assertCurrent } = options;
	if (!recordIdPattern.test(resultId)) throw new Error("Choose a saved STEP candidate.");
	assertCurrent();
	const directory = projectGeometryDirectory(projectDir, "cad");
	const name = `thermalsim-${resultId}.step`;
	const path = `cad/${name}`;
	const destination = join(directory, name);
	const prefix = `.browser-model-${resultId}-`;
	const reuse = async (): Promise<BrowserCadModelImport> => {
		assertCurrent();
		copyBrowserStepSync(receivedStep, undefined, identity);
		const existing = projectStepFile(projectDir, path, maxBrowserStepBytes);
		const before = fileStat(existing)!;
		const alias = publishedAlias(directory, prefix, before);
		const { units } = await inspectBrowserStepFile(existing, identity, undefined, alias ? 2n : 1n);
		assertCurrent();
		if (alias) {
			const current = fileStat(existing), staged = fileStat(alias);
			if (current?.ino !== before.ino || current.dev !== before.dev || current.ctimeNs !== before.ctimeNs ||
				staged?.ino !== current.ino || staged.dev !== current.dev) throw new Error("The project model changed while checking its saved identity.");
			unlinkSync(alias);
		}
		syncDirectory(directory);
		return { path, units, ...identity, reused: true };
	};
	if (fileStat(destination)) return reuse();

	const stage = mkdtempSync(join(directory, prefix));
	const staged = join(stage, "model.step");
	try {
		const { units } = await inspectBrowserStepFile(receivedStep, identity, staged);
		chmodSync(staged, 0o400);
		assertCurrent();
		// Publishing a hard link is atomic and refuses an existing name. Remove the staging link
		// before exposing success so the project file also passes normal single-link CAD checks.
		try { linkSync(staged, destination); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return await reuse();
			throw error;
		}
		unlinkSync(staged);
		syncDirectory(directory);
		return { path, units, ...identity, reused: false };
	} finally { rmSync(stage, { recursive: true, force: true }); }
}
