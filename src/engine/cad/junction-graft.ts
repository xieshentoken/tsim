import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import { projectGeometryDirectory } from "./project-diagnostics.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { parseStrictMeshQuality } from "../foam/mesh-quality.ts";
import { materialMeshFileHash } from "./material-mesh-acceptance.ts";
import { assertCurrentOwnershipProof } from "./ownership-proof-file.ts";
import type { InspectResult } from "./inspection-result.ts";

export interface PreparedJunctionGraft {
	receiptFile: string; receiptSha256: string; brepFile: string; regionMapFile: string; meshFile: string;
	continuousProofFile?: string; normalizedKernelFile?: string;
}

async function verifiedSelection(project: string, selection: NonNullable<SimulationSpec["mesh"]["junctionRepairs"]>[number], sourceSha256: string, signal?: AbortSignal) {
	const parent = projectGeometryDirectory(project, dirname(selection.receiptFile));
	const file = join(parent, basename(selection.receiptFile));
	if (await materialMeshFileHash(file, signal) !== selection.receiptSha256) throw new Error("The selected junction receipt changed.");
	const receipt = JSON.parse((await readNativeMeshFile(file, 4 * 1024 * 1024, signal)).toString("utf8"));
	if (receipt.schemaVersion !== 1 || receipt.status !== "verified" || receipt.approximation !== false || receipt.source?.sha256 !== sourceSha256 || receipt.source?.preserved !== true || receipt.blockers?.length !== 0 || receipt.geometryChecks?.nativeBrep?.status !== "passed" || receipt.geometryChecks.nativeBrep.exactGeometryValid !== true || receipt.meshChecks?.native?.status !== "passed" || receipt.meshChecks.native.combinedPassed !== true || receipt.meshChecks.native.regions?.some((row: { passed?: boolean }) => row.passed !== true)) throw new Error("Only an exact, source-bound junction with verified CAD and every native strict check may enter the mesh plan.");
	const owned = receipt.contract === "two-solid-source-ownership";
	if (receipt.contract !== undefined && !owned) throw new Error("Unknown local CAD ownership contract.");
	const sourceRegions = (owned ? receipt.scope.regionNames : ["air", ...receipt.scope.regionNames]) as string[];
	if (owned) {
		const proof = receipt.continuousProof;
		const ownership = receipt.meshChecks.materialOwnership;
		if (!proof || typeof proof.path !== "string" || !/^[a-f0-9]{64}$/.test(proof.sha256) ||
			receipt.geometryChecks.materialSamples?.failedCount !== 0 || receipt.meshChecks.native.checkedMshSha256 !== receipt.candidate?.mesh?.sha256 ||
			!Array.isArray(receipt.geometryChecks.positiveGapWitnesses) || !receipt.geometryChecks.positiveGapWitnesses.length || receipt.geometryChecks.positiveGapWitnesses.some((row:{sourceMatches?:boolean})=>row.sourceMatches!==true) ||
			typeof receipt.remainingOutsideScope !== "string" || !ownership?.passed || !ownership.complete || ownership.mismatched !== 0 || ownership.uncertain !== 0 ||
			ownership.mshSha256 !== receipt.candidate.mesh.sha256 || ownership.sourceSha256 !== sourceSha256 || ownership.sourceBrepSha256 !== receipt.source.brepSha256 ||
			await materialMeshFileHash(join(parent, basename(ownership.path)), signal) !== ownership.sha256)
			throw new Error("The two-solid ownership patch needs its continuous original-CAD proof, complete final native material audit, preserved positive gaps and actual native mesh identity.");
		await assertCurrentOwnershipProof(join(parent, basename(proof.path)), proof.sha256, sourceSha256, receipt.source.brepSha256, signal);
		const proofAssets = ["nativeSamples", "nativeSampleMetadata", "combinedStrictLog"];
		if (receipt.candidate.normalizedKernel) proofAssets.push("normalizedKernel");
		for (const key of proofAssets) {
			const asset = receipt.candidate[key];
			if (!asset || typeof asset.path !== "string" || await materialMeshFileHash(join(parent, basename(asset.path)), signal) !== asset.sha256) throw new Error(`The ownership patch ${key} changed.`);
		}
		if(ownership.rowsSha256!==receipt.candidate.nativeSamples.sha256||ownership.metadataSha256!==receipt.candidate.nativeSampleMetadata.sha256)throw new Error("The native ownership rows differ from their complete audit.");
		const combined=(await readNativeMeshFile(join(parent,basename(receipt.candidate.combinedStrictLog.path)),4*1024*1024,signal)).toString("utf8");
		if(!/^Mesh OK\./m.test(combined)||/FOAM FATAL|Failed \d+ mesh checks|^\s*\*\*\*/m.test(combined))throw new Error("The actual combined native ownership mesh did not pass strict checks.");
	}
	const strict = (await readNativeMeshFile(join(parent, basename(receipt.meshChecks.native.regions[0].log)), 4 * 1024 * 1024, signal)).toString("utf8");
	if (!parseStrictMeshQuality({ code: receipt.meshChecks.native.exitCode, output: strict }, sourceRegions).passed) throw new Error("The junction's actual native strict log does not confirm all materials.");
	for (const key of ["brep", "regionMap", "mesh"]) {
		const asset = receipt.candidate?.[key];
		if (!asset || typeof asset.path !== "string" || !/^[a-f0-9]{64}$/.test(asset.sha256) || await materialMeshFileHash(join(parent, basename(asset.path)), signal) !== asset.sha256) throw new Error(`The verified junction ${key} identity is missing or changed.`);
	}
	return { parent, file, receipt, strict };
}

export async function verifyJunctionSelections(project: string, spec: SimulationSpec, sourceSha256: string, signal?: AbortSignal): Promise<void> {
	for (const selection of spec.mesh.junctionRepairs ?? []) await verifiedSelection(project, selection, sourceSha256, signal);
}

/** Allow planning past only overlaps fully covered by an already verified local owner decision.
 * The unchanged inspection is retained on disk; the graft and full partition still run afterwards.
 */
export async function inspectionForJunctionPlan(project: string, spec: SimulationSpec, sourceSha256: string, inspected: InspectResult, signal?: AbortSignal): Promise<InspectResult> {
	const coverage = new Map<string, number>();
	for (const selection of spec.mesh.junctionRepairs ?? []) {
		const { receipt } = await verifiedSelection(project, selection, sourceSha256, signal);
		const indices = receipt.scope.bodyIndices as number[];
		const removed = receipt.geometryChecks.idealContactRemovedFromNonOwnerMm3;
		if (indices.length !== 2 || new Set(indices).size !== 2 || !Number.isFinite(removed) || removed < 0) throw new Error("Invalid verified overlap ownership coverage.");
		const pair = [...indices].sort((a,b)=>a-b).join(":");
		coverage.set(pair, (coverage.get(pair) ?? 0) + removed);
	}
	return { ...inspected, overlaps: inspected.overlaps.filter(overlap => {
		if (overlap.aIndex === undefined || overlap.bIndex === undefined) return true;
		const expected = coverage.get([overlap.aIndex, overlap.bIndex].sort((a,b)=>a-b).join(":"));
		return expected === undefined || Math.abs(expected-overlap.volumeMm3) > Math.max(1e-8, overlap.volumeMm3*1e-5);
	}) };
}

/** Snapshot only verified, source-bound local assets into this new engineering Case. */
export async function prepareJunctionGrafts(project: string, caseDir: string, spec: { mesh: Pick<SimulationSpec["mesh"], "junctionRepairs"> }, sourceSha256: string, signal?: AbortSignal): Promise<PreparedJunctionGraft[]> {
	const prepared: PreparedJunctionGraft[] = [];
	for (const selection of spec.mesh.junctionRepairs ?? []) {
		const { parent, file, receipt, strict } = await verifiedSelection(project, selection, sourceSha256, signal);
		const target = join(caseDir, ".thermal/junction-grafts", selection.receiptSha256);
		await mkdir(target, { recursive: true });
		const assets = [["brep", "candidate-local.brep"], ["regionMap", "region-map.json"], ["mesh", "mesh-si.msh"]] as const;
		for (const [key, output] of assets) {
			const record = receipt.candidate?.[key];
			if (!record || !/^[a-f0-9]{64}$/.test(record.sha256) || typeof record.path !== "string") throw new Error(`The verified junction is missing its ${key} identity.`);
			const input = join(parent, basename(record.path));
			if (await materialMeshFileHash(input, signal) !== record.sha256) throw new Error(`The verified junction ${key} changed.`);
			await copyFile(input, join(target, output), constants.COPYFILE_EXCL);
			if (await materialMeshFileHash(join(target, output), signal) !== record.sha256) throw new Error("A junction asset changed while copying.");
		}
		await copyFile(file, join(target, "receipt.json"), constants.COPYFILE_EXCL);
		if (await materialMeshFileHash(join(target, "receipt.json"), signal) !== selection.receiptSha256) throw new Error("The junction receipt changed while copying.");
		await writeFile(join(target, "native-strict.log"), strict, { flag: "wx" });
		let continuousProofFile: string | undefined;
		let normalizedKernelFile: string | undefined;
		if (receipt.contract === "two-solid-source-ownership") {
			const kernel = receipt.candidate.normalizedKernel;
			if (kernel) {
				normalizedKernelFile = join(target, "normalized-kernel.brep");
				await copyFile(join(parent, basename(kernel.path)), normalizedKernelFile, constants.COPYFILE_EXCL);
				if (await materialMeshFileHash(normalizedKernelFile, signal) !== kernel.sha256) throw new Error("The normalized ownership kernel changed while freezing.");
			}
			continuousProofFile = join(target, "continuous-proof.json");
			await copyFile(join(parent, basename(receipt.continuousProof.path)), continuousProofFile, constants.COPYFILE_EXCL);
			if (await materialMeshFileHash(continuousProofFile, signal) !== receipt.continuousProof.sha256) throw new Error("The continuous ownership proof changed while freezing.");
			for(const [asset,output]of [[receipt.meshChecks.materialOwnership,"native-material-audit.json"],[receipt.candidate.nativeSamples,"native-material-samples.ndjson"],[receipt.candidate.nativeSampleMetadata,"native-material-samples.json"],[receipt.candidate.combinedStrictLog,"native-combined.log"]] as const){
				await copyFile(join(parent,basename(asset.path)),join(target,output),constants.COPYFILE_EXCL);
				if(await materialMeshFileHash(join(target,output),signal)!==asset.sha256)throw new Error("An ownership proof asset changed while freezing.");
			}
		}
		prepared.push({ receiptFile: join(target, "receipt.json"), receiptSha256: selection.receiptSha256,
			brepFile: join(target, "candidate-local.brep"), regionMapFile: join(target, "region-map.json"), meshFile: join(target, "mesh-si.msh"), ...(continuousProofFile && {continuousProofFile}), ...(normalizedKernelFile && {normalizedKernelFile}) });
	}
	if (prepared.length) await writeFile(join(caseDir, ".thermal/junction-grafts.json"), JSON.stringify(prepared), { flag: "wx" });
	return prepared;
}
