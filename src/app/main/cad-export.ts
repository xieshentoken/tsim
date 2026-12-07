import { constants, linkSync } from "node:fs";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { materialMeshFileHash } from "../../engine/cad/material-mesh-acceptance.ts";
import { readPairedReplacement } from "../../engine/cad/paired-replacement.ts";
import { findGeometryWorker } from "../../engine/cad/worker.ts";
import type { Home } from "../../platform/home.ts";
import type { CadExportResult } from "../shared/cad-export.ts";
import type { CadExportSource } from "./simulation-workflow/cad-export-source.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const format = z.enum(["step", "brep"]);
export const cadExportRequest = z.union([
	z.object({ kind: z.enum(["analysis", "original"]), modelId: z.string().min(1).max(4096), revision: z.number().int().nonnegative(), format }).strict(),
	z.object({ kind: z.literal("sewn-shell"), identity: digest, modelId: z.string().regex(/^sewn-shell-[a-f0-9]{64}$/), format: z.literal("step") }).strict(),
	z.object({ kind: z.literal("candidate"), identity: digest, candidateId: z.string().uuid(), receiptSha256: digest, format }).strict(),
]);

const exchangeResult = z.object({ sha256: digest, bodies: z.number().int().min(2),
	exact: z.boolean(), positiveGapWitnesses: z.number().int().nonnegative() });

export interface CadExportDialogs {
	choose(options: { name: string; extensions: string[] }): Promise<string | undefined>;
	confirmEditingCopy(): Promise<boolean>;
}

/** Resolve again after both the save sheet and the worker so a stale export cannot be published. */
export async function saveCadExport(home: Home, workerPath: string | undefined,
	resolve: () => Promise<CadExportSource>, dialogs: CadExportDialogs, signal: AbortSignal): Promise<Omit<CadExportResult, "id"> | undefined> {
	const source = await resolve();
	const pair = source.pair && await readPairedReplacement(source.projectDir, source.pair, source.sha256, signal, !source.diagnostic);
	const native = pair?.result.checks.independentReadback;
	const brep = pair?.result.candidate.brep, regionMap = pair?.result.candidate.regionMap;
	if (pair && (!native?.passed || !native.exact || native.bodies !== 2 || !brep || !regionMap))
		throw new Error("Export requires two identified solids with a verified native readback.");
	if (pair && source.pendingPatches?.some(hash => !pair.result.patches.some(patch => patch.receiptSha256 === hash)))
		throw new Error("Some analysis patches have no complete CAD revision. Export the available candidate or original STEP.");
	const name = basename(source.name).replace(/\.(stp|step)$/i, "").replace(/[^\p{L}\p{N}_.-]+/gu, "-").slice(0, 110) || "ThermalSim-model";
	const tag = pair ? source.diagnostic ? "-candidate" : "-analysis" : "";
	const extensions = source.format === "step" ? ["step", "stp"] : ["brep"];
	signal.throwIfAborted();
	const path = await dialogs.choose({ name: `${name}${tag}.${source.format}`, extensions });
	if (!path) return;
	const assertCurrent = async () => {
		signal.throwIfAborted();
		if (!isDeepStrictEqual(await resolve(), source)) throw new Error("The selected CAD changed during export. Reopen the export controls.");
		signal.throwIfAborted();
	};
	await assertCurrent();
	const suffix = extname(path).slice(1).toLowerCase();
	if (!isAbsolute(path) || suffix && !extensions.includes(suffix)) throw new Error("Use the extension for the selected CAD format.");
	const parent = await realpath(dirname(path));
	const destination = join(parent, suffix ? basename(path) : `${basename(path)}.${source.format}`);
	const staging = await mkdtemp(join(parent, ".thermalsim-cad-export-"));
	const artifact = join(staging, `geometry.${source.format}`);
	try {
		let expectedHash = source.sha256;
		let bodies: number | undefined;
		let quality: CadExportResult["quality"] = "original";
		if (pair && source.format === "step" && brep && regionMap) {
			const worker = findGeometryWorker(home, workerPath);
			if (!worker) throw new Error("Install the application native CAD runtime before exporting a repaired STEP.");
			const report = exchangeResult.parse(await worker.exportCadAssembly({
				file: source.file, output: artifact, sourceSha256: source.sha256, scope: pair.result.scope,
				brep: join(pair.parent, basename(brep.path)), brepSha256: brep.sha256,
				regionMap: join(pair.parent, basename(regionMap.path)), regionMapSha256: regionMap.sha256,
				positiveGapPointsMm: source.positiveGapPointsMm,
			}, staging, { signal }));
			if (report.bodies !== pair.result.source.bodyCount || report.positiveGapWitnesses !== (source.positiveGapPointsMm?.length ?? 0))
				throw new Error("The STEP readback did not cover the expected assembly and gap witnesses.");
			await assertCurrent();
			if (!report.exact && !await dialogs.confirmEditingCopy()) return;
			expectedHash = report.sha256;
			bodies = report.bodies;
			quality = report.exact ? "exact" : "for-editing";
		} else {
			const nativeFile = pair && brep ? join(pair.parent, basename(brep.path)) : undefined;
			if (nativeFile) {
				expectedHash = brep!.sha256;
				bodies = native!.bodies;
				quality = "exact";
			}
			if (source.exactStandaloneSolid) {
				bodies = 1;
				quality = "exact";
			}
			await copyFile(nativeFile ?? source.file, artifact, constants.COPYFILE_EXCL);
		}
		if (await materialMeshFileHash(artifact, signal) !== expectedHash)
			throw new Error("The exported CAD changed before it could be saved.");
		await assertCurrent();
		try { linkSync(artifact, destination); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A file already uses that name. Choose a new filename.");
			throw error;
		}
		return { file: destination, quality, bodies };
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(error => console.error("CAD export staging cleanup failed", error));
	}
}
