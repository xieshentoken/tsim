/** A source-bound two-occurrence revision; it never replaces the source STEP. */
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Home } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { findGeometryWorker } from "./worker.ts";
import { projectGeometryDirectory } from "./project-diagnostics.ts";
import { materialMeshFileHash } from "./material-mesh-acceptance.ts";
import { prepareJunctionGrafts } from "./junction-graft.ts";
import type { InspectResult } from "./inspection-result.ts";

import { parsePairedReplacement, type PairedReplacementResult, type PairedReplacementSelection, type PreparedPairedReplacement } from "./paired-replacement-contract.ts";
export { parsePairedReplacement } from "./paired-replacement-contract.ts";
export type { PairedReplacementAsset, PairedReplacementResult, PairedReplacementSelection, PreparedPairedReplacement } from "./paired-replacement-contract.ts";

export async function freezePairedReplacement(input: {
	home: Home; project: string; sourceFile: string; sourceSha256: string; folder: string;
	bodyIndices: [number, number]; regionNames: [string, string]; overlapOwnerBodyIndex: number;
	selections: PairedReplacementSelection[];
	volumeRelativeTolerance?: number;
	sourceFaceProtections?: NonNullable<SimulationSpec["mesh"]["cadBoundaryRefinement"]>["sourceFaceProtections"];
	geometryWorkerPath?: string; signal?: AbortSignal;
}): Promise<{ file: string; result: PairedReplacementResult }> {
	const worker = findGeometryWorker(input.home, input.geometryWorkerPath);
	if (!worker) throw new Error("Install the application CAD runtime before building a paired revision.");
	if (!input.selections.length || input.selections.length > 8 || new Set(input.selections.map(s => s.receiptSha256)).size !== input.selections.length) throw new Error("Choose one to eight distinct current verified ownership patches.");
	const volumeRelativeTolerance = input.volumeRelativeTolerance ?? .001;
	if (!Number.isFinite(volumeRelativeTolerance) || volumeRelativeTolerance <= 0 || volumeRelativeTolerance > .1) throw new Error("Use the confirmed positive source-volume tolerance.");
	// The common freezer validates actual strict logs, native audit and source proofs.
	const selections = await prepareJunctionGrafts(input.project, input.folder, { mesh: { junctionRepairs: input.selections } }, input.sourceSha256, input.signal);
	const job = { file: input.sourceFile, sourceSha256: input.sourceSha256, bodyIndices: input.bodyIndices, regionNames: input.regionNames,
		overlapOwnerBodyIndex: input.overlapOwnerBodyIndex, selections, volumeRelativeTolerance, protections: input.sourceFaceProtections ?? [], candidateDir: join(input.folder, "paired-candidate") };
	await worker.buildPairedReplacement(job, input.folder, { signal: input.signal });
	// This second worker is a new native process, with no live shapes from construction.
	const result = await worker.verifyPairedReplacement(job, input.folder, { signal: input.signal });
	const file = join(job.candidateDir, "paired-result.json");
	await writeFile(file, JSON.stringify(result, null, 2), { flag: "wx", mode: 0o600 });
	return { file, result };
}

export async function readPairedReplacement(project: string, selection: PairedReplacementSelection, sourceSha256: string, signal?: AbortSignal, requireAdoptable = true) {
	const parent = projectGeometryDirectory(project, dirname(selection.receiptFile));
	const file = join(parent, basename(selection.receiptFile));
	if (await materialMeshFileHash(file, signal) !== selection.receiptSha256) throw new Error("The paired CAD receipt changed.");
	const result = parsePairedReplacement(JSON.parse(await readFile(file, "utf8")));
	if (result.source.sha256 !== sourceSha256 || requireAdoptable && !result.canAdopt) throw new Error("This paired CAD revision is stale or still has incomplete geometry evidence.");
	for (const asset of Object.values(result.candidate)) if (await materialMeshFileHash(join(parent, basename(asset!.path)), signal) !== asset!.sha256) throw new Error("A paired CAD asset changed after independent readback.");
	return { file, parent, result };
}

export async function verifyPairedReplacement(project: string, selection: PairedReplacementSelection, sourceSha256: string, signal?: AbortSignal): Promise<PairedReplacementResult> {
	return (await readPairedReplacement(project, selection, sourceSha256, signal)).result;
}

export async function preparePairedReplacement(project: string, caseDir: string, selection: PairedReplacementSelection, sourceSha256: string, signal?: AbortSignal): Promise<PreparedPairedReplacement> {
	const { file, parent, result } = await readPairedReplacement(project, selection, sourceSha256, signal);
	const target = join(caseDir, ".thermal/paired-replacement", selection.receiptSha256);
	await mkdir(target, { recursive: true });
	for (const [key, name] of [["brep", "candidate-pair.brep"], ["regionMap", "region-map.json"]] as const) {
		const asset = result.candidate[key]!;
		await copyFile(join(parent, basename(asset.path)), join(target, name), constants.COPYFILE_EXCL);
		if (await materialMeshFileHash(join(target, name), signal) !== asset.sha256) throw new Error("Paired CAD changed while freezing the engineering inputs.");
	}
	await copyFile(file, join(target, "receipt.json"), constants.COPYFILE_EXCL);
	if (await materialMeshFileHash(join(target, "receipt.json"), signal) !== selection.receiptSha256) throw new Error("Paired CAD receipt changed while freezing.");
	const prepared = { receiptFile: join(target, "receipt.json"), receiptSha256: selection.receiptSha256, brepFile: join(target, "candidate-pair.brep"), regionMapFile: join(target, "region-map.json") };
	await writeFile(join(caseDir, ".thermal/paired-replacement.json"), JSON.stringify(prepared), { flag: "wx" });
	return prepared;
}

/** Keep unrelated patches; the completed pair consumes only its own exact inputs. */
export async function junctionsAfterPairedReplacement(project: string, spec: SimulationSpec, sourceSha256: string, signal?: AbortSignal): Promise<SimulationSpec> {
	if (!spec.mesh.pairedReplacement) return spec;
	const { result } = await readPairedReplacement(project, spec.mesh.pairedReplacement, sourceSha256, signal);
	const consumed = new Set(result.patches.map(p => p.receiptSha256));
	const junctionRepairs = spec.mesh.junctionRepairs?.filter(s => !consumed.has(s.receiptSha256));
	return { ...spec, mesh: { ...spec.mesh, junctionRepairs: junctionRepairs?.length ? junctionRepairs : undefined } };
}

export async function inspectionForPairedPlan(project: string, spec: SimulationSpec, sourceSha256: string, inspected: InspectResult, signal?: AbortSignal): Promise<InspectResult> {
	if (!spec.mesh.pairedReplacement) return inspected;
	const { scope } = await verifyPairedReplacement(project, spec.mesh.pairedReplacement, sourceSha256, signal);
	const pair = [...scope.bodyIndices].sort((a, b) => a - b).join(":");
	return { ...inspected, overlaps: inspected.overlaps.filter(row => row.aIndex === undefined || row.bIndex === undefined || [row.aIndex, row.bIndex].sort((a, b) => a - b).join(":") !== pair) };
}
