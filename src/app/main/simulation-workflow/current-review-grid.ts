import { constants } from "node:fs";
import { mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CandidateMeshReview } from "../../shared/candidate-mesh.ts";
import type { CurrentReviewGridView, ReviewGridSelection } from "../../shared/current-review-grid.ts";
import { candidateFileSignature, candidateMeshFileInventory, candidateFileInventoryMatches } from "../../../engine/foam/candidate-mesh-identity.ts";
import { candidateNativeMetrics } from "../../shared/candidate-native-metrics.ts";

/** A diagnostic selection points to its own immutable strict run, never the newest candidate. */
export class CurrentReviewGridStore {
	readonly file:string;
	private readonly folder:string;
	constructor(folder:string){this.folder=folder;this.file=join(folder,"current-review-grid.json");}
	async select(selection:ReviewGridSelection){await this.save(selection);}
	async clear(){await this.save({closed:true});}
	private async save(value:unknown){
		await mkdir(this.folder,{recursive:true});
		const temporary=join(this.folder,`${randomUUID()}.tmp`);
		await writeFile(temporary,JSON.stringify(value,null,2),{mode:0o600});await rename(temporary,this.file);
	}
	async view(identity:string|undefined,active?:CandidateMeshReview,verifySource?:(selection:ReviewGridSelection)=>Promise<boolean>):Promise<CurrentReviewGridView|undefined>{
		let raw:unknown;
		try{raw=await readJson(this.file,64*1024);}
		catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return;return{status:"stale",message:`The saved review-grid selection is invalid. Select a freshly checked grid again. ${error instanceof Error?error.message:String(error)}`};}
		if(raw&&typeof raw==="object"&&"closed" in raw&&raw.closed===true)return;
		const selection=raw as ReviewGridSelection;
		const sha=/^[a-f0-9]{64}$/;
		if(!selection||selection.version!==1||typeof selection.candidateId!=="string"||!sha.test(selection.identity)||!sha.test(selection.sourceSha256)||!sha.test(selection.settingsSha256)||!sha.test(selection.meshSha256)||typeof selection.caseDir!=="string"||typeof selection.strictReceiptFile!=="string"||!Number.isSafeInteger(selection.cells)||selection.cells<1||!Array.isArray(selection.regions)||!selection.regions.length||selection.regions.some(region=>typeof region!=="string"||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(region)))return{status:"stale",message:"The saved review-grid selection is invalid. Select a freshly checked grid again."};
		const stale=(message:string):CurrentReviewGridView=>({status:"stale",selection,message});
		if(selection.identity!==identity)return stale("The selected review grid belongs to different model/settings. Generate/check and explicitly select a grid for the current setup.");
		try{
			if(verifySource&&!await verifySource(selection))return stale("The selected review grid source or settings changed. Fresh checks and explicit selection are required.");
			if(!selection.strictReceiptFile.startsWith(this.folder+"/"))return stale("The selected grid has no retained strict-run receipt in this task.");
			const receipt=await readJson(selection.strictReceiptFile,8*1024*1024) as CandidateMeshReview;
			if(receipt.id!==selection.candidateId||receipt.identity!==identity||receipt.status!=="passed"||receipt.quality?.mode!=="strict"||receipt.quality.passed!==true||receipt.quality.exitCode!==0||receipt.sourceSha256!==selection.sourceSha256||receipt.settingsSha256!==selection.settingsSha256||receipt.meshSha256!==selection.meshSha256||receipt.caseDir!==selection.caseDir||receipt.cells!==selection.cells||JSON.stringify(receipt.regions)!==JSON.stringify(selection.regions))return stale("The selected grid's retained strict receipt no longer matches its source/settings/hash selection.");
			const expected = await candidateMeshFileInventory(selection.caseDir, selection.regions);
			if (!candidateFileInventoryMatches(expected, receipt.checkedFiles)) {
				return stale("The selected grid has no complete native-file identity inventory for its current native directory layout.");
			}
			for (const file of receipt.checkedFiles!) {
				if (await candidateFileSignature(join(selection.caseDir, file.file)) !== file.signature) {
					return stale("Native file metadata changed after the selected grid's strict run. Re-check that grid and explicitly select its current hash.");
				}
			}
			const manifest=await readJson(join(selection.caseDir,"candidate-mesh.json"),2*1024*1024) as Record<string,unknown>;
			if(manifest.sourceHash!==selection.sourceSha256||manifest.settingsSha256!==selection.settingsSha256)return stale("The selected grid manifest no longer binds the exact source and generation settings.");
			const candidate:CandidateMeshReview={...receipt,settingsBound:true,nativeMetrics:candidateNativeMetrics(manifest),geometryEvidence:manifest.geometryEvidence as CandidateMeshReview["geometryEvidence"]};
			if(active?.id===selection.candidateId&&active.status==="checking")return{status:"checking",selection,candidate,message:"The selected review grid is being rechecked. Its earlier retained receipt is shown; the new strict result is pending."};
			if(active?.id===selection.candidateId&&active.status==="failed"&&active.quality&&!active.quality.passed)return{status:"failed",selection,candidate:active,message:"The latest strict recheck of the selected grid failed. Final acceptance remains blocked."};
			return{status:"current",selection,candidate,message:"Current review grid selected. Native bytes were rehashed at selection; the saved strict receipt, bound manifest and native file metadata remain current. This is not solver/export acceptance."};
		}catch(error){return stale(`The selected grid cannot be verified from its retained receipt and native file metadata. ${error instanceof Error?error.message:String(error)}`);}
	}
}

async function readJson(file:string,limit:number):Promise<unknown>{
	const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
	try{const stat=await handle.stat();if(!stat.isFile()||stat.size>limit)throw new Error("Invalid or oversized review-grid record.");return JSON.parse(await handle.readFile("utf8"));}
	finally{await handle.close();}
}
