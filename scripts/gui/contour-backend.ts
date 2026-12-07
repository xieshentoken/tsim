/** Offline GUI tests use the production sidecar store and PNG writer on generated results. */
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ContourViews } from "../../src/app/main/contour-views.ts";
import { saveContourImage } from "../../src/app/main/contour-images.ts";
import type { ViewPayload } from "../../src/app/shared/api.ts";
import type { ContourSave, ContourImage } from "../../src/app/shared/contours.ts";

export function contourBackend(profile: string) {
	const project = join(profile,"contour-project"), store = new ContourViews();
	mkdirSync(project,{recursive:true});
	return {
		prepare(payload: ViewPayload) {
			const id = createHash("sha256").update(payload.request.runId).digest("hex");
			const caseDir = join(project,"cases",id);mkdirSync(join(caseDir,".thermal"),{recursive:true});
			for (const file of ["case.json","run.json"]) if(!existsSync(join(caseDir,".thermal",file))) writeFileSync(join(caseDir,".thermal",file),JSON.stringify({runId:payload.request.runId,time:payload.bundle.time}));
			return store.prepare(project,caseDir,payload.request.runId,payload.bundle);
		},
		save: (input: ContourSave)=>store.save(project,input),
		export: (input: ContourImage,cancel: boolean)=>saveContourImage(input,key=>store.assertCurrent(project,key),async()=>cancel?undefined:join(profile,"exported-contour.png")),
	};
}
