import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, realpathSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import type { ExportFile } from "./files.ts";
import { checkedSource, inside, packagePath, sha, type ExportDigest } from "./snapshot.ts";

const exec = promisify(execFile);
export async function writeExportArchive(options: {
	files: ExportFile[]; digests: ExportDigest[]; roots: string[]; protectedRoots: string[];
	tempDir: string; destination: string; manifest: unknown; signal?: AbortSignal;
	beforePublish?: () => void | Promise<void>;
}) {
	const { files, digests, roots, signal } = options;
	const destination = resolve(options.destination);
	if (!destination.endsWith(".tar.gz")) throw new Error("Choose a .tar.gz export filename.");
	const parent = realpathSync(dirname(destination));
	const actualDestination = join(parent, basename(destination));
	for (const root of options.protectedRoots) if (existsSync(root) && inside(realpathSync(root), actualDestination)) throw new Error("Choose an export location outside the application and its data directory.");
	if (existsSync(actualDestination)) throw new Error("The export file already exists. Choose a new filename.");
	await mkdir(options.tempDir, { recursive: true });
	const work = await mkdtemp(join(options.tempDir, "case-export-"));
	const staging = join(work, "thermal-case-export");
	const partial = join(parent, ".thermal-export-" + randomUUID() + ".partial");
	try {
		await mkdir(staging);
		for (const file of files) {
			signal?.throwIfAborted(); packagePath(file.path);
			const expected = digests.find(d => d.path === file.path);
			if (!expected) throw new Error("Export input changed. Check completeness again.");
			const target = join(staging, file.path); await mkdir(dirname(target), { recursive: true });
			let actual: string;
			if (file.source) {
				const source = checkedSource(file.source, roots), hash = createHash("sha256");
				const stream = createReadStream(source); stream.on("data", chunk => hash.update(chunk));
				await pipeline(stream, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
				actual = hash.digest("hex");
			} else { const bytes = Buffer.from(file.content!); actual = sha(bytes); await writeFile(target, bytes, { flag: "wx", mode: 0o600, signal }); }
			if (actual !== expected.sha256) throw new Error("Export input changed while copying: " + file.path + ". Check completeness again.");
			await chmod(target, file.executable ? 0o755 : 0o644);
		}
		await writeFile(join(staging, "export-manifest.json"), JSON.stringify(options.manifest, null, 2) + "\n", { flag: "wx", mode: 0o644 });
		await writeFile(partial, "", { flag:"wx", mode:0o600 });
		await exec("tar", ["-czf", partial, "-C", work, "thermal-case-export"], { signal, timeout: 30 * 60_000, maxBuffer: 256 * 1024, env: { ...process.env, COPYFILE_DISABLE: "1" } });
		signal?.throwIfAborted();
		await options.beforePublish?.();
		// A hard link publishes only a complete archive and cannot overwrite a race winner.
		await link(partial, actualDestination);
	} finally { await rm(partial, { force: true }); await rm(work, { recursive: true, force: true }); }
}
