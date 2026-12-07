import { lstatSync, openSync, readSync, closeSync, constants } from "node:fs";
import { basename, join } from "node:path";
import { selectProjectCase } from "../../../engine/case-library.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import type { CaseMeta } from "../../../engine/analysis.ts";
import type { MeshReport } from "../../../engine/types.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import { digestPattern, jsonHash, readNativeJson, type ExecutionRecord } from "./execution-store.ts";

export async function readReceivedMesh(project: string, candidateId: string, priorDir: string, previous: ExecutionRecord,
	spec: SimulationSpec, sourceSha256: string, signal: AbortSignal) {
	if (!/^[\w-]{1,128}$/.test(candidateId) || candidateId === basename(priorDir))
		throw new Error("Select the ID of a different project Case.");
	if (spec.geometry.kind !== "cad" || spec.fluidDomain?.kind !== "coverPlate" || spec.runtime.version !== "v2512" ||
		spec.runtime.distribution !== "esi" || previous.meshFailure?.sourceSha256 !== sourceSha256)
		throw new Error("The saved Case must match the STEP of a previous native mesh attempt and the v2512 cover-plate setup.");
	const { dir, entry } = selectProjectCase(project, { caseId: candidateId });
	if (entry.status !== "meshed" || entry.runId) throw new Error("Choose a mesh-checked Case awaiting a solve.");
	const candidate = readNativeJson(join(dir, ".thermal", "case.json")).value as CaseMeta;
	const report = readNativeJson(join(dir, ".thermal", "mesh.json")).value as MeshReport;
	const origin = readNativeJson(join(dir, ".thermal", "mesh-trial.json")).value as { stepSha256?: string; hashes?: Record<string, string> };
	const baseline = readNativeJson(join(priorDir, ".thermal", "case.json"));
	const trusted = baseline.value as CaseMeta;
	if (previous.caseHash && previous.caseHash !== baseline.hash) throw new Error("The source attempt's Case metadata changed.");
	if (origin.stepSha256 !== sourceSha256 || jsonHash(candidate.spec) !== jsonHash(spec) || jsonHash(trusted.spec) !== jsonHash(spec))
		throw new Error("The candidate does not match the approved STEP and simulation settings.");
	if (report.checkMeshPassed !== true || report.quality?.mode !== "strict" || !report.quality.passed ||
		!Number.isSafeInteger(report.cells) || report.cells <= 0 || report.cells > spec.mesh.maxCells)
		throw new Error("The candidate lacks an eligible strict mesh result.");
	const plan = trusted.plan;
	if (plan.mesher !== "gmshToFoam" || plan.mshFile !== "mesh.msh" || !plan.interfaces.length ||
		!plan.regions.every(row => /^[a-zA-Z_]\w*$/.test(row.name) && row.patches.every(name => /^[a-zA-Z_]\w*$/.test(name))))
		throw new Error("The native attempt lacks a supported Gmsh region and patch plan.");
	const file = join(dir, "mesh.msh");
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size < 32 || stat.size > 2 * 1024 ** 3)
		throw new Error("Expected a regular Gmsh mesh under 2 GiB.");
	const bytes = Buffer.alloc(80);
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const count = readSync(fd, bytes, 0, bytes.length, 0);
		if (!/^\$MeshFormat\r?\n2\.2\s+0\s+8\r?\n\$EndMeshFormat\r?\n/.test(bytes.toString("ascii", 0, count)))
			throw new Error("Expected the ASCII Gmsh 2.2 mesh produced by this workflow.");
	} finally { closeSync(fd); }
	const mesh = await inspectedSource(file, signal);
	if (mesh.path !== file || !digestPattern.test(origin.hashes?.["mesh.msh"] ?? "") || origin.hashes?.["mesh.msh"] !== mesh.sha256)
		throw new Error("The submitted mesh differs from the source receipt.");
	return { file, sha256: mesh.sha256, plan };
}
