import { contactSurfaceReview } from "./interface-contact-surfaces.ts";
import { sourceWindowPreview } from "../../../engine/cad/source-window-preview.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { verifyJunctionSelections } from "../../../engine/cad/junction-graft.ts";
import type { Home } from "../../../platform/home.ts";
import { candidateMeshSnapshot, candidateFileSignature } from "../../../engine/foam/candidate-mesh-identity.ts";
import { auditEngineeringCaseContactMapping } from "../../../engine/cad/engineering-contact-mapping.ts";
import { assertMaterialMeshAcceptance } from "../../../engine/cad/material-mesh-acceptance.ts";
import type { engineeringInterfaceMesh } from "./interface-mesh-source.ts";
import type { InterfaceMeshSource } from "../../shared/interface-repair.ts";
import { repairLocalJunction } from "../../../engine/cad/local-junction.ts";
import { auditCandidateContactMapping } from "../../../engine/cad/candidate-contact-mapping.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import type { CandidateMeshReview } from "../../shared/candidate-mesh.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { readNativeMeshFile } from "../../../engine/foam/poly-mesh-ascii.ts";
import { readNativeJson, writeWorkflowRecord, sha256 } from "./execution-store.ts";
import type { InterfaceRepairView, InterfaceProposal, InterfaceRun, InterfacePreview, RefinementRequest } from "../../shared/interface-repair.ts";
import { interfaceRegionOptions, validateInterfaceProposal, windowOf } from "../../shared/interface-repair.ts";
import type { ContactMappingPreview } from "../../shared/contact-mapping.ts";

type SavedRun = InterfaceRun & { previewSha256?:string; contactMapSha256?:string; junctionReceiptSha256?:string };
interface RecordView extends InterfaceRepairView {runs: Partial<Record<InterfaceProposal["operation"],SavedRun>>}
interface Context {
	home?:Home; project:string; taskId:string; worker?:string;
	basis(identity:string): Promise<CandidateBasis>;
	engineering?():ReturnType<typeof engineeringInterfaceMesh>;
	candidate(identity:string): Promise<CandidateMeshReview|undefined>;
	applyContact(basis:CandidateBasis,pair:[string,string],map:NonNullable<ContactMappingPreview["proposedFaceContactResistance"]>):void;
	refine(basis:CandidateBasis,request:RefinementRequest,graft?:{receiptFile:string;receiptSha256:string}):void;
}
export class TaskInterfaceRepair {
	private readonly ctx:Context;
	private readonly area:string;
	private active?:{identity:string;id:string;controller:AbortController;done?:Promise<void>};
	private verifiedJunctionCache?:{key:string;signature:string};
	constructor(ctx:Context) {this.ctx=ctx;this.area=`.thermal/simulation-workflow/${ctx.taskId}/local-interfaces`;}
	private folder(identity:string) {
		if(!/^[a-f0-9]{64}$/.test(identity))throw new Error("Invalid model review identity.");
		return join(this.ctx.project,this.area,identity);
	}
	view(identity?:string):RecordView|undefined {
		if(!identity)return;
		const path=join(this.folder(identity),"review.json");
		if(!existsSync(path))return;
		const v=readNativeJson(path).value as RecordView;
		for(const row of Object.values(v.runs))if(row?.status==="running"&&row.id!==this.active?.id){
			row.status="blocked";row.message="The previous operation was interrupted. Start a new candidate to retry.";
		}
		return v;
	}
	private save(identity:string,update:(view:RecordView)=>void) {
		projectGeometryDirectory(this.ctx.project,this.area+"/"+identity);
		const view=this.view(identity)??{runs:{}};
		update(view); writeWorkflowRecord(join(this.folder(identity),"review.json"),view);
	}
	private async checked(identity:string,proposal:InterfaceProposal) {
		validateInterfaceProposal(proposal);
		const b=await this.ctx.basis(identity);
		const options = interfaceRegionOptions(b.spec);
		const refinement = proposal.operation === "refinement";
		const available = refinement ? options.materials : options.solids;
		if (windowOf(proposal).regions.some(id => !available.includes(id))) {
			throw new Error(refinement ? "Select two material regions from the current setup." : "Select two solid region IDs from the current STEP.");
		}
		return b;
	}
	async propose(identity:string,proposal:InterfaceProposal) {
		await this.checked(identity,proposal);
		this.save(identity,v=>{v.proposal=proposal;});
	}
	private async mesh(identity:string,source?:InterfaceMeshSource){
		if(source==="engineering-case"){
			const mesh = this.ctx.engineering?.();
			if (!mesh) return;
			const current = await this.ctx.basis(identity);
			if (mesh.spec.mesh.cadBoundaryRefinement?.sourceSha256 !== current.sourceSha256) throw new Error("Select an engineering mesh for the current STEP.");
			return mesh;
		}
		const candidate=await this.ctx.candidate(identity);
		if(candidate?.status==="passed"&&candidate.caseDir&&candidate.meshSha256)return {id:candidate.id,caseDir:candidate.caseDir,regions:candidate.regions,meshSha256:candidate.meshSha256,spec:undefined};
	}
	async start(identity:string,proposal:InterfaceProposal,candidateId?:string,junctionRunId?:string,meshSource:InterfaceMeshSource="review-grid") {
		const basis=await this.checked(identity,proposal);
		if(!["review-grid","engineering-case"].includes(meshSource))throw new Error("Unknown contact mesh source.");
		const mesh=proposal.operation==="contacts"?await this.mesh(identity,meshSource):undefined;
		if(proposal.operation==="contacts"&&(!candidateId||mesh?.id!==candidateId||!mesh.caseDir||!mesh.meshSha256))
			throw new Error("Select the current strictly checked candidate before mapping its contact faces.");
		if(this.active)throw new Error("A local interface operation is already running.");
		if(proposal.operation==="refinement") {
			let graft;
			if(junctionRunId){
				const row=this.view(identity)?.runs.junction;
				if(!row||row.id!==junctionRunId||!row.graftAvailable||!row.junctionReceiptSha256||row.proposal.operation!=="junction"||
					JSON.stringify(row.proposal.parameters.window)!==JSON.stringify(proposal.parameters.window))throw new Error("The selected junction must be an exact verified candidate for this window.");
				const receiptName = row.proposal.parameters.method==="two-solid-source-ownership" ? "ownership-result.json" : "junction-result.json";
				const file=this.area+"/"+identity+"/"+row.id+"/candidate/"+receiptName;
				if(readNativeJson(join(this.ctx.project,file)).hash!==row.junctionReceiptSha256)throw new Error("The verified junction receipt has changed.");
				graft={receiptFile:file,receiptSha256:row.junctionReceiptSha256};
			}
			this.ctx.refine(basis,proposal.parameters,graft);return;
		}
		if(!this.ctx.home)throw new Error("The local CAD runtime is unavailable.");
		const id=randomUUID(),controller=new AbortController();
		const row:SavedRun={id,identity,sourceSha256:basis.sourceSha256,proposal,status:"running",message:proposal.operation==="junction"?"Reconstructing and checking the local material interfaces…":"Pairing native faces and checking source geometry…",
			...(mesh&&{candidateId:mesh.id,meshSha256:mesh.meshSha256,meshSource})};
		const job:{id:string;identity:string;controller:AbortController;done?:Promise<void>}={id,identity,controller};
		this.active=job;
		try {this.save(identity,v=>{v.proposal=proposal;v.runs[proposal.operation]=row;});}
		catch(error){this.active=undefined;throw error;}
		job.done=this.run(row,basis,mesh,controller.signal).catch(error=>{
			row.status=controller.signal.aborted?"cancelled":"blocked"; row.message=error instanceof Error?error.message:String(error);row.blockers=[row.message];row.canPreview=false;
		}).finally(()=>{try{this.save(identity,v=>{v.runs[proposal.operation]=row;});}finally{this.active=undefined;}});
	}
	private async run(row:SavedRun,basis:CandidateBasis,mesh:Awaited<ReturnType<TaskInterfaceRepair["mesh"]>>,signal:AbortSignal) {
		const {ctx}=this,p=row.proposal,dir=join(this.folder(row.identity),row.id);
		await mkdir(dir,{mode:0o700});
		let preview:Buffer|undefined;
		if(p.operation==="junction"){
			const {file,result}=await repairLocalJunction({home:ctx.home!,project:ctx.project,sourceFile:basis.sourceFile,sourceSha256:basis.sourceSha256,
				spec:basis.spec,geometryWorkerPath:ctx.worker,folder:dir,request:p.parameters,signal});
			row.receiptFile=file;row.status=result.status;
			if(result.status==="verified"&&result.approximation===false&&result.candidate?.regionMap&&result.geometryChecks?.nativeBrep?.exactGeometryValid===true&&result.meshChecks?.native?.combinedPassed===true){
				row.graftAvailable=true;row.junctionReceiptSha256=readNativeJson(file).hash;
			}
			row.message=result.status==="verified"?"Local junction passed its geometry, material and native mesh checks.":"The local junction needs further repair.";
			row.counts={};
			if(Number.isSafeInteger(result.meshChecks?.cellCount))row.counts["Volume cells"]=result.meshChecks.cellCount;
			if(Number.isSafeInteger(result.geometryChecks?.sampleComparison?.mismatches))row.counts["Material sample mismatches"]=result.geometryChecks.sampleComparison.mismatches;
			row.blockers=[...result.blockers];row.details = [...result.blockers];
			if (result.contract==="two-solid-source-ownership") {
				row.message = result.status==="verified" ? "Verified the two-solid repair inside the selected window." : "The two-solid repair needs further verification.";
				row.details.push(result.remainingOutsideScope);
				const cells=result.meshChecks?.cellConstruction?.hexahedra;
				if (Number.isSafeInteger(cells)) row.counts["Volume cells"]=cells;
				const removed=result.geometryChecks?.idealContactRemovedFromNonOwnerMm3;
				if (Number.isFinite(removed)) row.details.push(`Trimmed overlap volume · ${removed.toPrecision(6)} mm³.`);
				const samples=result.geometryChecks?.materialSamples;
				if (samples) row.details.push(`Source comparison · ${samples.volumePoints} volume points · ${samples.seamPoints} seam points · ${samples.failedCount} failures.`);
			}
			const curves = result.geometryChecks?.sharedPcurveRepair;
			if (curves?.status === "repaired" && curves.exactAfter && curves.frozen3dGeometryPreserved) row.details.push("Repaired shared trim curves. The reimported CAD passed exact validation with the original 3D geometry and tolerances.");
			const regions = result.meshChecks?.native?.regions;
			if (Array.isArray(regions)) {
				row.counts["Native regions checked"] = regions.length;
				row.counts["Native regions passed"] = regions.filter(r => r.passed === true).length;
				for (const r of regions) {
					if (!r.passed && Array.isArray(r.failures)){const failure=r.region + " · " + r.failures.join(" ");row.details.push(failure);row.blockers.push(failure);}
				}
			}
			const witnesses = result.geometryChecks?.gapWitnesses;
			if (Array.isArray(witnesses)) {
				row.counts["Source witnesses"] = witnesses.length;
				row.counts["Witnesses preserved"] = witnesses.filter(w => w.sourceMatches && w.candidateMatches).length;
			}
			const gas = result.meshChecks?.subcellGasResistance;
			if (gas?.status === "measured") {
				const heat = result.meshChecks.conduction?.hotFluxW;
				if (Number.isFinite(heat)) row.details.push("Local subcell comparison at 1 K · " + heat.toPrecision(5) + " W. Centre-ray samples leave finite face coverage unresolved.");
			} else if (gas?.reason) row.details.push(gas.reason);
			row.evidence=row.details.filter(detail=>!row.blockers!.includes(detail));
			const art=result.candidate?.preview;
			if(art?.sha256){
				const previewName = p.parameters.method==="two-solid-source-ownership" ? "candidate-preview.json" : "preview.json";
				preview=await readNativeMeshFile(join(dir,"candidate",previewName),12*1024*1024,signal);
				if(sha256(preview)!==art.sha256)throw new Error("The local surface differs from the native reconstruction receipt.");
			}
		}else if(p.operation==="contacts"&&mesh?.caseDir){
			const options={home:ctx.home!,projectDir:ctx.project,sourceFile:basis.sourceFile,sourceSha256:basis.sourceSha256,
				spec:mesh.spec??basis.spec,caseDir:mesh.caseDir,geometryWorkerPath:ctx.worker,outputParent:dir,signal,
				...(p.certifyCurvedFaces && {curvedCoverage:p.detailedFace===undefined ? {maxSubdivisionDepth:2 as const,divisions:4} :
					{maxSubdivisionDepth:3 as const,divisions:4,negativeProbeDivisions:32,timeBudgetSeconds:600}}),
				conductivityWPerMK:p.conductivityWPerMK,approvedOverlap:p.idealOverlap?{policy:"idealContact" as const,sourceSha256:basis.sourceSha256,regions:p.parameters.regions}:undefined,
				selection:{regions:p.parameters.regions,windowMm:{min:p.parameters.minMm,max:p.parameters.maxMm},
					...(p.detailedFace!==undefined&&{faceLabels:[p.detailedFace]})}};
			const result=row.meshSource==="engineering-case" ? await auditEngineeringCaseContactMapping({...options,expectedNativeMeshSha256:mesh.meshSha256}) : await auditCandidateContactMapping(options);
			const now=await this.mesh(row.identity,row.meshSource);
			if(now?.id!==mesh.id||!now.meshSha256||now.meshSha256!==result.candidateSha256||now.meshSha256!==mesh.meshSha256)throw new Error("The selected mesh changed during contact mapping.");
			row.receiptFile=result.file; row.status="review";
			row.message=`${result.coverage.pairedFaces}/${result.coverage.selectedFaces} native face pairs matched · ${result.coverage.probes} source probes.`;
			row.counts = {};
			row.mappedFaces=result.faces.map(face=>({id:face.faces[0],classification:face.classification}));
			let proved = 0;
			for (const face of result.faces) {
				row.counts[face.classification] = (row.counts[face.classification] ?? 0) + 1;
				if ((Number.isFinite(face.planarProof?.m2KPerW) && face.planarProof?.status.endsWith("_proved")) || face.curvedProof?.unresolvedAreaMm2===0) proved++;
			}
			row.counts[result.curvedAreaCoverage?"Whole faces with proved geometry":"Whole faces proved"] = proved;
			row.counts[result.curvedAreaCoverage?"Faces with unresolved geometry":"Whole faces unresolved"] = result.faces.length - proved;
			row.details=result.limits;
			if(result.proposedFaceContactResistance){
				const map=result.proposedFaceContactResistance;
				writeWorkflowRecord(join(dir,"face-resistance.json"),map);
				row.contactMapSha256=sha256(JSON.stringify(map));row.confirmable=true;
				row.details=[...row.details,"All faces of this patch have a full polygon proof. Applying the map updates the contact settings for this pair."];
			}
			const surfaceReview = contactSurfaceReview(result);
			if (surfaceReview.areas) {
				const a = surfaceReview.areas;
				row.details.push(`Planar area ${a.planar.toPrecision(5)} mm² · proved curved gap ${a.curved.toPrecision(5)} mm² · proved overlap under the approved contact assumption ${a.approvedOverlap.toPrecision(5)} mm² · unresolved ${a.unresolved.toPrecision(5)} mm².`);
				if (a.ownerMismatch > 0) row.details.push(`Native material owners disagree on ${a.ownerMismatch.toPrecision(5)} mm² of the proved curved area. Remesh these faces before coupling them.`);
			}
			preview=Buffer.from(JSON.stringify(surfaceReview.surface));
		}
		await ctx.basis(row.identity);signal.throwIfAborted();
		if(preview){
			const data=JSON.parse(preview.toString()) as InterfacePreview;
			if(data.regions?.some(r=>r.indices.length)){
				writeWorkflowRecord(join(dir,"surface.json"),data);
				row.previewSha256=sha256(JSON.stringify(data));row.canPreview=true;
			}
		}
	}
	/** Legacy rows mixed scope notes and failures. Recover actual blockers from their native receipt. */
	junctionDiagnostics(identity:string,id:string){
		if(!/^[a-f0-9-]{36}$/.test(id))throw new Error("Invalid local junction identity.");
		const row=this.view(identity)?.runs.junction;
		if(!row||row.id!==id||row.proposal.operation!=="junction")throw new Error("The local junction review changed.");
		let blockers=row.blockers;
		if(!blockers){
			const name=row.proposal.parameters.method==="two-solid-source-ownership"?"ownership-result.json":"junction-result.json";
			const file=join(this.folder(identity),id,"candidate",name);
			if(existsSync(file)){
				const receipt=readNativeJson(file).value as {schemaVersion?:number;source?:{sha256?:string};scope?:{regionNames?:string[];boundsMm?:number[]};blockers?:unknown};
				const w=row.proposal.parameters.window;
				if(receipt.schemaVersion!==1||receipt.source?.sha256!==row.sourceSha256||JSON.stringify(receipt.scope?.regionNames)!==JSON.stringify(w.regions)||
					JSON.stringify(receipt.scope?.boundsMm)!==JSON.stringify([...w.minMm,...w.maxMm])||!Array.isArray(receipt.blockers)||!receipt.blockers.every(b=>typeof b==="string"))throw new Error("The local junction diagnostics do not match this source and window.");
				blockers=receipt.blockers;
			}
		}
		blockers??=[];
		if(!blockers.length&&["blocked","cancelled"].includes(row.status))blockers=[row.message];
		return {blockers:[...new Set(blockers)],details:row.evidence??(row.details??[]).filter(detail=>!blockers!.includes(detail))};
	}
	async preview(identity:string,id:string,signal:AbortSignal,includeSource=false):Promise<InterfacePreview> {
		const basis = await this.ctx.basis(identity);
		const row=Object.values(this.view(identity)?.runs??{}).find(r=>r?.id===id);
		if(!row?.previewSha256||!row.canPreview||!/^[a-f0-9-]{36}$/.test(id))throw new Error("Select the completed local interface operation again.");
		if(row.candidateId){const mesh=await this.mesh(identity,row.meshSource);if(mesh?.id!==row.candidateId||mesh.meshSha256!==row.meshSha256)throw new Error("The contact surface belongs to an earlier candidate.");}
		const file=join(this.folder(identity),id,"surface.json");
		if(await realpath(file)!==file)throw new Error("Invalid interface preview path.");
		const bytes=await readNativeMeshFile(file,12*1024*1024,signal);
		if(sha256(bytes)!==row.previewSha256)throw new Error("The local preview changed after review.");
		const preview:InterfacePreview = JSON.parse(bytes.toString());
		if (!includeSource) return preview;
		if (!this.ctx.home || row.proposal.operation !== "junction" || row.sourceSha256 !== basis.sourceSha256)
			throw new Error("A source-bound local junction candidate is required for comparison.");
		const source = await sourceWindowPreview({...basis,home:this.ctx.home,project:this.ctx.project,worker:this.ctx.worker,
			window:row.proposal.parameters.window,signal});
		await this.ctx.basis(identity);
		if (this.view(identity)?.runs.junction?.id !== id) throw new Error("The candidate changed during the comparison.");
		return {...preview,...source};
	}
	async applyContact(identity:string,id:string){
		if(this.active)throw new Error("Finish the active interface operation first.");
		const row=this.view(identity)?.runs.contacts;
		if(!row?.confirmable||!row.contactMapSha256||row.id!==id||row.proposal.operation!=="contacts"||!/^[a-f0-9-]{36}$/.test(id))throw new Error("Map the full native patch and review its proof first.");
		const mesh=await this.mesh(identity,row.meshSource);
		if(!mesh||mesh.id!==row.candidateId||mesh.meshSha256!==row.meshSha256)throw new Error("The confirmed mesh has changed.");
		if(mesh.spec)await assertMaterialMeshAcceptance(mesh.caseDir,mesh.spec,mesh.regions);
		else if(!mesh.caseDir||(await candidateMeshSnapshot(mesh.caseDir,mesh.regions,new AbortController().signal)).hash!==row.meshSha256)throw new Error("The native mesh bytes changed after contact mapping.");
		const file=join(this.folder(identity),id,"face-resistance.json"),map=readNativeJson(file);
		if(map.hash!==row.contactMapSha256)throw new Error("The face resistance changed after verification.");
		const basis=await this.ctx.basis(identity);
		if(this.view(identity)?.runs.contacts?.id!==id||this.active)throw new Error("A newer contact review is active.");
		this.ctx.applyContact(basis,row.proposal.parameters.regions,map.value as NonNullable<ContactMappingPreview["proposedFaceContactResistance"]>);
	}
	/** Reuses the engineering graft verifier, including the actual strict logs and every proof asset. */
	async verifiedJunction(identity:string,id:string,allowCache=false) {
		const basis=await this.ctx.basis(identity),row=this.view(identity)?.runs.junction;
		if(this.active||!row||row.id!==id||row.status!=="verified"||row.proposal.operation!=="junction"||!row.graftAvailable||!row.junctionReceiptSha256)
			throw new Error("Complete an exact, verified local junction before reviewing adoption.");
		const name=row.proposal.parameters.method==="two-solid-source-ownership"?"ownership-result.json":"junction-result.json";
		const file=join(this.folder(identity),id,"candidate",name),saved=readNativeJson(file);
		if(saved.hash!==row.junctionReceiptSha256)throw new Error("The local junction receipt changed after checking.");
		const receipt=saved.value as {source?:{sha256?:string};scope?:{regionNames?:string[];boundsMm?:number[]}};
		const w=row.proposal.parameters.window;
		if(receipt.source?.sha256!==basis.sourceSha256||JSON.stringify(receipt.scope?.regionNames)!==JSON.stringify(w.regions)||
			JSON.stringify(receipt.scope?.boundsMm)!==JSON.stringify([...w.minMm,...w.maxMm]))throw new Error("The local junction scope changed after checking.");
		const selection={receiptFile:relative(this.ctx.project,file),receiptSha256:saved.hash};
		const raw=saved.value as {candidate?:Record<string,unknown>;continuousProof?:unknown;meshChecks?:{materialOwnership?:unknown;native?:{regions?:Array<{log?:string}>}}};
		const assets=[...Object.values(raw.candidate??{}),raw.continuousProof,raw.meshChecks?.materialOwnership,
			...(raw.meshChecks?.native?.regions??[]).map(region=>({path:region.log}))];
		const paths=[...new Set(assets.flatMap(asset=>asset&&typeof asset==="object"&&"path" in asset&&typeof asset.path==="string"?[join(this.folder(identity),id,"candidate",basename(asset.path))]:[]))];
		const signature=async()=>JSON.stringify(await Promise.all(paths.map(async path=>[path,await candidateFileSignature(path)])));
		const before=await signature(),key=JSON.stringify([identity,id,saved.hash,basis.workflowSettingsSha256]);
		if(!allowCache||this.verifiedJunctionCache?.key!==key||this.verifiedJunctionCache.signature!==before){
			await verifyJunctionSelections(this.ctx.project,{...basis.spec,mesh:{...basis.spec.mesh,junctionRepairs:[selection]}},basis.sourceSha256);
			if(before!==await signature())throw new Error("The local candidate changed during verification.");
			this.verifiedJunctionCache={key,signature:before};
		}
		const current=await this.ctx.basis(identity);
		if(current.workflowSettingsSha256!==basis.workflowSettingsSha256||this.view(identity)?.runs.junction?.id!==id)throw new Error("The task or setup changed during candidate verification.");
		return {basis,selection,receipt};
	}
	cancel(identity:string,id:string){if(this.active?.identity!==identity||this.active.id!==id)throw new Error("The active interface operation changed.");this.active.controller.abort();}
	async close(){this.active?.controller.abort();await this.active?.done;}
}
