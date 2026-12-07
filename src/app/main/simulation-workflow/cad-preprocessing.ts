import { measureCadIssueOverlap, measureCadOverlapAlert, type CadOverlapEngine } from "./cad-overlap-diagnostics.ts";
import { withOverlapLocations } from "./cad-overlap-locations.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CadOverlapAlertTarget, CadOverlapDiagnostic, CadPreprocessingBinding, CadPreprocessingCandidate, CadPreprocessingFeedback, CadPreprocessingIssue, CadPreprocessingView } from "../../shared/cad-preprocessing.ts";
import type { InterfacePreview, InterfaceProposal } from "../../shared/interface-repair.ts";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { cadPreprocessingIssues, type CadPreprocessingSources } from "./cad-preprocessing-issues.ts";
import { localCandidateBindings, uniqueSourceRegionBodies } from "./cad-preprocessing-bindings.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { cachedSourceInspection } from "../../../engine/cad/worker.ts";
import { protectOutsideSourceFaces } from "./cad-preprocessing-protection.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import type { TaskInterfaceRepair } from "./interface-repair.ts";
import { jsonHash, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";
import { pairedCadRepairPlans, pairedMaterialLabels, type PairedRepairPlan } from "./cad-paired-repair-plan.ts";

type CandidateSelection = { receiptFile: string; receiptSha256: string };
interface PairedRepairRun {
	status: "running" | "blocked" | "review";
	message: string;
	blockers: string[];
	details?: string[];
	nativeLocations?: CadPreprocessingCandidate["nativeLocations"];
	canPreview: boolean;
	selection?: CandidateSelection;
}
export interface PairedCadCandidateAdapter {
	start(basis: CandidateBasis, id: string, plan: PairedRepairPlan): void;
	state(basis: CandidateBasis, id: string): PairedRepairRun;
	cancel(id: string): void;
	close?(): Promise<void>;
	preview(basis: CandidateBasis, id: string, signal: AbortSignal): Promise<InterfacePreview>;
	verify(basis: CandidateBasis, id: string): Promise<CandidateSelection>;
	selection(basis: CandidateBasis, id: string): CandidateSelection;
}
interface SavedCandidate extends CadPreprocessingCandidate {settingsSha256:string;issueSha256:string;proposal?:InterfaceProposal;pairSha256?:string;reviewBinding?:string}
interface SavedReview {version:1;identity:string;taskId:string;sourceSha256:string;selectedIssueId?:string;candidate?:SavedCandidate;feedback?:CadPreprocessingFeedback;overlapDiagnostics?:CadOverlapDiagnostic[]}
interface Context {
	project:string;taskId:string;overlapEngine?:CadOverlapEngine;basis(identity:string):Promise<CandidateBasis>;
	interfaces:Pick<TaskInterfaceRepair,"propose"|"start"|"view"|"verifiedJunction"> & Partial<Pick<TaskInterfaceRepair,"junctionDiagnostics">>;
	sources?():Promise<CadPreprocessingSources>|CadPreprocessingSources;
	portBindings?(identity:string):CadPreprocessingBinding[];
	validateBindings?(identity:string,bindings:CadPreprocessingBinding[]):void;
	adopt(basis:CandidateBasis,selection:CandidateSelection,bindings:CadPreprocessingBinding[]):void;
	paired?: PairedCadCandidateAdapter;
	adoptPair?(basis: CandidateBasis, selection: CandidateSelection, bindings: CadPreprocessingBinding[]): void;
	restorePair?(basis: CandidateBasis, receiptSha256: string): void;
}
const settings=(b:CandidateBasis)=>b.workflowSettingsSha256??jsonHash(b.spec);
function pairedIssueHash(issue: CadPreprocessingIssue) {
	const {proposal: _localProposal, boundsMm: _localBounds, ...pairEvidence}=issue;
	return jsonHash(pairEvidence);
}
const localScope="Finite local CAD/mesh patch only. Adoption adds this verified patch to preparation; whole-source partition, engineering mesh and solver checks remain independent.";
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** One task owns every local decision; external agents can stage parameters, never adopt. */
export class TaskCadPreprocessing {
	private readonly ctx:Context;
	constructor(ctx:Context){this.ctx=ctx;if(!/^[A-Za-z0-9_-]{1,100}$/.test(ctx.taskId))throw new Error("Invalid CAD review task identity.");}
	private folder(identity:string){
		if(!/^[a-f0-9]{64}$/.test(identity))throw new Error("Invalid CAD review identity.");
		return projectGeometryDirectory(this.ctx.project,`.thermal/simulation-workflow/${this.ctx.taskId}/cad-preprocessing/${identity}`);
	}
	private load(b:CandidateBasis):SavedReview {
		const file=join(this.folder(b.identity),"review.json");
		if(!existsSync(file))return {version:1,identity:b.identity,taskId:this.ctx.taskId,sourceSha256:b.sourceSha256};
		const v=readNativeJson(file).value as SavedReview;
		if(!v||v.version!==1||v.identity!==b.identity||v.taskId!==this.ctx.taskId||v.sourceSha256!==b.sourceSha256||
			v.candidate&&(!uuid.test(v.candidate.id)||!uuid.test(v.candidate.runId)||!Array.isArray(v.candidate.bindings)||!Array.isArray(v.candidate.blockers)))
			throw new Error("The saved CAD review does not belong to this source and task.");
		return v;
	}
	private save(v:SavedReview){
		writeWorkflowRecord(join(this.folder(v.identity),"review.json"),v);
		if(v.candidate){
			const archive=projectGeometryDirectory(this.ctx.project,`.thermal/simulation-workflow/${this.ctx.taskId}/cad-preprocessing/${v.identity}/candidates`);
			writeWorkflowRecord(join(archive,`${v.candidate.id}.json`),{version:1,taskId:v.taskId,identity:v.identity,sourceSha256:v.sourceSha256,candidate:v.candidate,feedback:v.feedback});
		}
		if(v.feedback)writeWorkflowRecord(join(projectGeometryDirectory(this.ctx.project,`.thermal/simulation-workflow/${this.ctx.taskId}/cad-preprocessing`),"latest-feedback.json"),v.feedback);
	}
	private feedback(v:SavedReview,b:CandidateBasis,issueId:string,action:CadPreprocessingFeedback["action"],message:string,extra:Partial<CadPreprocessingFeedback>={}){
		v.feedback={id:randomUUID(),identity:b.identity,taskId:this.ctx.taskId,sourceSha256:b.sourceSha256,settingsSha256:settings(b),
			issueId,action,message,createdAt:new Date().toISOString(),...(v.candidate&&{candidateId:v.candidate.id}),...extra};
	}
	private async current(identity:string,sources?:CadPreprocessingSources){
		const basis=await this.ctx.basis(identity);
		if(basis.identity!==identity)throw new Error("The active model changed.");
		const issues=cadPreprocessingIssues(basis,{...await this.ctx.sources?.(),...sources});
		const pairs=this.ctx.paired ? pairedCadRepairPlans(this.ctx.project,this.ctx.taskId,basis,issues) : new Map<string,PairedRepairPlan>();
		for(const issue of issues){
			const plan=pairs.get(issue.id);
			if(plan)issue.pairedRepair={ownerRegion:plan.regionNames[0],windows:plan.selections.length};
		}
		return {basis,issues,pairs};
	}
	private async sourceBodies(b:CandidateBasis){
		const result=new Map<string,number>();
		if(!existsSync(b.sourceFile)||b.spec.geometry.kind!=="cad")return result;
		const source=await inspectedSource(b.sourceFile);
		if(source.sha256!==b.sourceSha256)throw new Error("The source changed before resolving original CAD bindings.");
		const inventory=cachedSourceInspection(source,join(this.ctx.project,".thermal/geometry"));
		return inventory?uniqueSourceRegionBodies(b.spec.geometry,inventory.bodies):result;
	}
	private async bindings(b:CandidateBasis,issue:CadPreprocessingIssue,verified:boolean,saved:CadPreprocessingBinding[]=[]){
		const base=localCandidateBindings(b,issue,verified,await this.sourceBodies(b));
		protectOutsideSourceFaces(this.ctx.project,b,issue,base);
		for(const option of this.ctx.portBindings?.(b.identity)??[]){
			const selected=saved.find(row=>row.id===option.id)?.candidateRegion;
			const replacement={...option,...(selected&&option.choices.includes(selected)&&{candidateRegion:selected,candidateFaceId:selected})};
			const index=base.findIndex(row=>row.id===option.id);if(index<0)base.push(replacement);else base[index]=replacement;
		}
		return base;
	}
	async view(identity?:string,sources?:CadPreprocessingSources):Promise<CadPreprocessingView|undefined>{
		if(!identity)return;
		const {basis,issues,pairs}=await this.current(identity,sources),v=this.load(basis),c=v.candidate;
		if(c?.kind==="paired-ownership"&&!["adopted","rejected"].includes(c.status))
			await this.refreshPair(basis,c,issues.find(issue=>issue.id===c.issueId),pairs.get(c.issueId));
		const row=c&&this.ctx.interfaces.view(identity)?.runs.junction;
		if(c&&c.kind!=="paired-ownership"&&row?.id===c.runId){
			try{
				const messages=this.ctx.interfaces.junctionDiagnostics?.(identity,c.runId)??{
					blockers:row.blockers??(["blocked","cancelled"].includes(row.status)?[row.message]:[]),details:row.evidence??row.details??[]};
				c.blockers=messages.blockers;c.details=messages.details.filter(detail=>!messages.blockers.includes(detail));
			}catch(error){c.blockers=[error instanceof Error?error.message:String(error)];c.details=row.evidence??row.details??[];}
		}
		if(c&&c.kind!=="paired-ownership"&&!['adopted','rejected'].includes(c.status)){
			c.canAdopt=false;
			const issue=issues.find(i=>i.id===c.issueId);
			if(c.settingsSha256!==settings(basis)||!issue||c.issueSha256!==jsonHash(issue)||JSON.stringify(c.proposal)!==JSON.stringify(issue.proposal)){
				c.status="stale";c.canPreview=false;c.message="The source, issue evidence or setup changed. Generate a new candidate.";c.blockers=[c.message];c.reviewId=undefined;
			}else if(!row||row.id!==c.runId||row.sourceSha256!==basis.sourceSha256||JSON.stringify(row.proposal)!==JSON.stringify(c.proposal)){
				c.status="stale";c.canPreview=false;c.message="A newer local interface operation replaced this candidate.";c.blockers=[c.message];c.reviewId=undefined;
			}else{
				c.canPreview=row.canPreview===true;c.message=row.message;
				const selected=c.bindings;c.bindings=await this.bindings(basis,issue,false,selected);
				c.status=row.status==="running"?"running":row.status==="verified"?"review":"blocked";
				if(c.status==="review")try{
					const checked=await this.ctx.interfaces.verifiedJunction(identity,c.runId,true);
					c.bindings=await this.bindings(basis,issue,true,selected);
					c.receiptSha256=checked.selection.receiptSha256;
					this.ctx.validateBindings?.(identity,c.bindings);
				}catch(error){c.canAdopt=false;c.blockers=[...c.blockers,error instanceof Error?error.message:String(error)];}
				if(c.status!=="running")for(const binding of c.bindings.filter(binding=>binding.status==="unresolved"))c.blockers.push(`Unresolved binding · ${binding.label} (${binding.id}).`);
				c.blockers=[...new Set(c.blockers)];
				c.canAdopt=c.status==="review"&&!!c.receiptSha256&&!c.blockers.length;
			}
		}
		let feedback=v.feedback;
		const last=join(projectGeometryDirectory(this.ctx.project,`.thermal/simulation-workflow/${this.ctx.taskId}/cad-preprocessing`),"latest-feedback.json");
		if(existsSync(last)){
			const saved=readNativeJson(last).value as CadPreprocessingFeedback;
			if(saved?.taskId===this.ctx.taskId&&saved.sourceSha256===basis.sourceSha256&&uuid.test(saved.id))feedback=saved;
		}
		const overlapDiagnostics = v.overlapDiagnostics?.flatMap(row => {
			const issue = issues.find(issue => issue.id === row.issueId);
			if (!issue || row.sourceSha256 !== basis.sourceSha256 || row.settingsSha256 !== settings(basis) || jsonHash(issue) !== row.issueSha256) return [];
			return [v.selectedIssueId === issue.id ? withOverlapLocations(this.ctx.project, basis, issue, row) : row];
		});
		return {identity,taskId:this.ctx.taskId,sourceSha256:basis.sourceSha256,settingsSha256:settings(basis),issues,
			selectedIssueId:v.selectedIssueId,candidate:c,feedback,overlapDiagnostics};
	}
	private async refreshPair(basis:CandidateBasis,candidate:SavedCandidate,issue?:CadPreprocessingIssue,plan?:PairedRepairPlan){
		const adapter=this.ctx.paired;
		candidate.canAdopt=false;
		if(!adapter||!issue||!plan||candidate.settingsSha256!==settings(basis)||candidate.issueSha256!==pairedIssueHash(issue)||
			candidate.pairSha256!==jsonHash(plan)){
			candidate.status="stale";candidate.canPreview=false;candidate.reviewId=undefined;
			candidate.message="The source, setup or verified ownership windows changed. Generate a fresh paired candidate.";
			candidate.blockers=[candidate.message];return;
		}
		const run=adapter.state(basis,candidate.runId);
		candidate.status=run.status;candidate.message=run.message;candidate.details=run.details;candidate.nativeLocations=run.nativeLocations;
		candidate.canPreview=run.canPreview;candidate.receiptSha256=run.selection?.receiptSha256;candidate.blockers=[...run.blockers];
		candidate.bindings=pairedMaterialLabels(basis,await this.bindings(basis,issue,run.status==="review",candidate.bindings));
		if(run.status!=="review"||!run.selection){candidate.reviewId=undefined;return;}
		if(basis.spec.mesh.mesher!=="gmsh")candidate.blockers.push("Select the Gmsh tetrahedral mesh plan to adopt this pair.");
		try{this.ctx.validateBindings?.(basis.identity,candidate.bindings);}
		catch(error){candidate.blockers.push(error instanceof Error?error.message:String(error));}
		for(const binding of candidate.bindings.filter(row=>row.status==="unresolved"))candidate.blockers.push(`Unresolved binding · ${binding.label} (${binding.id}).`);
		candidate.canAdopt=!candidate.blockers.length;
	}
	async select(identity:string,issueId:string){
		const {basis,issues}=await this.current(identity),issue=issues.find(i=>i.id===issueId);
		if(!issue)throw new Error("Select an issue from the current source-bound review.");
		const v=this.load(basis);v.selectedIssueId=issueId;
		this.feedback(v,basis,issueId,"selected",`Opened ${issue.title}.`);this.save(v);return this.view(identity);
	}
	private async assertOverlapBasis(basis: CandidateBasis) {
		const after = await this.ctx.basis(basis.identity);
		if (after.sourceSha256 !== basis.sourceSha256 || settings(after) !== settings(basis) ||
			(await inspectedSource(basis.sourceFile)).sha256 !== basis.sourceSha256)
			throw new Error("The source or setup changed during overlap diagnostics. Inspect the current issue again.");
	}
	async measureOverlap(identity:string,issueId:string){
		const {basis,issues}=await this.current(identity),issue=issues.find(i=>i.id===issueId);
		if(!issue||!this.ctx.overlapEngine)throw new Error("Select a current issue with native overlap diagnostics available.");
		const source=await inspectedSource(basis.sourceFile);
		if(source.sha256!==basis.sourceSha256)throw new Error("The source STEP changed before overlap diagnostics.");
		const assertCurrent = () => this.assertOverlapBasis(basis);
		const diagnostic=await measureCadIssueOverlap(this.ctx.project,basis,issue,await this.sourceBodies(basis),this.ctx.overlapEngine,assertCurrent);
		await assertCurrent();const v=this.load(basis);v.selectedIssueId=issueId;
		v.overlapDiagnostics=[...(v.overlapDiagnostics??[]).filter(row=>row.issueId!==issueId),diagnostic];
		this.feedback(v,basis,issueId,"measured",diagnostic.whole.complete?"Full pair volume coverage measured. Connected repair components and protected air gaps still require separate verification.":"Full pair coverage is incomplete. A measured point window does not authorize complete overlap repair.");
		this.save(v);return this.view(identity);
	}
	async measureOverlapAlert(identity: string, issueId: string, target: CadOverlapAlertTarget) {
		const { basis, issues } = await this.current(identity);
		const issue = issues.find(row => row.id === issueId);
		const saved = this.load(basis);
		const diagnostic = saved.overlapDiagnostics?.find(row => row.issueId === issueId && row.sourceSha256 === basis.sourceSha256 &&
			row.settingsSha256 === settings(basis) && row.issueSha256 === jsonHash(issue));
		if (!issue || !diagnostic || !this.ctx.overlapEngine || saved.selectedIssueId !== issueId)
			throw new Error("Open the current CAD issue and its saved native warning before measuring.");
		const alertWindow = await measureCadOverlapAlert(this.ctx.project, basis, issue, diagnostic, target, this.ctx.overlapEngine,
			() => this.assertOverlapBasis(basis));
		const current = this.load(basis);
		if (!current.overlapDiagnostics || !current.overlapDiagnostics.some(row => row.issueId === issueId &&
			row.issueSha256 === diagnostic.issueSha256 && row.whole.evidenceId === diagnostic.whole.evidenceId &&
			row.pointWindow?.evidenceId === diagnostic.pointWindow?.evidenceId))
			throw new Error("The source diagnostic changed while the alert was measured.");
		current.overlapDiagnostics = current.overlapDiagnostics.map(row => row.issueId === issueId ? { ...row, alertWindow } : row);
		this.save(current);
	}
	async prepare(identity:string,issueId:string){
		const {basis,issues}=await this.current(identity),issue=issues.find(i=>i.id===issueId);
		if(!issue?.proposal&&!issue?.pairedRepair)throw new Error("No supported, source-bound repair is available for this issue.");
		if(issue.proposal)await this.ctx.interfaces.propose(identity,issue.proposal);
		const after=await this.ctx.basis(identity);if(settings(after)!==settings(basis))throw new Error("The setup changed while preparing the candidate parameters.");
		return this.select(identity,issueId);
	}
	async generate(identity:string,issueId:string){
		const {basis,issues}=await this.current(identity),issue=issues.find(i=>i.id===issueId);
		const current=this.load(basis).candidate;
		if(current?.kind==="paired-ownership"&&this.ctx.paired?.state(basis,current.runId).status==="running")
			throw new Error("Finish or cancel the current paired repair before generating a local candidate.");
		if(!issue?.proposal)throw new Error("This issue has no verified local repair recipe. Inspect its source evidence first.");
		await this.ctx.interfaces.start(identity,issue.proposal);
		const after=await this.ctx.basis(identity),row=this.ctx.interfaces.view(identity)?.runs.junction;
		if(settings(after)!==settings(basis)||!row||row.sourceSha256!==basis.sourceSha256||JSON.stringify(row.proposal)!==JSON.stringify(issue.proposal))throw new Error("The task changed while starting the candidate.");
		const v=this.load(basis);v.selectedIssueId=issueId;
		v.candidate={id:randomUUID(),issueId,runId:row.id,status:"running",message:row.message,blockers:[],canAdopt:false,scope:localScope,
			settingsSha256:settings(basis),issueSha256:jsonHash(issue),proposal:issue.proposal,
			bindings:await this.bindings(basis,issue,false)};
		this.feedback(v,basis,issueId,"generated",`Started a separate local candidate for ${issue.title}.`);this.save(v);return this.view(identity);
	}
	async generatePair(identity:string,issueId:string){
		const {basis,issues,pairs}=await this.current(identity),issue=issues.find(i=>i.id===issueId),plan=pairs.get(issueId);
		if(!issue||!plan||!this.ctx.paired)throw new Error("Review exact source-bound ownership windows for this pair first.");
		if(basis.spec.mesh.pairedReplacement)throw new Error("Restore the original solids before preparing another paired repair.");
		const v=this.load(basis);
		if(this.ctx.interfaces.view(identity)?.runs.junction?.status==="running")
			throw new Error("Finish the current local CAD operation before starting a paired repair.");
		const bindings=pairedMaterialLabels(basis,await this.bindings(basis,issue,false));
		await this.assertOverlapBasis(basis);
		const runId=randomUUID();
		this.ctx.paired.start(basis,runId,plan);
		v.selectedIssueId=issueId;
		v.candidate={id:randomUUID(),issueId,runId,kind:"paired-ownership",status:"running",
			message:"Checking the two replacement solids against the original assembly.",blockers:[],canAdopt:false,
			scope:"Both solids are reviewed together. The confirmed owner keeps overlap material and positive air gaps are protected.",
			settingsSha256:settings(basis),issueSha256:pairedIssueHash(issue),pairSha256:jsonHash(plan),bindings};
		try{
			this.feedback(v,basis,issueId,"generated",`Started a paired replacement candidate for ${issue.title}.`);this.save(v);
		}catch(error){this.ctx.paired.cancel(runId);throw error;}
		return this.view(identity);
	}
	async cancelPair(identity:string,id:string){
		const basis=await this.ctx.basis(identity),candidate=this.load(basis).candidate;
		if(!uuid.test(id)||candidate?.id!==id||candidate.kind!=="paired-ownership"||!this.ctx.paired)throw new Error("The paired candidate changed.");
		this.ctx.paired.cancel(candidate.runId);
	}
	async close(){await this.ctx.paired?.close?.();}
	async exportPair(identity: string, id: string, receiptSha256: string) {
		const { basis, c } = await this.candidate(identity, id);
		if (c.kind !== "paired-ownership" || !c.canPreview || !this.ctx.paired || c.receiptSha256 !== receiptSha256)
			throw new Error("The selected paired CAD candidate is no longer available for export.");
		const selection = this.ctx.paired.selection(basis, c.runId);
		if (selection.receiptSha256 !== receiptSha256) throw new Error("The paired CAD receipt changed.");
		return { basis, selection };
	}
	async previewPair(identity:string,runId:string,signal:AbortSignal){
		const basis=await this.ctx.basis(identity),saved=this.load(basis).candidate;
		if(saved?.kind!=="paired-ownership"||saved.runId!==runId)return;
		const candidate=(await this.view(identity))?.candidate;
		if(!this.ctx.paired||!candidate?.canPreview||candidate.runId!==runId)throw new Error("The paired candidate is unavailable for preview.");
		const preview=await this.ctx.paired.preview(basis,runId,signal);
		await this.assertOverlapBasis(basis);
		if(this.load(basis).candidate?.runId!==runId)throw new Error("The paired candidate changed during preview.");
		return preview;
	}
	private async candidate(identity:string,id:string){
		if(!uuid.test(id))throw new Error("Invalid CAD candidate identity.");
		const view=await this.view(identity),basis=await this.ctx.basis(identity),v=this.load(basis),c=v.candidate;
		if(!c||c.id!==id||!view?.candidate||['stale','adopted','rejected','running'].includes(view.candidate.status))throw new Error("This candidate is stale, active or already decided. Reopen the current review.");
		Object.assign(c,view.candidate);
		return {basis,v,c};
	}
	async bind(identity:string,id:string,bindingId:string,region:string){
		const {basis,v,c}=await this.candidate(identity,id),binding=c.bindings.find(b=>b.id===bindingId);
		if(c.status!=="review")throw new Error("Verify the local candidate before confirming a correspondence.");
		if(binding?.status==="protected")throw new Error("A protected binding cannot be reassigned by a local candidate.");
		if(!binding||!binding.choices.includes(region)||!binding.candidateFaceId&&region!==binding.sourceRegion)throw new Error("No source-bound correspondence proves that region choice. The binding remains pending.");
		binding.candidateRegion=region;binding.status="verified";c.reviewId=undefined;c.reviewBinding=undefined;
		if(binding.candidateFaceId)binding.candidateFaceId=region;
		this.ctx.validateBindings?.(identity,c.bindings);
		this.feedback(v,basis,c.issueId,"binding",`Confirmed ${binding.label} corresponds to ${region}.`,{bindingId,region});this.save(v);
	}
	private reviewBinding(b:CandidateBasis,c:SavedCandidate){return jsonHash([this.ctx.taskId,b.identity,b.sourceSha256,settings(b),c.id,c.runId,c.receiptSha256,c.issueSha256,c.bindings]);}
	private async verifiedSelection(basis:CandidateBasis,candidate:SavedCandidate){
		if(candidate.kind!=="paired-ownership")return (await this.ctx.interfaces.verifiedJunction(basis.identity,candidate.runId)).selection;
		if(!this.ctx.paired)throw new Error("The paired CAD runtime is unavailable.");
		return this.ctx.paired.verify(basis,candidate.runId);
	}
	async review(identity:string,id:string){
		const {basis,v,c}=await this.candidate(identity,id);
		if(!c.canAdopt)throw new Error(c.blockers.join(" ")||"Resolve the geometry, mesh and binding checks before adoption.");
		const verified=await this.verifiedSelection(basis,c);
		if(verified.receiptSha256!==c.receiptSha256||settings(await this.ctx.basis(identity))!==settings(basis)||
			this.load(basis).candidate?.id!==id)throw new Error("The candidate changed during final review.");
		c.reviewId=randomUUID();c.reviewBinding=this.reviewBinding(basis,c);
		this.feedback(v,basis,c.issueId,"reviewed",c.kind==="paired-ownership"?"Reviewed both verified replacement solids and their material and condition bindings.":"Reviewed the exact local candidate, material bindings and preparation-only scope.");this.save(v);
	}
	async reject(identity:string,id:string){
		const {basis,v,c}=await this.candidate(identity,id);c.status="rejected";c.canAdopt=false;c.reviewId=undefined;
		this.feedback(v,basis,c.issueId,"rejected",`Rejected candidate. ${c.message}`);this.save(v);
	}
	async adopt(identity:string,id:string,reviewId:string){
		const {basis,v,c}=await this.candidate(identity,id);
		if(!c.canAdopt||!uuid.test(reviewId)||c.reviewId!==reviewId||c.reviewBinding!==this.reviewBinding(basis,c))throw new Error("Review the current candidate and settings before adopting it.");
		const verified=await this.verifiedSelection(basis,c),after=await this.ctx.basis(identity);
		if(settings(after)!==settings(basis)||verified.receiptSha256!==c.receiptSha256||this.load(after).candidate?.reviewId!==reviewId)throw new Error("The candidate or settings changed after review.");
		if(c.kind==="paired-ownership"){
			if(!this.ctx.adoptPair)throw new Error("Paired replacement is unavailable in this task.");
			this.ctx.adoptPair(after,verified,c.bindings);
		}else this.ctx.adopt(after,verified,c.bindings);
		c.status="adopted";c.canAdopt=false;c.reviewId=undefined;
		this.feedback(v,basis,c.issueId,"adopted",c.kind==="paired-ownership"?"Replaced both solids for the current setup. Review the computational domains and prepare the engineering mesh.":"Adopted the verified finite patch into local preparation. Engineering partition, mesh and solver gates remain required.");this.save(v);
	}
	async restorePair(identity:string,id:string){
		const basis=await this.ctx.basis(identity),v=this.load(basis),c=v.candidate;
		if(!uuid.test(id)||c?.id!==id||c.kind!=="paired-ownership"||c.status!=="adopted"||!c.receiptSha256||!this.ctx.restorePair)
			throw new Error("The active replacement cannot be restored from this review.");
		this.ctx.restorePair(basis,c.receiptSha256);
		c.status="stale";c.canPreview=false;c.message="Restored the previous CAD geometry for this setup.";this.save(v);
	}
}
