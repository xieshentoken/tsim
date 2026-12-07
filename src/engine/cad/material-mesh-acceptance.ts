import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { readFile } from "node:fs/promises";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { StrictMeshQuality } from "../foam/mesh-quality.ts";
import { candidateFileSignature } from "../foam/candidate-mesh-identity.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { assertCurrentOwnershipProof } from "./ownership-proof-file.ts";

export type CadBoundaryRefinement = NonNullable<SimulationSpec["mesh"]["cadBoundaryRefinement"]>;
export interface CadMaterialMesh {
	schemaVersion: 1;
	method: "cad-shared-surface-tetrahedra";
	sourceSha256: string;
	mshSha256: string;
	regions: Array<{ region: string; sourceBodyIndices: number[]; volumeTags: number[]; cells: number; sourceVolumeMm3: number | null; cadVolumeMm3: number; meshVolumeMm3: number; relativeVolumeError: number }>;
	interfaces: Array<{ regions: [string, string]; surfaceTags: number[]; triangles: number; cadAreaMm2: number; meshAreaMm2: number; relativeAreaError: number }>;
}
export interface MaterialMeshAcceptance {
	schemaVersion: 1;
	method: "cad-material-native-strict";
	sourceSha256: string;
	settingsSha256: string;
	nativeMeshSha256: string;
	passed: boolean;
	problems: string[];
	maxRelativeVolumeError: number;
	maxRelativeInterfaceAreaError: number;
}

export async function materialMeshFileHash(file: string, signal?: AbortSignal): Promise<string> {
	const before = await candidateFileSignature(file), hash = createHash("sha256");
	for await (const chunk of createReadStream(file, { signal })) { signal?.throwIfAborted(); hash.update(chunk); }
	if (before !== await candidateFileSignature(file)) throw new Error("Material mesh input changed while hashing.");
	return hash.digest("hex");
}

/** Bind strict results to the generated CAD mesh, settings, and all actual native region files. */
export async function materialMeshSnapshot(caseDir: string, regions: string[], signal?: AbortSignal, includeOwnership=true): Promise<string> {
	if (!regions.length || new Set(regions).size !== regions.length || regions.some(name => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))) throw new Error("Invalid material mesh region inventory.");
	const files = [".thermal/case.json", ".thermal/cad-source.json", ".thermal/cad-material-mesh.json", "mesh.msh", "constant/regionProperties", "system/controlDict"];
	const verifiedProofSignatures = new Map<string,string>();
	if(includeOwnership)files.push(".thermal/native-material-samples.json", ".thermal/native-material-samples.ndjson", ".thermal/material-ownership.json");
	const meta = JSON.parse(await readFile(join(caseDir, ".thermal/case.json"), "utf8"));
	let consumed = new Set<string>();
	if (meta.spec?.mesh?.pairedReplacement) {
		const manifest = ".thermal/paired-replacement.json";
		const selection = JSON.parse((await readNativeMeshFile(join(caseDir, manifest), 2 * 1024 * 1024, signal)).toString("utf8"));
		const folder = relative(caseDir, join(selection.receiptFile, ".."));
		if (isAbsolute(folder) || !folder.startsWith(".thermal/paired-replacement/") || folder.includes("..") || selection.receiptSha256 !== meta.spec.mesh.pairedReplacement.receiptSha256) throw new Error("Invalid frozen paired CAD input.");
		const receiptFile = join(folder, "receipt.json");
		if (await materialMeshFileHash(join(caseDir, receiptFile), signal) !== selection.receiptSha256) throw new Error("Frozen paired CAD receipt changed.");
		const receipt = JSON.parse((await readNativeMeshFile(join(caseDir, receiptFile), 4 * 1024 * 1024, signal)).toString("utf8"));
		if (receipt.contract !== "paired-source-replacement" || receipt.canAdopt !== true || receipt.checks?.wholePairCoverage?.complete !== true) throw new Error("The frozen paired CAD revision has incomplete coverage.");
		consumed = new Set(receipt.patches.map((p: {receiptSha256:string}) => p.receiptSha256));
		files.push(manifest, receiptFile, join(folder, "candidate-pair.brep"), join(folder, "region-map.json"));
		for (const [key, name] of [["brep", "candidate-pair.brep"], ["regionMap", "region-map.json"]] as const)
			if (await materialMeshFileHash(join(caseDir, folder, name), signal) !== receipt.candidate[key].sha256) throw new Error("Frozen paired native geometry changed.");
	}
	const pending = meta.spec?.mesh?.junctionRepairs?.filter((s: {receiptSha256:string}) => !consumed.has(s.receiptSha256));
	if (pending?.length) {
		const manifest = ".thermal/junction-grafts.json";
		const grafts = JSON.parse((await readNativeMeshFile(join(caseDir, manifest), 2 * 1024 * 1024, signal)).toString("utf8")) as Array<{receiptFile:string;continuousProofFile?:string;normalizedKernelFile?:string}>;
		if (grafts.length !== pending.length) throw new Error("Junction graft input inventory changed.");
		files.push(manifest);
		for (const graft of grafts) {
			const folder = relative(caseDir, join(graft.receiptFile, ".."));
			if (isAbsolute(folder) || !folder.startsWith(".thermal/junction-grafts/") || folder.includes("..")) throw new Error("Invalid frozen junction graft directory.");
			files.push(...["receipt.json", "candidate-local.brep", "region-map.json", "mesh-si.msh", "native-strict.log"].map(file => join(folder, file)));
			if (graft.normalizedKernelFile) files.push(join(folder, "normalized-kernel.brep"));
			if(graft.continuousProofFile){
				const receiptFile=join(folder,"receipt.json"),proofFile=join(folder,"continuous-proof.json");
				verifiedProofSignatures.set(receiptFile,await candidateFileSignature(join(caseDir,receiptFile)));
				verifiedProofSignatures.set(proofFile,await candidateFileSignature(join(caseDir,proofFile)));
				const receipt=JSON.parse((await readNativeMeshFile(join(caseDir,receiptFile),4*1024*1024,signal)).toString("utf8"));
				try{await assertCurrentOwnershipProof(join(caseDir,proofFile),receipt.continuousProof?.sha256,
					meta.spec.mesh.cadBoundaryRefinement?.sourceSha256,receipt.source?.brepSha256,signal);}
				catch(error){signal?.throwIfAborted();throw new Error(`This CAD material mesh needs current source ownership proof before solving or export: ${error instanceof Error?error.message:String(error)}`,{cause:error});}
				files.push(...["continuous-proof.json","native-material-audit.json","native-material-samples.ndjson","native-material-samples.json","native-combined.log"].map(file=>join(folder,file)));
			}
		}
	}
	for (const region of ["", ...[...regions].sort()]) for (const file of ["points", "faces", "owner", "neighbour", "boundary"])
		files.push(join("constant", region, "polyMesh", file));
	const hash = createHash("sha256");
	const signatures = new Map<string, string>();
	for (const file of files) {
		const signature=await candidateFileSignature(join(caseDir,file));
		if(verifiedProofSignatures.has(file)&&verifiedProofSignatures.get(file)!==signature)throw new Error("Material mesh ownership proof changed while validating its current source version.");
		signatures.set(file, signature);
		hash.update(file + await materialMeshFileHash(join(caseDir, file), signal));
	}
	for (const [file, signature] of signatures) if (signature !== await candidateFileSignature(join(caseDir, file))) throw new Error("Material mesh inventory changed while sealing strict identity.");
	return hash.digest("hex");
}

export async function assertMaterialMeshAcceptance(caseDir: string, spec: SimulationSpec, regions: string[], signal?: AbortSignal): Promise<void> {
	if (!spec.mesh.cadBoundaryRefinement) return;
	const file = join(caseDir, ".thermal/material-mesh-acceptance.json");
	let receipt: MaterialMeshAcceptance;
	try { receipt = JSON.parse((await readNativeMeshFile(file, 2 * 1024 * 1024, signal)).toString("utf8")); }
	catch (error) { signal?.throwIfAborted(); throw new Error("This CAD material mesh has no readable strict material acceptance receipt.", { cause: error }); }
	const measured = await materialMeshSnapshot(caseDir, regions, signal);
	const settings = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
	const report = JSON.parse((await readNativeMeshFile(join(caseDir, ".thermal/mesh.json"), 2 * 1024 * 1024, signal)).toString("utf8"));
	const ownership = JSON.parse((await readNativeMeshFile(join(caseDir, ".thermal/material-ownership.json"), 4 * 1024 * 1024, signal)).toString("utf8"));
	if(ownership.schemaVersion!==1||ownership.method!=="original-cad-native-volume-centres-and-near-faces"||ownership.mode!=="complete"||ownership.sourceSha256!==spec.mesh.cadBoundaryRefinement.sourceSha256||ownership.passed!==true||ownership.complete!==true||ownership.mismatched!==0||ownership.uncertain!==0||ownership.coverage?.totalCells!==report.cells||ownership.coverage.checkedCellCentres!==report.cells||ownership.coverage.omittedCellCentres!==0||ownership.coverage.omittedNearBoundaryPoints!==0||ownership.matched!==ownership.coverage.checkedCellCentres+ownership.coverage.checkedNearBoundaryPoints)
		throw new Error("The final native mesh needs complete, unambiguous original-CAD centroid and near-boundary material classification.");
	if (receipt.schemaVersion !== 1 || !receipt.passed || receipt.problems?.length !== 0 || report.checkMeshPassed !== true || report.materialMeshAcceptance?.nativeMeshSha256 !== measured || !report.materialMeshAcceptance?.passed || receipt.method !== "cad-material-native-strict" || receipt.sourceSha256 !== spec.mesh.cadBoundaryRefinement.sourceSha256 || receipt.settingsSha256 !== settings || receipt.nativeMeshSha256 !== measured)
		throw new Error("This CAD material mesh needs current source, volume, contact-area and strict acceptance before solving or export.");
}

/** Relative errors are recalculated from measured values; saved summaries are not acceptance. */
export function assessMaterialMesh(spec: SimulationSpec, evidence: CadMaterialMesh, strict: StrictMeshQuality | undefined, nativeMeshSha256: string, mshSha256: string): MaterialMeshAcceptance {
	const request = spec.mesh.cadBoundaryRefinement;
	if (!request) throw new Error("CAD material mesh acceptance requires an explicit remesh request.");
	const problems: string[] = [];
	const positive = (n: number) => Number.isFinite(n) && n > 0;
	if (!positive(request.acceptance.volumeRelativeTolerance) || request.acceptance.volumeRelativeTolerance > .1 || !positive(request.acceptance.interfaceAreaRelativeTolerance) || request.acceptance.interfaceAreaRelativeTolerance > .1) problems.push("Explicit positive material-volume and interface-area tolerances up to 0.1 are required.");
	const indices = (xs: number[], nonempty = true) => Array.isArray(xs) && (!nonempty || xs.length > 0) && new Set(xs).size === xs.length && xs.every(n => Number.isSafeInteger(n) && n >= 0);
	if (evidence.schemaVersion !== 1 || evidence.method !== "cad-shared-surface-tetrahedra" || evidence.sourceSha256 !== request.sourceSha256 || evidence.mshSha256 !== mshSha256) problems.push("CAD material measurements do not match the frozen source and generated mesh.");
	if (!strict?.passed || strict.mode !== "strict" || strict.exitCode !== 0 || strict.regions.some(row => row.status !== "passed")) problems.push("Every material region must pass the full native topology and geometry checks.");
	const names = new Set(evidence.regions.map(row => row.region));
	if (!evidence.regions.length || names.size !== evidence.regions.length || strict?.regions.length !== names.size || strict.regions.some(row => !names.has(row.name))) problems.push("CAD and strict region inventories do not match exactly.");
	let maxRelativeVolumeError = 0, maxRelativeInterfaceAreaError = 0;
	const sourceIndices = new Set<number>();
	for (const row of evidence.regions) {
		const actual = strict?.regions.find(region => region.name === row.region);
		if (!indices(row.volumeTags) || !indices(row.sourceBodyIndices, false) || !positive(row.cadVolumeMm3) || !positive(row.meshVolumeMm3) || !Number.isSafeInteger(row.cells) || row.cells < 1 || actual?.cells !== row.cells)
			problems.push(`Material ${row.region} has incomplete native cell or CAD lineage measurements.`);
		for (const index of row.sourceBodyIndices) { if (sourceIndices.has(index)) problems.push(`Source body ${index} has multiple material owners.`); sourceIndices.add(index); }
		if (row.sourceBodyIndices.length > 1) problems.push(`Material ${row.region} groups multiple source bodies; per-body mesh-volume acceptance requires separate source regions.`);
		if (row.sourceBodyIndices.length && !positive(row.sourceVolumeMm3!)) problems.push(`Material ${row.region} has no measured source volume.`);
		const source = row.sourceVolumeMm3 ?? row.cadVolumeMm3;
		const error = positive(source) && positive(row.meshVolumeMm3) ? Math.abs(row.meshVolumeMm3 / source - 1) : Infinity;
		maxRelativeVolumeError = Math.max(maxRelativeVolumeError, error);
		if (error > request.acceptance.volumeRelativeTolerance) problems.push(`Material ${row.region} volume error ${error} exceeds ${request.acceptance.volumeRelativeTolerance}.`);
	}
	if (spec.geometry.kind === "cad") for (const body of spec.geometry.bodies) {
		if (body.role !== "ignore" && !evidence.regions.some(row => row.region === body.id && row.sourceBodyIndices.length)) problems.push(`Source material ${body.id} is not represented by native CAD body tags.`);
	}
	const pairs = new Set<string>();
	for (const row of evidence.interfaces) {
		const pair = [...row.regions].sort().join(":");
		if (row.regions.length !== 2 || row.regions[0] === row.regions[1] || row.regions.some(region => !names.has(region)) || pairs.has(pair) || !indices(row.surfaceTags) || !Number.isSafeInteger(row.triangles) || row.triangles < 1) problems.push("Shared CAD surface lineage is incomplete or duplicated.");
		pairs.add(pair);
		const error = positive(row.cadAreaMm2) && positive(row.meshAreaMm2) ? Math.abs(row.meshAreaMm2 / row.cadAreaMm2 - 1) : Infinity;
		maxRelativeInterfaceAreaError = Math.max(maxRelativeInterfaceAreaError, error);
		if (error > request.acceptance.interfaceAreaRelativeTolerance) problems.push(`Interface ${pair} area error ${error} exceeds ${request.acceptance.interfaceAreaRelativeTolerance}.`);
	}
	for (const scope of request.scopes) if (!pairs.has([...scope.regions].sort().join(":"))) problems.push(`Requested CAD interface ${scope.regions.join("/")} is absent from the mesh.`);
	return { schemaVersion: 1, method: "cad-material-native-strict", sourceSha256: request.sourceSha256,
		settingsSha256: createHash("sha256").update(JSON.stringify(spec)).digest("hex"), nativeMeshSha256, passed: !problems.length,
		problems, maxRelativeVolumeError, maxRelativeInterfaceAreaError };
}
