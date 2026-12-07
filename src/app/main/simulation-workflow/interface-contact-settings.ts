import { Value } from "typebox/value";
import { Interface } from "../../../spec/schema.ts";
import type { ContactMappingPreview } from "../../shared/contact-mapping.ts";
import type { ProjectState } from "../../../agent/project-state.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";

export function applyMappedContact(state:ProjectState,save:(draft:Record<string,unknown>)=>void,basis:CandidateBasis,pair:[string,string],mapped:NonNullable<ContactMappingPreview["proposedFaceContactResistance"]>) {
	if(basis.workflowSettingsSha256!==state.hash()||mapped.sourceSha256!==basis.sourceSha256)throw new Error("Contact settings changed. Map the current mesh again.");
	const next={between:pair,resistance:mapped};
	if(!Value.Check(Interface,next))throw new Error("The proposed face resistance is invalid.");
	const rows=basis.spec.interfaces,match=rows.filter(r=>pair.every(id=>r.between.includes(id)));
	if(match.length>1)throw new Error("Resolve duplicate contact definitions before applying this map.");
	const draft={...structuredClone(state.draft),interfaces:[...rows.filter(r=>!match.includes(r)),next]};
	save(draft);state.restoreDraft(draft);
}
