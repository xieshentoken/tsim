import { writeFile } from "node:fs/promises";
import type { CandidateMeshReview } from "../../shared/candidate-mesh.ts";

/** Preserve every native attempt independently of the mutable latest-task pointer. */
export async function retainCandidateCheck(record:CandidateMeshReview):Promise<CandidateMeshReview> {
	if(!record.logFile)return record;
	const strictReceiptFile=record.logFile.replace(/\.log$/,".json");
	if(strictReceiptFile===record.logFile)throw new Error("The native check log has no receipt-safe name.");
	const receipt={...record,strictReceiptFile};
	await writeFile(strictReceiptFile,JSON.stringify(receipt,null,2),{flag:"wx",mode:0o444});
	return receipt;
}
