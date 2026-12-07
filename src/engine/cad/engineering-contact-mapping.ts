/** Contact audit of an accepted engineering Case. Never creates a review-grid manifest. */
import { createHash } from "node:crypto";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "typebox/value";
import { SimulationSpec } from "../../spec/schema.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { assertMaterialMeshAcceptance, assessMaterialMesh, materialMeshFileHash, materialMeshSnapshot, type CadMaterialMesh, type MaterialMeshAcceptance } from "./material-mesh-acceptance.ts";
import { inspectedSource } from "./inspection-cache.ts";
import { projectStepFile } from "./project-diagnostics.ts";
import { auditCandidateContactMapping, type CandidateContactMappingOptions } from "./candidate-contact-mapping.ts";
import type { ContactMeshContext } from "./contact-mesh-context.ts";
import type { MeshReport } from "../types.ts";
export interface EngineeringCaseContactMappingOptions extends CandidateContactMappingOptions {
	/** The hash of the engineering mesh explicitly selected in the desktop. */
	expectedNativeMeshSha256:string;
}
const sha=(data:string|Buffer)=>createHash("sha256").update(data).digest("hex");
const json=async(file:string,signal?:AbortSignal)=>JSON.parse((await readNativeMeshFile(file,4*1024*1024,signal)).toString());

export async function engineeringContactMeshContext(opts:EngineeringCaseContactMappingOptions):Promise<ContactMeshContext> {
	const {signal}=opts,caseDir=await realpath(opts.caseDir);
	if(!/^[a-f0-9]{64}$/.test(opts.expectedNativeMeshSha256))throw new Error("Select the current accepted engineering native mesh identity before auditing contacts.");
	try{await lstat(join(caseDir,"candidate-mesh.json"));throw new Error("A review grid cannot be audited as an accepted engineering Case.");}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
	if(!Value.Check(SimulationSpec,opts.spec)||opts.spec.geometry.kind!=="cad"||opts.spec.geometry.format!=="step"||!opts.spec.mesh.cadBoundaryRefinement)throw new Error("An engineering contact audit requires the explicit CAD material remesh settings and their strict acceptance.");
	const meta=await json(join(caseDir,".thermal/case.json"),signal),frozen=await json(join(caseDir,".thermal/cad-source.json"),signal),report=await json(join(caseDir,".thermal/mesh.json"),signal) as MeshReport;
	const acceptance=await json(join(caseDir,".thermal/material-mesh-acceptance.json"),signal) as MaterialMeshAcceptance;
	const settingsSha256=sha(JSON.stringify(opts.spec));
	if(!Value.Check(SimulationSpec,meta.spec)||sha(JSON.stringify(meta.spec))!==settingsSha256)throw new Error("The engineering Case settings differ from the current setup.");
	const source=await inspectedSource(opts.sourceFile,signal);
	if(source.sha256!==opts.sourceSha256||frozen.schemaVersion!==1||frozen.projectFile!==opts.spec.geometry.file||frozen.sha256!==source.sha256||frozen.sizeBytes!==source.size||await realpath(projectStepFile(opts.projectDir,frozen.projectFile))!==source.path)throw new Error("The engineering Case frozen STEP differs from the current source.");
	if(!Array.isArray(meta.plan?.regions)||!meta.plan.regions.length||meta.plan.regions.some((r:{name:string;cells:number})=>!r||typeof r.name!=="string"||!Number.isSafeInteger(r.cells)||r.cells<1))throw new Error("The engineering Case has no complete native mesh plan.");
	const regions=meta.plan.regions as Array<{name:string;kind:string;cells:number}>;
	if(new Set(regions.map(r=>r.name)).size!==regions.length||!Number.isSafeInteger(report.cells)||report.cells!==regions.reduce((sum,r)=>sum+r.cells,0)||meta.plan.cells!==report.cells||!Array.isArray(report.regions)||report.regions.length!==regions.length||regions.some(r=>!report.regions.some(other=>other.name===r.name&&other.kind===r.kind&&other.cells===r.cells)))throw new Error("The engineering Case native cell and region inventories differ from its mesh plan.");
	if(report.checkMeshPassed!==true||report.problems?.length!==0||report.quality?.mode!=="strict"||report.quality.passed!==true||report.quality.exitCode!==0||report.quality.problems?.length!==0||!Array.isArray(report.quality.regions)||report.quality.regions.length!==regions.length||regions.some(r=>!report.quality!.regions.some(other=>other.name===r.name&&other.status==="passed"&&other.cells===r.cells)))throw new Error("Every engineering region must have current full native strict acceptance.");
	await assertMaterialMeshAcceptance(caseDir,opts.spec,regions.map(r=>r.name),signal);
	if(acceptance.nativeMeshSha256!==opts.expectedNativeMeshSha256||acceptance.settingsSha256!==settingsSha256||acceptance.sourceSha256!==source.sha256)throw new Error("The selected engineering source, settings or native mesh identity changed.");
	const material=await json(join(caseDir,".thermal/cad-material-mesh.json"),signal) as CadMaterialMesh;
	const assessed=assessMaterialMesh(opts.spec,material,report.quality,acceptance.nativeMeshSha256,await materialMeshFileHash(join(caseDir,"mesh.msh"),signal));
	if(!assessed.passed)throw new Error(`Engineering material/source coverage is unresolved: ${assessed.problems.join(" ")}`);
	const sealedFiles=[".thermal/material-mesh-acceptance.json",".thermal/mesh.json"],sealed=await Promise.all(sealedFiles.map(async file=>sha(await readNativeMeshFile(join(caseDir,file),4*1024*1024,signal))));
	return {kind:"engineering-case",caseDir,settingsSha256,manifest:{sourceHash:source.sha256,regions:regions.map(r=>({name:r.name,bodyId:r.name,kind:r.kind}))},snapshot:async signal=>{
		for(const [i,file] of sealedFiles.entries())if(sha(await readNativeMeshFile(join(caseDir,file),4*1024*1024,signal))!==sealed[i])throw new Error("Engineering strict or material acceptance changed during contact auditing.");
		const hash=await materialMeshSnapshot(caseDir,regions.map(r=>r.name),signal);if(hash!==opts.expectedNativeMeshSha256)throw new Error("The accepted engineering native mesh changed during contact auditing.");return {hash};
	}};
}

export async function auditEngineeringCaseContactMapping(opts:EngineeringCaseContactMappingOptions) {
	const context=await engineeringContactMeshContext(opts);
	const result=await auditCandidateContactMapping(opts,context);
	// Re-enter the engineering gate at return, including the caller's current
	// settings and source identity. Neither a candidate manifest nor a receipt
	// copied from a different case can satisfy this gate.
	await engineeringContactMeshContext(opts);
	if(result.meshIdentity?.kind!=="engineering-case"||result.meshIdentity.nativeMeshSha256!==opts.expectedNativeMeshSha256)throw new Error("Engineering contact mapping returned a different native mesh identity.");
	await writeFile(join(result.evidenceDirectory,"engineering-case-identity.json"),JSON.stringify({schemaVersion:1,kind:"engineering-case",caseDir:context.caseDir,sourceSha256:opts.sourceSha256,settingsSha256:context.settingsSha256,nativeMeshSha256:opts.expectedNativeMeshSha256,readOnly:true},null,2));
	return result;
}
