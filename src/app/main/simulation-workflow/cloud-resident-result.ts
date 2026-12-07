import { basename, join } from "node:path";
import type { CloudInputManifest, CloudResultManifest } from "../../../engine/cloud-handoff/contract.ts";
import type { CloudMeshFile } from "../../../engine/cloud-handoff/mesh-contract.ts";
import { cloudDigest, copyCloudFile } from "./cloud-files.ts";
import { checkFoamMeshFile } from "./cloud-mesh-recipe.ts";
import type { ResidentCloudSource } from "./cloud-mesh.ts";

export function checkedResidentResultMesh(source: ResidentCloudSource, input: CloudInputManifest, result: CloudResultManifest) {
	const reference = input.residentSource;
	if (reference?.meshJobId !== source.input.handoffId || reference.receiptSha256 !== source.receiptSha256 ||
		input.identity.attempt !== reference.meshJobId || input.identity.meshHash !== reference.receiptSha256 ||
		input.identity.caseHash !== source.hash || input.identity.fingerprint !== source.input.identity.setupFingerprint)
		throw new Error("The full return no longer matches the approved retained mesh.");
	const expected = new Map(source.receipt.files.map(file => ["case/" + file.path, file]));
	const topology = result.files.filter(file => typeof file?.path === "string" && file.path.split("/").includes("polyMesh"));
	if (topology.length !== expected.size || new Set(topology.map(file => file.path)).size !== expected.size ||
		topology.some(file => {
			const checked = expected.get(file.path);
			return !checked || checked.sha256 !== file.sha256 || checked.bytes !== file.bytes;
		})) throw new Error("The returned topology differs from the accepted resident mesh.");
	return expected;
}

export async function copyResidentResultMesh(root: string, stage: string, topology: ReadonlyMap<string, CloudMeshFile>, signal = new AbortController().signal) {
	for (const [path, expected] of topology) {
		signal.throwIfAborted();
		await copyCloudFile(root, stage, path, expected.path);
		const copied = await cloudDigest(stage, expected.path, signal);
		if (copied.size !== expected.bytes || copied.sha256 !== expected.sha256)
			throw new Error("The returned resident mesh changed during local import.");
		await checkFoamMeshFile(join(stage, expected.path), basename(expected.path), signal);
	}
}
