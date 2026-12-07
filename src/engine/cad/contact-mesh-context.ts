import { join } from "node:path";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { candidateMeshSnapshot } from "../foam/candidate-mesh-identity.ts";

/** Internal read-only mesh access boundary. Engineering contexts are constructed
 * only after their independent material/native acceptance gate has passed. */
export interface ContactMeshContext {
	kind:"candidate-review-grid"|"engineering-case";
	caseDir:string;
	manifest:{sourceHash:string;regions:Array<{name:string;bodyId?:string;kind?:string}>};
	settingsSha256?:string;
	snapshot(signal?:AbortSignal):Promise<{hash:string}>;
}
export async function candidateContactMeshContext(caseDir:string,signal?:AbortSignal):Promise<ContactMeshContext> {
	const manifest=JSON.parse((await readNativeMeshFile(join(caseDir,"candidate-mesh.json"),2*1024*1024,signal)).toString());
	if(!manifest||!Array.isArray(manifest.regions))throw new Error("The review grid has no native region manifest.");
	return {kind:"candidate-review-grid",caseDir,manifest,settingsSha256:typeof manifest.settingsSha256==="string"&&/^[a-f0-9]{64}$/.test(manifest.settingsSha256)?manifest.settingsSha256:undefined,snapshot:signal=>candidateMeshSnapshot(caseDir,manifest.regions.map((r:{name:string})=>r.name),signal??new AbortController().signal)};
}
