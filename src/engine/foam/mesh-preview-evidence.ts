import { createHash } from "node:crypto";
import { join } from "node:path";
import type { MeshReport } from "../types.ts";
import { meshPreviewInputBytes, readNativeMeshFile } from "./poly-mesh-ascii.ts";

const safeName = /^[\w-]{1,128}$/;
const meshFiles = ["boundary", "points", "owner", "neighbour", "faces"];

/** Seal only final native topology and the diagnostic label files used by the model window. */
export async function meshPreviewEvidenceHash(caseDir: string, report: MeshReport, signal?: AbortSignal, displayedFiles?: ReadonlyMap<string, string>): Promise<string> {
	if (!report.regions.length || report.regions.length > 64) throw new Error("No bounded final mesh inventory is available.");
	const files = new Set<string>();
	for (const { name } of report.regions) {
		if (!safeName.test(name)) throw new Error("Invalid saved OpenFOAM region.");
		for (const object of meshFiles) files.add(`constant/${name}/polyMesh/${object}`);
		for (const set of report.checks?.regions.find(region => region.name === name)?.sets ?? []) {
			if (safeName.test(set.name) && set.count <= 10_000 &&
				[`constant/${name}/polyMesh/sets/${set.name}`, `0/${name}/polyMesh/sets/${set.name}`].includes(set.file))
				files.add(set.file);
		}
	}
	const digest = createHash("sha256");
	let remaining = meshPreviewInputBytes;
	for (const file of [...files].sort()) {
		const bytes = await readNativeMeshFile(join(caseDir, file), remaining, signal);
		remaining -= bytes.length;
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const displayed = displayedFiles?.get(file);
		if (displayed && displayed !== sha256) throw new Error("The failed Case topology or diagnostic labels changed during mesh preview.");
		digest.update(JSON.stringify([file, sha256]));
	}
	return digest.digest("hex");
}
