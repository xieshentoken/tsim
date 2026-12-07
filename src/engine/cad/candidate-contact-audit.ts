/** Read-only, source-based audit of candidate solid-solid faces. No contact-law adoption. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, writeFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Home } from "../../platform/home.ts";
import { childEnv } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { candidateContactMeshContext, type ContactMeshContext } from "./contact-mesh-context.ts";
import { contactFaceKey } from "../../spec/face-contact.ts";
import { measuredContactPolygon } from "../foam/contact-polyhedron.ts";
import { readNativeContactFaces } from "../foam/candidate-contact-faces.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { readBoundary } from "../foam/mesh-interfaces.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";
import { inspectedSource, sameInspectedSource } from "./inspection-cache.ts";
import { cadNameMatches } from "./plan.ts";
import { appCadEnvironment } from "./runtime.ts";
import { cachedSourceInspection, findGeometryWorker } from "./worker.ts";

export interface SourceContactAudit {
	schemaVersion: 1;
	method: "occt-axis-ray-native-face-centres-v1" | "occt-normal-ray-native-polyhedra-v2";
	sourceSha256: string;
	candidateSha256: string;
	sourceBrepSha256: string;
	createdAt: string;
	numericalToleranceMm: number;
	caseDir: string;
	file: string;
	coverage: { totalFaces: number; auditedFaces: number; complete: boolean; samplingStride: number; totalAreaMm2?: number; auditedAreaMm2: number };
	categories: Record<string, number>;
	gapSigns: Record<string, number>;
	pairs: Array<{ regions: [string,string]; bodyIds: [string,string]; totalFaces: number; auditedFaces: number; categories: Record<string,number>; gapSigns: Record<string,number>; minGapMm?: number; maxGapMm?: number; belowToleranceNonzeroFaces?: number; witnesses: Array<Record<string,unknown>> }>;
	limits: string[];
}
export interface CandidateContactAuditOptions {
	home: Home;
	projectDir: string;
	sourceFile: string;
	sourceSha256: string;
	spec: SimulationSpec;
	caseDir: string;
	outputParent: string;
	geometryWorkerPath?: string;
	maxFaces?: number;
	signal?: AbortSignal;
	onProgress?(message: string): void;
}
const run = promisify(execFile);
const numericalToleranceMm = 1e-7;

export async function auditCandidateContacts(opts: CandidateContactAuditOptions, context?: ContactMeshContext): Promise<SourceContactAudit> {
	const { signal, onProgress } = opts;
	const caseDir = await realpath(opts.caseDir);
	if (opts.spec.geometry.kind !== "cad" || opts.spec.geometry.format !== "step") throw new Error("A source STEP and its current named solid assignments are required.");
	const maxFaces = opts.maxFaces ?? 100_000;
	if (!Number.isSafeInteger(maxFaces) || maxFaces < 1 || maxFaces > 250_000) throw new Error("Contact audit face budget must be between 1 and 250,000.");
	const source = await inspectedSource(opts.sourceFile, signal);
	if (source.sha256 !== opts.sourceSha256) throw new Error("The source STEP changed before contact audit.");
	const mesh = context ?? await candidateContactMeshContext(caseDir,signal);
	if(mesh.caseDir!==caseDir)throw new Error("Contact mesh context belongs to a different native case.");
	const manifest = mesh.manifest;
	if (manifest.sourceHash !== source.sha256 || !Array.isArray(manifest.regions)) throw new Error("The candidate is not bound to this STEP.");
		onProgress?.(`Hashing the immutable ${mesh.kind==="engineering-case"?"engineering Case":"candidate mesh"} before contact audit…`);
	const before = await mesh.snapshot(signal);
	await mkdir(opts.outputParent,{recursive:true});
	const work = await mkdtemp(join(opts.outputParent,"contact-audit-"));
	const script = [opts.geometryWorkerPath,join(import.meta.dirname,"worker.py")].find((path):path is string=>!!path&&existsSync(path));
	const worker = script && findGeometryWorker(opts.home,script);
	if (!script || !worker) throw new Error("The application CAD worker is unavailable.");
	const inventory = cachedSourceInspection(source,join(opts.projectDir,".thermal/geometry")) ?? await worker.inspect(opts.sourceFile,work,{signal});
	// Diagnostics must retain overlapping source solids so their gaps can be reported.
	// Preparation still uses mapBodies and its unchanged geometry/overlap gates.
	const geometry = opts.spec.geometry;
	const owners = inventory.bodies.map(body => geometry.bodies.findIndex(entry => cadNameMatches(entry.cadName,body.cadName)));
	if (owners.some(owner => owner < 0)) throw new Error("A source body has no current assignment for the contact audit.");
	const bodies = geometry.bodies.flatMap((body,index) => body.role === "solid" ? [{id:body.id,indices:inventory.bodies.filter((_,i)=>owners[i]===index).map(body=>body.index)}] : []);
	if (bodies.some(body=>!body.indices.length)) throw new Error("A declared solid assignment has no native source body.");
	const assignments = manifest.regions.flatMap((row:{name:string;bodyId?:string;kind?:string})=>{
		const body = bodies.find(body=>body.id===(row.bodyId??row.name));
		return body ? [{region:row.name,bodyId:body.id,indices:body.indices,cadNames:body.indices.map(i=>inventory.bodies[i].cadName)}] : [];
	});
	if (new Set(assignments.map((row:{bodyId:string})=>row.bodyId)).size !== bodies.length) throw new Error("Candidate solid regions do not match the current source assignments.");
	const solidRegions = new Set<string>(assignments.map((row:{region:string})=>row.region));
	const allPatches = [];
	for (const assignment of assignments) {
		const patches = readBoundary((await readNativeMeshFile(join(caseDir,"constant",assignment.region,"polyMesh/boundary"),2*1024*1024,signal)).toString("utf8"));
		for (const patch of patches.values()) {
			const neighbour = patch.sampleRegion ?? (patch.name.startsWith("pair_") ? patch.name.slice(5) : undefined);
			if (neighbour && solidRegions.has(neighbour) && patch.count>0)
				allPatches.push({region:assignment.region,neighbour,patch:patch.name,first:patch.first,count:patch.count});
		}
	}
	const pairs = allPatches.filter(patch=>patch.region.localeCompare(patch.neighbour)<0);
	const totalFaces = pairs.reduce((sum,pair)=>sum+pair.count,0);
	const stride = Math.max(1,Math.ceil(totalFaces/Math.max(1,maxFaces-pairs.length)));
	const samplesFile = join(work,"native-face-centres.ndjson");
	await writeFile(samplesFile,"");
	let sampledFaces = 0;
	onProgress?.(`Reading ${totalFaces.toLocaleString()} native solid-solid boundary faces…`);
	const nativeFaces:Array<Record<string,unknown>&{region:string;neighbour:string;centreMm:number[];areaMm2:number;axis:number|null;direction:number|null;normal:number[]|null;ownerCell:number;cellCentreMm:number[]|null}>=[];
	for (const assignment of assignments) {
		const patches = allPatches.filter(pair=>pair.region===assignment.region).sort((a,b)=>a.first-b.first);
		if (!patches.length) continue;
		const faces=await readNativeContactFaces(caseDir,assignment.region,patches,stride,maxFaces,signal);
		for(const row of faces)nativeFaces.push({region:assignment.region,neighbour:row.patch.neighbour,patch:row.patch.patch,face:row.face,ownerCell:row.ownerCell,cellCentreMm:row.cellCentreMm,geometryKey:contactFaceKey(row.pointsMm),...measuredContactPolygon(row.pointsMm)});
	}
	const key=(row:typeof nativeFaces[number])=>JSON.stringify([...[row.region,row.neighbour].sort(),row.geometryKey]);
	const byGeometry=new Map<string,typeof nativeFaces>();
	for(const row of nativeFaces){const list=byGeometry.get(key(row))??[];list.push(row);byGeometry.set(key(row),list);}
	const rows=nativeFaces.filter(row=>row.region.localeCompare(row.neighbour)<0).map(row=>{
		const reverse=byGeometry.get(key(row))?.filter(other=>other.region===row.neighbour&&other.neighbour===row.region&&other.normal&&row.normal&&other.normal.every((v,i)=>Math.abs(v+row.normal![i])<1e-9));
		const {geometryKey:_,...measured}=row;
		return {...measured,neighbourCellCentreMm:reverse?.length===1?reverse[0].cellCentreMm:null,neighbourCell:reverse?.length===1?reverse[0].ownerCell:null};
	});
	sampledFaces=rows.length;
	if(sampledFaces>maxFaces)throw new Error("Contact face sampling exceeded its bounded budget.");
	await appendFile(samplesFile,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
	const env=appNumericEnvironment(opts.home,appCadEnvironment(opts.home,childEnv(opts.home)));
	env.GMSH_PYTHON_DIR??=join(opts.home.runtime,"gmsh/python");
	const python=join(opts.home.runtime,"python/bin/python3"),jobFile=join(work,"audit.job.json"),output=join(work,"contact-audit.json");
	const job={method:"occt-normal-ray-native-polyhedra-v2",bodies:assignments.flatMap((row:{region:string;indices:number[]})=>row.indices.map(index=>({index,region:row.region}))),sourceInspection:{overlapCheck:inventory.overlapCheck,overlaps:inventory.overlaps,geometryIssues:inventory.geometryIssues},work,cache:join(work,"cad-cache"),file:opts.sourceFile,sourceHash:source.sha256,inventory:inventory.bodies,assignments,pairs,samplesFile,output,
		candidateSha256:before.hash,caseDir,totalFaces,sampledFaces,stride,numericalToleranceMm};
	await writeFile(jobFile,JSON.stringify(job),{mode:0o600});
	onProgress?.("Regenerating the source-only BREP and verifying native body identities…");
	await run(python,["-I","-u",join(dirname(script),"cartesian_source.py"),jobFile],{env,signal,maxBuffer:1024*1024});
	onProgress?.(`Auditing ${sampledFaces.toLocaleString()} actual face centres against exact source rays…`);
	await run(python,["-I","-u",join(dirname(script),"candidate_contact_audit.py"),jobFile],{env,signal,maxBuffer:1024*1024});
	const after=await mesh.snapshot(signal);
	if(after.hash!==before.hash||!sameInspectedSource(source,await inspectedSource(opts.sourceFile,signal)))throw new Error("Source or candidate changed while auditing contacts. No audit attached.");
	const result=JSON.parse(await readFile(output,"utf8")) as SourceContactAudit;
	if(result.schemaVersion!==1||result.method!==job.method||result.sourceSha256!==source.sha256||result.candidateSha256!==before.hash||result.coverage.auditedFaces!==sampledFaces||result.coverage.totalFaces!==totalFaces)throw new Error("The native contact audit returned mismatched evidence.");
	return {...result,file:output};
}
