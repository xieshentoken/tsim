import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import type { ReviewGridColabExport } from "../shared/cloud-solve.ts";
import { buildReviewGridCase, type ReviewGridCaseOptions } from "../../engine/export/review-grid-case.ts";
import { packagePath } from "../../engine/export/snapshot.ts";
import { reviewGridNotebook } from "./review-grid-colab-notebook.ts";

const exec = promisify(execFile);

export async function exportReviewGridColab(
	options: Omit<ReviewGridCaseOptions, "outputParent"> & {destination: string},
	checkSelection: () => Promise<void>,
): Promise<ReviewGridColabExport> {
	const parent = await realpath(options.destination);
	const home = await realpath(options.home.root);
	if (parent === home || parent.startsWith(home + sep)) throw new Error("Choose an export folder outside ThermalSim's data directory.");
	await mkdir(options.home.tmp, {recursive:true});
	const staging = await mkdtemp(join(options.home.tmp, "colab-validation-"));
	let published: string | undefined;
	try {
		const result = await buildReviewGridCase({...options, outputParent: staging});
		const zip = join(staging, "thermal-review-grid.zip");
		for (const path of result.packageFiles) {
			packagePath(path);
			if (path.startsWith("-")) throw new Error("Invalid validation input name.");
		}
		await exec("zip", ["-q", "-1", "-X", zip, "--", ...result.packageFiles], {
			cwd: result.caseDir, signal: options.signal, maxBuffer: 1024 * 1024,
		});
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(zip)) hash.update(chunk);
		const sha256 = hash.digest("hex");
		const bytes = (await stat(zip)).size;
		const notebook = reviewGridNotebook(sha256, bytes, result);
		await checkSelection();
		published = await mkdtemp(join(parent, "ThermalSim-Colab-"));
		const archive = join(published, "thermal-review-grid.zip");
		const book = join(published, "thermal-review-grid.ipynb");
		await copyFile(zip, archive);
		await writeFile(book, notebook, {flag:"wx",mode:0o600});
		return {folder:published, archive, notebook:book, sha256, bytes, cells:result.cells, inputFingerprint:result.inputFingerprint, specSha256:result.specSha256};
	} catch (err) {
		if (published) await rm(published, {recursive:true,force:true});
		throw err;
	} finally {
		await rm(staging, {recursive:true,force:true});
	}
}
