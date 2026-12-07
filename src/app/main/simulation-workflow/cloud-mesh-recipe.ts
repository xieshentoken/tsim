import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CLOUD_MESH_INPUT_FILES, MESH_INPUT_FORMAT, MESH_RESULT_FORMAT, type CloudMeshInput, type CloudMeshResult } from "../../../engine/cloud-handoff/mesh-contract.ts";
import { stable } from "../../../engine/export/snapshot.ts";
import type { MeshPlan } from "../../../engine/templates/blockmesh.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import { cloudTree } from "./cloud-files.ts";
import { digestPattern, sha256 } from "./execution-store.ts";

const identifier = /^[A-Za-z_]\w*$/;
const MAX_MANIFEST_BYTES = 8 * 1024 ** 2;
const MAX_RETURN_BYTES = 20 * 1024 ** 3;
const CORE_MESH_FILES = ["points", "faces", "owner", "neighbour", "boundary"];
const meshFiles = new Set([...CORE_MESH_FILES, "cellZones", "faceZones", "pointZones", "pointRegionAddressing",
	"faceRegionAddressing", "cellRegionAddressing", "boundaryRegionAddressing"]);

export function cloudMeshProblem(spec: SimulationSpec): string | undefined {
	if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || spec.mechanics || spec.rve || spec.sweep ||
		spec.physics.time.kind !== "steady" || spec.runtime.distribution !== "esi" || spec.runtime.version !== "v2512")
		return "Cloud meshing requires a reviewed STEP and a single steady thermal OpenCFD v2512 Case.";
	if (spec.fluidDomain?.kind === "coverPlate" || spec.fluidDomain?.kind === "internalChannels" ||
		spec.boundaries.some(boundary => ["faceGroup", "cadPatch", "port"].includes(boundary.where.kind)))
		return "Cloud box-grid meshing supports axis-aligned bodies and plane or exterior boundaries.";
}

export function checkMeshPlan(plan: MeshPlan, spec: SimulationSpec): void {
	if (plan.mesher !== "blockMesh" || !Number.isSafeInteger(plan.cells) || plan.cells < 1 || plan.cells > spec.mesh.maxCells ||
		!plan.structuredGeometry || spec.boundaries.some(boundary => !Object.hasOwn(plan.patchTypes, boundary.id)) ||
		!plan.regions.length || new Set(plan.regions.map(region => region.name)).size !== plan.regions.length ||
		plan.regions.some(region => !identifier.test(region.name) || !Number.isSafeInteger(region.cells) || region.cells < 1 ||
			region.patches.some(patch => !identifier.test(patch))))
		throw new Error("The native blockMesh recipe has invalid regions, patch names, or exceeds the approved cell limit.");
}

export const meshInputFingerprint = (manifest: Omit<CloudMeshInput, "inputFingerprint">) =>
	sha256(stable({ identity: manifest.identity, meshPolicy: manifest.meshPolicy, files: manifest.files }));

export async function readMeshManifest<T>(dir: string, name: string): Promise<{ value: T; hash: string }> {
	const path = join(dir, name), info = await lstat(path);
	if (!info.isFile() || info.nlink !== 1 || info.size > MAX_MANIFEST_BYTES || info.size < 2) throw new Error("The cloud mesh manifest is invalid.");
	const raw = await readFile(path);
	return { value: JSON.parse(raw.toString("utf8")) as T, hash: sha256(raw) };
}

export function checkInputManifest(input: CloudMeshInput, id: string, fingerprint: string): void {
	if (input?.format !== MESH_INPUT_FORMAT || input.handoffId !== id || input.identity?.setupFingerprint !== fingerprint ||
		!digestPattern.test(input.identity?.recipeHash) || !Array.isArray(input.files) ||
		JSON.stringify(input.files.map(file => file.path)) !== JSON.stringify(CLOUD_MESH_INPUT_FILES) || input.inputFingerprint !== meshInputFingerprint(input))
		throw new Error("The locally reviewed cloud mesh package changed.");
}

export async function checkedMeshReturn(dir: string, input: CloudMeshInput, signal: AbortSignal) {
	const names = await cloudTree(dir, signal);
	const { value: returned, hash } = await readMeshManifest<CloudMeshResult>(dir, "result-manifest.json");
	if (returned?.format !== MESH_RESULT_FORMAT || returned.state !== "meshed" || returned.openfoam !== "OpenCFD-v2512" ||
		returned.handoffId !== input.handoffId || returned.inputFingerprint !== input.inputFingerprint || !Array.isArray(returned.files))
		throw new Error("The returned mesh does not match the approved job.");
	const allowed = new Set(input.meshPolicy.regions.flatMap(region => [...meshFiles].map(name => `constant/${region}/polyMesh/${name}`)));
	const observed = new Set<string>();
	let bytes = 0;
	for (const file of returned.files) {
		if (!allowed.has(file?.path) || observed.has(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 32 ||
			(file.path.endsWith("/boundary") && file.bytes > 4 * 1024 ** 2) || !digestPattern.test(file.sha256) || (bytes += file.bytes) > MAX_RETURN_BYTES) throw new Error("The returned mesh contains an unapproved file.");
		observed.add(file.path);
	}
	if (JSON.stringify(names) !== JSON.stringify([...observed, "result-manifest.json"].sort()) ||
		input.meshPolicy.regions.some(region => CORE_MESH_FILES.some(name => !observed.has(`constant/${region}/polyMesh/${name}`))))
		throw new Error("The returned mesh files or regions are incomplete.");
	return { returned, hash };
}

/** Remote files are ASCII OpenFOAM mesh lists. Reject dictionary directives before native utilities read them. */
export async function checkFoamMeshFile(filename: string, objectName: string, signal: AbortSignal): Promise<void> {
	let header = "", checked = false;
	for await (const data of createReadStream(filename, { signal })) {
		const chunk = data.toString("latin1");
		if (/[#$\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\xff]/.test(chunk)) throw new Error("A returned mesh file contains an OpenFOAM directive or binary data.");
		if (checked) continue;
		header += chunk;
		const match = /\bFoamFile\s*\{([^}]+)\}/.exec(header);
		if (match) {
			if (!/\bformat\s+ascii\s*;/.test(match[1]) || !new RegExp(`\\bobject\\s+${objectName}\\s*;`).test(match[1]))
				throw new Error("A returned mesh file has an unexpected OpenFOAM header.");
			checked = true;
		} else if (header.length > 8192) throw new Error("A returned mesh file has no bounded OpenFOAM header.");
	}
	if (!checked) throw new Error("A returned mesh file has no OpenFOAM header.");
}
