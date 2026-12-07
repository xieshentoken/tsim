import { join } from "node:path";
import { contactCellCentre } from "./contact-polyhedron.ts";
import { candidatePointRows, candidatePolygonRows } from "./candidate-boundary-rows.ts";
import { meshLabel, readHistoricalFoamList } from "./historical-mesh-ascii.ts";

export interface NativeContactPatch { patch:string; neighbour:string; first:number; count:number; }
export interface NativeContactFace { face:number; patch:NativeContactPatch; pointsMm:number[][]; ownerCell:number; cellCentreMm:number[]|null; }

/** Resolve selected native face owners and their oriented polyhedral volume centroids without dense volume arrays. */
export async function readNativeContactFaces(caseDir:string,region:string,patches:NativeContactPatch[],stride:number,maxFaces:number,signal?:AbortSignal):Promise<NativeContactFace[]> {
	const folder=join(caseDir,"constant",region,"polyMesh");
	const read=(file:string,format:Parameters<typeof readHistoricalFoamList>[1])=>readHistoricalFoamList(join(folder,file),format,4*1024*1024*1024,signal);
	const selected:Array<{face:number;patch:NativeContactPatch;labels:number[];owner?:number}>=[];
	const needed=new Map<number,number[]>();
	let patchIndex=0;
	await read("faces",{object:"faces",className:/^faceList$/,maxCount:100_000_000,start:()=>candidatePolygonRows((face,labels,count)=>{
		while(patchIndex<patches.length&&face>=patches[patchIndex].first+patches[patchIndex].count)patchIndex++;
		const patch=patches[patchIndex];
		if(!patch||face<patch.first||(face-patch.first)%stride!==0)return;
		if(selected.length>=maxFaces)throw new Error("The native contact face budget was exceeded.");
		const ids=labels.slice(0,count);selected.push({face,patch,labels:ids});for(const id of ids)needed.set(id,[]);
	})});
	const byFace=new Map(selected.map(face=>[face.face,face]));
	const owners=new Set<number>();
	await read("owner",{object:"owner",className:/^labelList$/,maxCount:100_000_000,start:()=>labelRows((face,owner)=>{
		const selected=byFace.get(face);if(selected){selected.owner=owner;owners.add(owner);}
	})});
	if(selected.some(face=>face.owner===undefined))throw new Error("A selected native boundary face has no owner cell.");
	const cellFaces=new Map<number,Array<{cell:number;owner:boolean}>>();
	const mark=(face:number,cell:number,owner:boolean)=>{
		if(!owners.has(cell))return;
		const cells=cellFaces.get(face)??[];cells.push({cell,owner});cellFaces.set(face,cells);
	};
	await read("owner",{object:"owner",className:/^labelList$/,maxCount:100_000_000,start:()=>labelRows((face,cell)=>mark(face,cell,true))});
	await read("neighbour",{object:"neighbour",className:/^labelList$/,maxCount:100_000_000,start:()=>labelRows((face,cell)=>mark(face,cell,false))});
	const shells=new Map<number,Array<{ids:number[];owner:boolean}>>();
	await read("faces",{object:"faces",className:/^faceList$/,maxCount:100_000_000,start:()=>candidatePolygonRows((face,labels,count)=>{
		const cells=cellFaces.get(face);if(!cells)return;
		const ids=labels.slice(0,count);
		for(const id of ids)needed.set(id,[]);
		for(const {cell,owner} of cells){
			const shell=shells.get(cell)??[];shell.push({ids,owner});shells.set(cell,shell);
		}
	})});
	await read("points",{object:"points",className:/^(?:vectorField|pointField)$/,maxCount:100_000_000,start:()=>candidatePointRows((point,xyz)=>{if(needed.has(point))needed.set(point,[...xyz]);},preciseCoordinate)});
	const coordinates=(id:number)=>{const xyz=needed.get(id);if(!xyz||xyz.length!==3)throw new Error("Native cell addressing references a missing point.");return xyz;};
	const centres=new Map<number,number[]|null>();
	for(const [cell,shell] of shells)
		centres.set(cell,contactCellCentre(shell.map(({ids,owner})=>({points:ids.map(coordinates),owner}))));
	return selected.map(row=>({face:row.face,patch:row.patch,pointsMm:row.labels.map(coordinates),ownerCell:row.owner!,cellCentreMm:centres.get(row.owner!)??null}));
}

function labelRows(accept:(row:number,label:number)=>void) {
	let row=0;
	return {token(token:string){accept(row++,meshLabel(token));return true;},uniform(token:string,count:number){const label=meshLabel(token);for(let i=0;i<count;i++)accept(row++,label);}};
}
function preciseCoordinate(token:string) {
	const value=Number(token)*1000;
	if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(token)||!Number.isFinite(value))throw new Error("Invalid native contact coordinate.");
	return value;
}
