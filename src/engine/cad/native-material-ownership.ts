import { join } from "node:path";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { candidatePointRows, candidatePolygonRows } from "../foam/candidate-boundary-rows.ts";
import { meshLabel, readHistoricalFoamList } from "../foam/historical-mesh-ascii.ts";
import { contactCellCentre, measuredContactPolygon } from "../foam/contact-polyhedron.ts";
import type { GeometryWorker, WorkerRunOptions } from "./worker.ts";
import type { CadMaterialMesh } from "./material-mesh-acceptance.ts";
import type { RuntimeAdapter } from "../runtime.ts";
import { exportNativeMaterialRows } from "./native-material-export.ts";

export interface NativeMaterialSample { kind: "native-cell-centroid" | "native-near-boundary"; region: string; cell: number; face?: number; pointMm: number[] | null }
export interface NativeMaterialOwnership {
	schemaVersion: 1; method: "original-cad-native-volume-centres-and-near-faces"; sourceSha256: string;
	passed: boolean; complete: boolean; matched: number; mismatched: number; uncertain: number;
	mode: "complete" | "diagnostic" | "classifier-probe";
	batchSummaries: Array<{region?:string;firstCell?:number;lastCell?:number;points:number;matched:number;mismatched:number;uncertain:number}>;
	coverage: { totalCells: number; checkedCellCentres: number; omittedCellCentres: number; totalBoundaryFaces: number; checkedNearBoundaryPoints: number; omittedNearBoundaryPoints: number; stride: number };
	limitations: string[]; examples: Array<Record<string, unknown>>;
}

/** Stream the actual split native topology. Unsupported centroids remain explicit nulls. */
async function samples(caseDir: string, regions: Array<{name:string;cells:number}>, signal?: AbortSignal, budget=200_000, range?:{first:number;last:number}) {
	const totalCells = regions.reduce((sum,row)=>sum+row.cells,0), stride = Math.max(1,Math.ceil(totalCells/budget));
	const rows: NativeMaterialSample[] = []; let offset=0,totalBoundaryFaces=0,checkedNearBoundaryPoints=0;
	for (const region of regions) {
		const folder=join(caseDir,"constant",region.name,"polyMesh"), selected=new Set<number>();
		for(let cell=range?.first??0;cell<Math.min(range?.last??region.cells,region.cells);cell++)if(range||(offset+cell)%stride===0)selected.add(cell);
		offset+=region.cells;
		const byFace=new Map<number,Array<{cell:number;owner:boolean}>>();let neighbours=0,faceCount=0;
		const read=(file:string,format:Parameters<typeof readHistoricalFoamList>[1])=>readHistoricalFoamList(join(folder,file),format,4*1024*1024*1024,signal);
		const labels=(accept:(row:number,label:number)=>void)=>{let row=0;return{token(token:string){accept(row++,meshLabel(token));return true;},uniform(token:string,count:number){const label=meshLabel(token);for(let i=0;i<count;i++)accept(row++,label);}};};
		const mark=(face:number,cell:number,owner:boolean)=>{
			if(cell>=region.cells)throw new Error("Native material audit found out-of-range cell addressing.");
			if(!selected.has(cell))return;const values=byFace.get(face)??[];values.push({cell,owner});byFace.set(face,values);
		};
		await read("owner",{object:"owner",className:/^labelList$/,maxCount:100_000_000,start:()=>labels((face,cell)=>{faceCount++;mark(face,cell,true);})});
		await read("neighbour",{object:"neighbour",className:/^labelList$/,maxCount:100_000_000,start:()=>labels((face,cell)=>{neighbours++;mark(face,cell,false);})});
		totalBoundaryFaces+=faceCount-neighbours;
		const shells=new Map<number,Array<{ids:number[];owner:boolean}>>(),faceIds=new Map<number,number[]>(),needed=new Map<number,number[]>();
		await read("faces",{object:"faces",className:/^faceList$/,maxCount:100_000_000,start:()=>candidatePolygonRows((face,ids,count)=>{
			const cells=byFace.get(face);if(!cells)return;const copy=ids.slice(0,count);for(const id of copy)needed.set(id,[]);
			for(const {cell,owner} of cells){const shell=shells.get(cell)??[];shell.push({ids:copy,owner});shells.set(cell,shell);}
			if(face>=neighbours)faceIds.set(face,copy);
		})});
		await read("points",{object:"points",className:/^(?:vectorField|pointField)$/,maxCount:100_000_000,start:()=>candidatePointRows((point,xyz)=>{if(needed.has(point))needed.set(point,[...xyz]);},token=>{const n=Number(token)*1000;if(!Number.isFinite(n))throw new Error("Invalid native coordinate.");return n;})});
		const xyz=(id:number)=>{const p=needed.get(id);if(p?.length!==3)throw new Error("A native audit cell references a missing point.");return p;};
		const centres=new Map<number,number[]|null>();
		for(const cell of selected){const shell=shells.get(cell);const point=shell?contactCellCentre(shell.map(face=>({points:face.ids.map(xyz),owner:face.owner}))):null;centres.set(cell,point);rows.push({kind:"native-cell-centroid",region:region.name,cell,pointMm:point});}
		for(const [face,ids] of faceIds){
			if(checkedNearBoundaryPoints>=budget)break;
			const owner=byFace.get(face)!.find(row=>row.owner)!;const centre=centres.get(owner.cell);const faceCentre=measuredContactPolygon(ids.map(xyz)).centreMm;
			rows.push({kind:"native-near-boundary",region:region.name,cell:owner.cell,face,pointMm:centre?centre.map((value,k)=>.75*value+.25*faceCentre[k]):null});checkedNearBoundaryPoints++;
		}
	}
	const checkedCellCentres=rows.filter(row=>row.kind==="native-cell-centroid").length;
	return {rows,coverage:{totalCells,checkedCellCentres,omittedCellCentres:totalCells-checkedCellCentres,totalBoundaryFaces,checkedNearBoundaryPoints,omittedNearBoundaryPoints:totalBoundaryFaces-checkedNearBoundaryPoints,stride}};
}

export async function auditNativeMaterialOwnership(input:{caseDir:string;sourceFile:string;sourceSha256:string;regions:Array<{name:string;cells:number}>;evidence:CadMaterialMesh;worker:GeometryWorker;workDir:string;runtime?:RuntimeAdapter;signal?:AbortSignal;onProgress?:WorkerRunOptions["onProgress"];diagnosticPointBudget?:number;nativePointBatchSize?:number}) {
	const started=Date.now();
	const batchSize=input.nativePointBatchSize??50_000;
	if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>200_000)throw new Error("Native material batch size must be between one and 200000 cells.");
	const samplesFile=join(input.caseDir,".thermal/native-material-samples.json"),rowsFile=join(input.caseDir,".thermal/native-material-samples.ndjson");
	await writeFile(rowsFile,"");
	await writeFile(join(input.caseDir,".thermal/material-ownership-progress.json"),JSON.stringify({sourceSha256:input.sourceSha256,complete:false,status:"reading-native-geometry",processedPoints:0}));
	const batches:Array<{region:string;firstCell:number;lastCell:number;points:number}>=[];
	const coverage={totalCells:input.regions.reduce((sum,row)=>sum+row.cells,0),checkedCellCentres:0,omittedCellCentres:0,totalBoundaryFaces:0,checkedNearBoundaryPoints:0,omittedNearBoundaryPoints:0,stride:1};
	const save=async()=>{coverage.omittedCellCentres=coverage.totalCells-coverage.checkedCellCentres;coverage.omittedNearBoundaryPoints=coverage.totalBoundaryFaces-coverage.checkedNearBoundaryPoints;await writeFile(samplesFile,JSON.stringify({schemaVersion:1,layout:"ndjson",mode:input.diagnosticPointBudget?"diagnostic":"complete",rowsFile,coverage,batches}));};
	await save();
	if(input.diagnosticPointBudget!==undefined){
		if(!Number.isSafeInteger(input.diagnosticPointBudget)||input.diagnosticPointBudget<1||input.diagnosticPointBudget>200_000)throw new Error("Diagnostic point budget must be between one and 200000.");
		const measured=await samples(input.caseDir,input.regions,input.signal,input.diagnosticPointBudget);Object.assign(coverage,measured.coverage);
		await appendFile(rowsFile,measured.rows.map(row=>JSON.stringify(row)).join("\n")+"\n");batches.push({region:"diagnostic",firstCell:0,lastCell:coverage.totalCells,points:measured.rows.length});await save();
	}else if(input.runtime){
		const measured=await exportNativeMaterialRows({...input,runtime:input.runtime,batchSize,rowsFile});
		Object.assign(coverage,measured.coverage);batches.push(...measured.batches);await save();
		const manifest=JSON.parse(await readFile(samplesFile,"utf8"));await writeFile(samplesFile,JSON.stringify({...manifest,nativeReader:measured.nativeReader,nativeReaderSourceSha256:measured.nativeReaderSourceSha256}));
	}else{
		for(const region of input.regions)for(let first=0;first<region.cells;first+=batchSize){
			input.signal?.throwIfAborted();const last=Math.min(first+batchSize,region.cells);
			const measured=await samples(input.caseDir,[region],input.signal,Number.MAX_SAFE_INTEGER,{first,last});
			await appendFile(rowsFile,measured.rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
			coverage.checkedCellCentres+=measured.coverage.checkedCellCentres;coverage.checkedNearBoundaryPoints+=measured.coverage.checkedNearBoundaryPoints;
			if(first===0)coverage.totalBoundaryFaces+=measured.coverage.totalBoundaryFaces;
			batches.push({region:region.name,firstCell:first,lastCell:last,points:measured.rows.length});await save();
			input.onProgress?.({phase:"native-material-read-batch",elapsedMs:Date.now()-started,details:{region:region.name,checkedCellCentres:coverage.checkedCellCentres,totalCells:coverage.totalCells,batches:batches.length}});
			input.signal?.throwIfAborted();
		}
	}
	const graftsFile=join(input.caseDir,".thermal/junction-grafts.json");let grafts:unknown[]=[];
	try{grafts=JSON.parse(await readFile(graftsFile,"utf8"));}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
	let pairedReplacement: unknown;
	try { pairedReplacement = JSON.parse(await readFile(join(input.caseDir, ".thermal/paired-replacement.json"), "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	await writeFile(join(input.caseDir,".thermal/material-ownership-progress.json"),JSON.stringify({sourceSha256:input.sourceSha256,complete:false,status:"classifying-original-cad",processedPoints:0,expectedPoints:coverage.checkedCellCentres+coverage.checkedNearBoundaryPoints,totalBatches:batches.length}));
	return input.worker.auditMaterialOwnership({file:input.sourceFile,sourceSha256:input.sourceSha256,samplesFile,
		assignments:input.evidence.regions.flatMap(row=>row.sourceBodyIndices.map(index=>({index,region:row.region}))),
		implicitRegions:input.evidence.regions.filter(row=>!row.sourceBodyIndices.length).map(row=>row.region),
		grafts,pairedReplacement,snapshotFile:join(input.caseDir,".thermal/material-audit-source.brep"),progressFile:join(input.caseDir,".thermal/material-ownership-progress.json")},input.workDir,{signal:input.signal,onProgress:input.onProgress});
}
