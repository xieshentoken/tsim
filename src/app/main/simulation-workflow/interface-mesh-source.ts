import { join } from "node:path";
import type { ExecutionRecord } from "./execution-store.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";

/** Offer an engineering mesh only when its native and material checks refer to this setup. */
export function engineeringInterfaceMesh(project:string,record:ExecutionRecord|undefined,spec:SimulationSpec|undefined,settingsHash:string) {
	const mesh = record?.mesh;
	const accepted = mesh?.materialMeshAcceptance;
	const ownership = mesh?.materialOwnership;
	const refinement = spec?.mesh.cadBoundaryRefinement;
	if (!record || !spec || !refinement || record.specHash !== settingsHash || !mesh?.checkMeshPassed ||
		!mesh.quality?.passed || mesh.quality.mode !== "strict" || !mesh.quality.regions.length ||
		mesh.quality.regions.some(region => region.status !== "passed") ||
		!accepted?.passed || !ownership?.passed || !ownership.complete ||
		accepted.settingsSha256 !== settingsHash || accepted.sourceSha256 !== record.sourceSha256 ||
		ownership.sourceSha256 !== accepted.sourceSha256 || refinement.sourceSha256 !== accepted.sourceSha256 ||
		!/^[a-f0-9]{64}$/.test(accepted.nativeMeshSha256) || !/^[\w-]{1,128}$/.test(record.caseName)) return;
	return {
		id: record.caseName,
		caseDir: join(project,"cases",record.caseName),
		meshSha256: accepted.nativeMeshSha256,
		spec,
		regions: mesh.quality.regions.map(row => row.name),
	};
}
