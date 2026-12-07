/** General bounded native/source mapping. Outputs are outside the source case. */
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { contactMappingResources,curvedContactMappingResources } from "./contact-mapping-resources.ts";
import { auditCandidateContacts, type CandidateContactAuditOptions } from "./candidate-contact-audit.ts";
import { candidateContactMeshContext, type ContactMeshContext } from "./contact-mesh-context.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { readBoundary } from "../foam/mesh-interfaces.ts";
import { readHistoricalFoamList } from "../foam/historical-mesh-ascii.ts";
import { candidatePointRows, candidatePolygonRows } from "../foam/candidate-boundary-rows.ts";
import { contactFaceKey } from "../../spec/face-contact.ts";
import { contactFacetQuadrature } from "../foam/contact-facet-quadrature.ts";
import { findRuntime, shellQuote } from "../runtime.ts";
import { childEnv } from "../../platform/home.ts";
import { appCadEnvironment } from "./runtime.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";
import { inspectedSource } from "./inspection-cache.ts";
import { attachPlanarContactProofs, type PlanarContactProofReport } from "./planar-contact-map.ts";
import { buildContactMappingPreview, type MappingNativeFace, type MappingProbeReport, type MappingVoidReport } from "./contact-mapping.ts";
import { attachCurvedContactProofs, type CurvedContactProofReport } from "./curved-contact-map.ts";
export interface CandidateContactMappingOptions extends CandidateContactAuditOptions {
	selection: { regions: [string,string]; windowMm?: { min: [number,number,number]; max: [number,number,number] }; faceLabels?: number[] };
	conductivityWPerMK?: number;
	approvedOverlap?: { policy:"idealContact"; sourceSha256:string; regions:[string,string] };
	curvedCoverage?: {maxSubdivisionDepth?:0|1|2|3;divisions?:number;negativeProbeDivisions?:number;timeBudgetSeconds?:number};
}
const run=promisify(execFile);

export async function auditCandidateContactMapping(opts: CandidateContactMappingOptions, context?: ContactMeshContext) {
	const resources=opts.curvedCoverage?curvedContactMappingResources(opts.geometryWorkerPath):contactMappingResources(opts.geometryWorkerPath);
	const caseDir=await realpath(opts.caseDir);
	// Resolve existing ancestors before mkdir so an invalid diagnostic target
	// cannot create even an empty directory inside the original native Case.
	let anchor=resolve(opts.outputParent);const missing:string[]=[];
	while(true){try{anchor=await realpath(anchor);break;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;missing.unshift(basename(anchor));const parent=dirname(anchor);if(parent===anchor)throw error;anchor=parent;}}
	const outputParent=join(anchor,...missing);
	if(outputParent===caseDir||outputParent.startsWith(caseDir+sep))throw new Error("Contact mapping output must be outside the original case.");
	await mkdir(outputParent,{recursive:true});
	if(await realpath(outputParent)!==outputParent)throw new Error("Contact mapping output changed while opening its evidence directory.");
	const [left,right]=opts.selection.regions;
	if(left===right||![left,right].every(s=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)))throw new Error("A distinct named native region pair is required.");
	if(opts.approvedOverlap&&(opts.approvedOverlap.policy!=="idealContact"||opts.approvedOverlap.sourceSha256!==opts.sourceSha256||JSON.stringify([...opts.approvedOverlap.regions].sort())!==JSON.stringify([left,right].sort())))throw new Error("The explicit overlap policy does not match this source and selected pair.");
	const window=opts.selection.windowMm;
	if(window&&[0,1,2].some(i=>!Number.isFinite(window.min[i])||!Number.isFinite(window.max[i])||window.min[i]>=window.max[i]))throw new Error("Invalid native mapping window in millimetres.");
	if(opts.selection.faceLabels&&(!opts.selection.faceLabels.length||new Set(opts.selection.faceLabels).size!==opts.selection.faceLabels.length||opts.selection.faceLabels.some(f=>!Number.isSafeInteger(f)||f<0)))throw new Error("Invalid selected native face labels.");
	if(opts.curvedCoverage){
		if(typeof opts.curvedCoverage!=="object"||Array.isArray(opts.curvedCoverage))throw new Error("Curved coverage requires a bounded options object.");
		const {maxSubdivisionDepth=1,divisions=4,negativeProbeDivisions=16,timeBudgetSeconds=300}=opts.curvedCoverage;
		if(!Number.isInteger(maxSubdivisionDepth)||maxSubdivisionDepth<0||maxSubdivisionDepth>3||!Number.isInteger(divisions)||divisions<1||divisions>64||!Number.isInteger(negativeProbeDivisions)||negativeProbeDivisions<1||negativeProbeDivisions>64||!Number.isFinite(timeBudgetSeconds)||timeBudgetSeconds<1||timeBudgetSeconds>1800)throw new Error("Invalid bounded curved coverage depth, subdivisions or time budget.");
		if(!(opts.conductivityWPerMK!>0)||!Number.isFinite(opts.conductivityWPerMK))throw new Error("Curved source coverage requires an explicit finite positive conductivity.");
	}
	const signal=opts.signal;
	const mesh=context??await candidateContactMeshContext(caseDir,signal);
	if(mesh.caseDir!==caseDir||mesh.manifest.sourceHash!==opts.sourceSha256)throw new Error("Contact mesh context differs from this source or native case.");
	const manifest=mesh.manifest;
	if(!manifest.regions.some((r:{name:string})=>r.name===left)||!manifest.regions.some((r:{name:string})=>r.name===right))throw new Error("Selected regions are not in the candidate manifest.");
	const initialSnapshot=await mesh.snapshot(signal);
	const patches=[...readBoundary((await readNativeMeshFile(join(caseDir,"constant",left,"polyMesh/boundary"),2*1024*1024,signal)).toString()).values()].filter(p=>(p.sampleRegion??(p.name.startsWith("pair_")?p.name.slice(5):undefined))===right&&p.count>0);
	if(!patches.length||patches.some(p=>p.type!=="mappedWall"))throw new Error("No actual native interface exists for the selected source pair.");
	if(!window&&!opts.selection.faceLabels&&patches.reduce((sum,p)=>sum+p.count,0)>512)throw new Error("The full native patch exceeds 512 faces; select a local window for preview.");
	const labels=await selectFaces(caseDir,left,patches,opts.selection.faceLabels,window,signal);
	if(!labels.length||labels.length>512)throw new Error(`Selected native mapping has ${labels.length} faces; narrow the window to 1–512 faces.`);
	// Reuse the normal audit's source-assignment/STEP freeze and identity guards.
	// Its bounded global centre probes grant no acceptance and are not mapping input.
	opts.onProgress?.("Binding the current source STEP and native mesh for local face mapping…");
	const audit=await auditCandidateContacts({...opts,outputParent,maxFaces:256},mesh);
	if(audit.candidateSha256!==initialSnapshot.hash)throw new Error("Native candidate changed during window selection.");
	const work=await mkdtemp(join(tmpdir(),"thermal-contact-mapping-"));
	const originalJob=join(dirname(audit.file),"audit.job.json");
	const reciprocal=await reciprocalFaces(caseDir,left,right,new Set(labels),signal);
	const reversePatches=[...readBoundary((await readNativeMeshFile(join(caseDir,"constant",right,"polyMesh/boundary"),2*1024*1024,signal)).toString()).values()].filter(p=>(p.sampleRegion??(p.name.startsWith("pair_")?p.name.slice(5):undefined))===left&&p.count>0);
	if(reversePatches.some(p=>p.type!=="mappedWall")||reversePatches.reduce((sum,p)=>sum+p.count,0)!==patches.reduce((sum,p)=>sum+p.count,0)||[...reciprocal.values()].some(face=>!reversePatches.some(p=>p.first<=face&&face<p.first+p.count)))throw new Error("Reciprocal native patch coverage differs from the selected pair.");
	const runtime=findRuntime(opts.home);if(!runtime)throw new Error("The native OpenFOAM runtime is required for actual face/cell geometry.");
	const tool=join(work,"tool");await mkdir(join(tool,"Make"),{recursive:true});
	await copyFile(resources.native,join(tool,"contactNativeFaces.C"));
	await writeFile(join(tool,"Make/files"),"contactNativeFaces.C\n\nEXE = contactNativeFaces\n");
	await writeFile(join(tool,"Make/options"),"EXE_INC =\nEXE_LIBS = -lOpenFOAM\n");
	const built=await runtime.run("wmake",{cwd:tool,logFile:join(work,"build.log"),signal});if(built.code!==0)throw new Error(`Native contact geometry exporter failed: ${built.output.slice(-2000)}`);
	const selection=join(work,"selection.txt"),nativeFile=join(work,"native-faces.ndjson");
	await writeFile(selection,labels.flatMap(f=>[`${left} ${f}`,`${right} ${reciprocal.get(f)!}`]).join("\n")+"\n");
	opts.onProgress?.(`Reading both sides of ${labels.length} actual native polygons…`);
	const exported=await runtime.run(`${shellQuote(join(tool,"contactNativeFaces"))} -case ${shellQuote(caseDir)} -selection ${shellQuote(selection)} -output ${shellQuote(nativeFile)}`,{cwd:work,logFile:join(work,"native-export.log"),signal});
	if(exported.code!==0)throw new Error(`Native contact geometry read failed: ${exported.output.slice(-2000)}`);
	const nativeFaces:MappingNativeFace[]=(await readFile(nativeFile,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
	const native=new Map(nativeFaces.map(f=>[`${f.region} ${f.face}`,f]));
	const faces=labels.map(label=>{
		const a=native.get(`${left} ${label}`),b=native.get(`${right} ${reciprocal.get(label)}`);
		if(!a||!b||contactFaceKey(a.pointsMm)!==contactFaceKey(b.pointsMm))throw new Error("Actual reciprocal native polygon differs.");
		return {...a,neighbour:right,neighbourFace:b.face,neighbourCellCentreMm:b.cellCentreMm,previousCategory:"selected_native_face",quadrature:contactFacetQuadrature(a.pointsMm,a.areaVectorMm2)};
	});
	const facesFile=join(work,"faces.json");await writeFile(facesFile,JSON.stringify(faces));
	const env=appNumericEnvironment(opts.home,appCadEnvironment(opts.home,childEnv(opts.home))),python=join(opts.home.runtime,"python/bin/python3");
	const probeFile=join(work,"facet-probes.json"),probeJob=join(work,"probe.job.json");
	await writeFile(probeJob,JSON.stringify({auditJob:originalJob,auditReceipt:audit.file,candidateSha256:audit.candidateSha256,facesFile,output:probeFile}));
	opts.onProgress?.("Measuring selected source intervals along actual native facet normals…");
	await run(python,["-I","-B",join(resources.folder,"contact_facet_probe.py"),probeJob],{env,signal,maxBuffer:2*1024*1024});
	const voidFile=join(work,"source-void-segments.json"),voidJob=join(work,"void.job.json");
	await writeFile(voidJob,JSON.stringify({probeReport:probeFile,auditJob:originalJob,candidateSha256:audit.candidateSha256,facesFile,output:voidFile}));
	await run(python,["-I","-B",join(resources.folder,"contact_void_segments.py"),voidJob],{env,signal,maxBuffer:2*1024*1024});
	const planarFile=join(work,"planar-proofs.json"),planarJob=join(work,"planar.job.json");
	await writeFile(planarJob,JSON.stringify({auditJob:originalJob,auditReceipt:audit.file,candidateSha256:audit.candidateSha256,facesFile,output:planarFile,conductivityWPerMK:opts.conductivityWPerMK,approvedIdealOverlap:!!opts.approvedOverlap}));
	opts.onProgress?.("Checking complete projected polygons against trimmed source planes and all source solids…");
	await run(python,["-I","-B",join(resources.folder,"contact_planar_map.py"),planarJob],{env,signal,maxBuffer:2*1024*1024});
	const probes=JSON.parse(await readFile(probeFile,"utf8")) as MappingProbeReport,voids=JSON.parse(await readFile(voidFile,"utf8")) as MappingVoidReport;
	const report=buildContactMappingPreview({nativeFaces,probes,voids,expectedSourceSha256:opts.sourceSha256,expectedCandidateSha256:audit.candidateSha256,conductivityWPerMK:opts.conductivityWPerMK});
	report.meshIdentity={kind:mesh.kind,nativeMeshSha256:audit.candidateSha256,settingsSha256:mesh.settingsSha256,caseDir};
	const planar=JSON.parse(await readFile(planarFile,"utf8")) as PlanarContactProofReport;
	attachPlanarContactProofs(report,planar,{completePatchFaces:patches.reduce((sum,p)=>sum+p.count,0)});
	if(opts.curvedCoverage){
		if(opts.conductivityWPerMK===undefined)throw new Error("Curved source coverage requires an explicit conductivity for the bounded column model.");
		const curvedJob=join(work,"curved.job.json"),curvedFile=join(work,"curved-proofs.json");
		await writeFile(curvedJob,JSON.stringify({auditJob:originalJob,auditReceipt:audit.file,candidateSha256:audit.candidateSha256,facesFile,probeReport:probeFile,output:curvedFile,conductivityWPerMK:opts.conductivityWPerMK,approvedIdealOverlap:!!opts.approvedOverlap,maxSubdivisionDepth:opts.curvedCoverage.maxSubdivisionDepth??1,divisions:opts.curvedCoverage.divisions??4,negativeProbeDivisions:opts.curvedCoverage.negativeProbeDivisions??16,timeBudgetSeconds:opts.curvedCoverage.timeBudgetSeconds??300}));
		opts.onProgress?.("Proving complete curved native subdomains and retaining unresolved boundary areas…");
		await new Promise<void>((resolveWorker,rejectWorker)=>{
			const child=execFile(python,["-I","-B",join(resources.folder,"contact_curved_map.py"),curvedJob],{env,signal,maxBuffer:2*1024*1024},error=>error?rejectWorker(error):resolveWorker());
			let pending="",completed=0;
			child.stdout?.on("data",chunk=>{
				pending+=String(chunk);const lines=pending.split("\n");pending=lines.pop()??"";
				for(const line of lines){let row:unknown;try{row=JSON.parse(line);}catch{continue;}
					if(row&&typeof row==="object"&&Number.isSafeInteger((row as {face?:number}).face))opts.onProgress?.(`Audited source coverage for ${++completed}/${labels.length} native polygons…`);
				}
			});
		});
		attachCurvedContactProofs(report,JSON.parse(await readFile(curvedFile,"utf8")) as CurvedContactProofReport,{approvedOverlap:opts.approvedOverlap,completePatchFaces:patches.reduce((sum,p)=>sum+p.count,0)});
	}
	const after=await mesh.snapshot(signal);
	if(after.hash!==audit.candidateSha256||(await inspectedSource(opts.sourceFile,signal)).sha256!==opts.sourceSha256)throw new Error("Source or native mesh changed during local mapping; discard evidence.");
	const evidenceDirectory=join(outputParent,basename(work));await mkdir(evidenceDirectory);
	for(const name of ["faces.json","native-faces.ndjson","selection.txt","probe.job.json","facet-probes.json","void.job.json","source-void-segments.json","planar.job.json","planar-proofs.json","build.log","native-export.log"])await copyFile(join(work,name),join(evidenceDirectory,name));
	if(opts.curvedCoverage)for(const name of ["curved.job.json","curved-proofs.json"])await copyFile(join(work,name),join(evidenceDirectory,name));
	const file=join(evidenceDirectory,"contact-mapping.json");await writeFile(file,JSON.stringify({...report,evidenceDirectory},null,2));
	return {...report,file,evidenceDirectory};
}

async function selectFaces(caseDir:string,region:string,patches:Array<{first:number;count:number}>,requested:number[]|undefined,window:CandidateContactMappingOptions["selection"]["windowMm"],signal?:AbortSignal) {
	const folder=join(caseDir,"constant",region,"polyMesh"),wanted=requested&&new Set(requested),faces=new Map<number,number[]>(),points=new Map<number,number[]>();
	await readHistoricalFoamList(join(folder,"faces"),{object:"faces",className:/^faceList$/,maxCount:100_000_000,start:()=>candidatePolygonRows((face,ids,count)=>{
		if(!patches.some(p=>p.first<=face&&face<p.first+p.count)||wanted&&!wanted.has(face))return;
		faces.set(face,ids.slice(0,count));for(const id of ids.slice(0,count))points.set(id,[]);
	})},4*1024*1024*1024,signal);
	if(requested&&faces.size!==requested.length)throw new Error("A requested face is outside the selected native pair.");
	if(!window)return [...faces.keys()];
	await readHistoricalFoamList(join(folder,"points"),{object:"points",className:/^(?:vectorField|pointField)$/,maxCount:100_000_000,start:()=>candidatePointRows((id,xyz)=>{if(points.has(id))points.set(id,[...xyz]);},token=>Number(token)*1000)},4*1024*1024*1024,signal);
	return [...faces].filter(([,ids])=>{const xyz=ids.map(id=>points.get(id)!);if(xyz.some(p=>p.length!==3||p.some(v=>!Number.isFinite(v))))throw new Error("Native mapping face has missing points.");return [0,1,2].every(i=>Math.max(...xyz.map(p=>p[i]))>=window.min[i]&&Math.min(...xyz.map(p=>p[i]))<=window.max[i]);}).map(([id])=>id);
}
async function reciprocalFaces(caseDir:string,left:string,right:string,labels:Set<number>,signal?:AbortSignal) {
	const parents=new Map<number,number>(),result=new Map<number,number>();
	for(const [region,isLeft] of [[left,true],[right,false]] as const){let index=0;
		await readHistoricalFoamList(join(caseDir,"constant",region,"polyMesh/faceRegionAddressing"),{object:"faceRegionAddressing",className:/^labelList$/,maxCount:100_000_000,start:()=>({token(token:string){const parent=Number(token);if(!Number.isSafeInteger(parent)||parent===0)throw new Error("Invalid signed native face addressing.");if(isLeft&&labels.has(index)){if(parents.has(-parent)||parents.has(parent))throw new Error("Duplicate native face addressing.");parents.set(parent,index);}if(!isLeft&&parents.has(-parent)){const source=parents.get(-parent)!;if(result.has(source))throw new Error("Duplicate reciprocal native face.");result.set(source,index);}index++;return true;}})},4*1024*1024*1024,signal);
	}
	if(result.size!==labels.size)throw new Error("Native face addressing lacks exact opposite reciprocal coverage.");return result;
}
