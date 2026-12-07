import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Home } from "../../../platform/home.ts";
import { auditCandidateContacts, type SourceContactAudit } from "../../../engine/cad/candidate-contact-audit.ts";
import { readNativeMeshFile } from "../../../engine/foam/poly-mesh-ascii.ts";
import type { CandidateContactAuditView, CandidateMeshReview } from "../../shared/candidate-mesh.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";

/** Separate diagnostic receipts cannot set mesh, geometry, or contact acceptance. */
export class TaskCandidateContactAudit {
	private readonly folder: string;
	private readonly file: string;
	private readonly home?: Home;
	private readonly project: string;
	private readonly geometryWorkerPath?: string;
	private readonly readBasis: (identity: string) => Promise<CandidateBasis>;
	private readonly readCandidate: (identity: string, id: string) => Promise<CandidateMeshReview>;
	private current?: CandidateContactAuditView;
	private controller?: AbortController;
	constructor(opts: { home?: Home; project: string; folder: string; geometryWorkerPath?: string; readBasis: TaskCandidateContactAudit["readBasis"]; readCandidate: TaskCandidateContactAudit["readCandidate"] }) {
		this.home=opts.home; this.project=opts.project; this.geometryWorkerPath=opts.geometryWorkerPath;
		this.readBasis=opts.readBasis; this.readCandidate=opts.readCandidate;
		this.folder=join(opts.folder,"source-contact-audits"); this.file=join(this.folder,"receipt.json");
	}
	async view(candidate: CandidateMeshReview): Promise<CandidateContactAuditView | undefined> {
		if (!this.current) {
			try {
				const record=JSON.parse(await readFile(this.file,"utf8")) as CandidateContactAuditView;
				this.current=record.status === "running" ? {...record,status:"failed",message:"The source contact audit was interrupted. Run it again."} : record;
			} catch(error) { if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error; }
		}
		if (!this.current || this.current.candidateId!==candidate.id || this.current.identity!==candidate.identity ||
			this.current.sourceSha256!==candidate.sourceSha256 || this.current.candidateSha256!==candidate.meshSha256) {
			this.controller?.abort(); return;
		}
		return this.current;
	}
	private async save(record: CandidateContactAuditView) {
		this.current=record; await mkdir(this.folder,{recursive:true});
		const temporary=join(this.folder,`${randomUUID()}.tmp`);
		await writeFile(temporary,JSON.stringify(record,null,2),{mode:0o600}); await rename(temporary,this.file);
	}
	private async basis(identity:string,id:string) {
		const [source,candidate]=await Promise.all([this.readBasis(identity),this.readCandidate(identity,id)]);
		if(!candidate.caseDir || !candidate.meshSha256 || ["generating","checking"].includes(candidate.status)) throw new Error("Finish the native candidate checks before auditing source contacts.");
		return {source,candidate};
	}
	async run(identity:string,id:string) {
		if(!this.home)throw new Error("The CAD runtime is unavailable.");
		if(this.controller)throw new Error("Wait for the source contact audit or cancel it.");
		const {source,candidate}=await this.basis(identity,id);
		const controller=this.controller=new AbortController();
		const record:CandidateContactAuditView={candidateId:id,identity,sourceSha256:source.sourceSha256,candidateSha256:candidate.meshSha256!,status:"running",message:"Reading native material interface faces and exact source geometry…",origin:"computed"};
		void this.save(record).then(async()=>{
			const receipt=await auditCandidateContacts({home:this.home!,projectDir:this.project,sourceFile:source.sourceFile,sourceSha256:source.sourceSha256,spec:source.spec,caseDir:candidate.caseDir!,outputParent:this.folder,geometryWorkerPath:this.geometryWorkerPath,signal:controller.signal,onProgress:message=>{if(this.current)this.current={...this.current,message};}});
			const latest=await this.basis(identity,id);
			if(latest.candidate.meshSha256!==receipt.candidateSha256)throw new Error("The candidate changed during the source contact audit.");
			controller.signal.throwIfAborted();
			await this.save({...record,status:"complete",message:"Source contact audit complete. Measured gaps and overlaps remain engineering findings; no contact law was adopted.",receipt});
		}).catch(async error=>{
			await this.save({...record,status:controller.signal.aborted?"cancelled":"failed",message:error instanceof Error?error.message:String(error)});
		}).finally(()=>{if(this.controller===controller)this.controller=undefined;});
	}
	cancel(id:string) { if(this.current?.candidateId!==id)throw new Error("The contact audit belongs to a different candidate."); this.controller?.abort(); }
	async load(identity:string,id:string,file:string) {
		if(this.controller)throw new Error("Wait for the source contact audit or cancel it.");
		const {source,candidate}=await this.basis(identity,id);
		const canonical=await realpath(file);
		const receipt=validateAudit(JSON.parse((await readNativeMeshFile(canonical,4*1024*1024)).toString("utf8")));
		if(receipt.sourceSha256!==source.sourceSha256 || receipt.candidateSha256!==candidate.meshSha256)throw new Error("This source audit does not match the current STEP and checked native candidate hash.");
		const manifest=JSON.parse((await readNativeMeshFile(join(candidate.caseDir!,"candidate-mesh.json"),2*1024*1024)).toString("utf8"));
		const solidIds=source.spec.geometry.kind==="cad" ? source.spec.geometry.bodies.filter(b=>b.role==="solid").map(b=>b.id) : [];
		const solids=new Set<string>(manifest.regions.filter((r:{name:string;bodyId?:string})=>solidIds.includes(r.bodyId??r.name)).map((r:{name:string})=>r.name));
		const expected=(candidate.boundaries??[]).filter(p=>p.neighbour&&solids.has(p.region)&&solids.has(p.neighbour)&&p.region.localeCompare(p.neighbour)<0);
		const sourceIds=new Map<string,string>(manifest.regions.map((r:{name:string;bodyId?:string})=>[r.name,r.bodyId??r.name]));
		if(receipt.pairs.some(pair=>pair.bodyIds[0]!==sourceIds.get(pair.regions[0])||pair.bodyIds[1]!==sourceIds.get(pair.regions[1])))throw new Error("The source audit contains different body IDs for the native regions.");
		const expectedPairs=new Map<string,number>();
		for(const patch of expected){const key=JSON.stringify([patch.region,patch.neighbour]);expectedPairs.set(key,(expectedPairs.get(key)??0)+patch.faces);}
		if(receipt.coverage.totalFaces!==expected.reduce((sum,p)=>sum+p.faces,0)||receipt.pairs.length!==expectedPairs.size||new Set(receipt.pairs.map(pair=>JSON.stringify(pair.regions))).size!==receipt.pairs.length||receipt.pairs.some(pair=>expectedPairs.get(JSON.stringify(pair.regions))!==pair.totalFaces))throw new Error("The audit does not cover the current native solid-solid boundary inventory.");
		await this.save({candidateId:id,identity,sourceSha256:source.sourceSha256,candidateSha256:candidate.meshSha256!,status:"complete",message:"Loaded audit evidence matches the current source and candidate hashes. No contact or thermal acceptance was granted.",origin:"loaded",receipt:{...receipt,file:canonical}});
	}
}

function validateAudit(raw:unknown):SourceContactAudit {
	if(!raw||typeof raw!=="object")throw new Error("Invalid source contact audit.");
	const report=raw as SourceContactAudit;
	const sha=/^[a-f0-9]{64}$/;
	const count=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>=0;
	if(report.schemaVersion!==1||!["occt-axis-ray-native-face-centres-v1","occt-normal-ray-native-polyhedra-v2"].includes(report.method)||!sha.test(report.sourceSha256)||!sha.test(report.candidateSha256)||!sha.test(report.sourceBrepSha256)||!report.coverage||!count(report.coverage.totalFaces)||!count(report.coverage.auditedFaces)||report.coverage.auditedFaces>report.coverage.totalFaces||report.coverage.complete!==(report.coverage.auditedFaces===report.coverage.totalFaces)||!Array.isArray(report.pairs)||!report.categories||Object.values(report.categories).some(value=>!count(value))||Object.values(report.categories).reduce((a,b)=>a+b,0)!==report.coverage.auditedFaces||!Number.isFinite(report.numericalToleranceMm)||report.numericalToleranceMm<=0||!Array.isArray(report.limits)||report.limits.some(value=>typeof value!=="string")||!report.gapSigns||Object.values(report.gapSigns).some(value=>!count(value))||Object.values(report.gapSigns).reduce((a,b)=>a+b,0)!==report.coverage.auditedFaces)throw new Error("Malformed source contact audit contract.");
	for(const pair of report.pairs)if(!Array.isArray(pair.regions)||pair.regions.length!==2||pair.regions.some(r=>typeof r!=="string")||!Array.isArray(pair.bodyIds)||pair.bodyIds.length!==2||pair.bodyIds.some(id=>typeof id!=="string")||!count(pair.totalFaces)||!count(pair.auditedFaces)||pair.auditedFaces>pair.totalFaces||!Array.isArray(pair.witnesses)||pair.witnesses.length>24||pair.witnesses.some(witness=>!witness||typeof witness!=="object"||!("ownerCell" in witness)||!("cellCentreMm" in witness)||!("neighbourCellCentreMm" in witness))||(pair.belowToleranceNonzeroFaces!==undefined&&(!count(pair.belowToleranceNonzeroFaces)||pair.belowToleranceNonzeroFaces>pair.auditedFaces))||!pair.categories||Object.values(pair.categories).some(value=>!count(value))||Object.values(pair.categories).reduce((a,b)=>a+b,0)!==pair.auditedFaces||(pair.minGapMm!==undefined&&!Number.isFinite(pair.minGapMm))||(pair.maxGapMm!==undefined&&!Number.isFinite(pair.maxGapMm)))throw new Error("Malformed contact pair evidence.");
	if(report.pairs.reduce((sum,pair)=>sum+pair.auditedFaces,0)!==report.coverage.auditedFaces||report.pairs.reduce((sum,pair)=>sum+pair.totalFaces,0)!==report.coverage.totalFaces)throw new Error("The source contact audit pair coverage is incomplete.");
	return report;
}
