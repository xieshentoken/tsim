import { measuredMatingFaceProtection, measuredPartitionWitnesses } from "../../shared/measured-interface-windows.ts";
import { Value } from "typebox/value";
import { SimulationSpec } from "../../../spec/schema.ts";
import type { ProjectState, SpecChange } from "../../../agent/project-state.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import type { RefinementRequest } from "../../shared/interface-repair.ts";

/** A reviewed finite patch changes only preparation inputs; it never substitutes the source STEP. */
export function adoptLocalJunction(state:ProjectState,save:(draft:Record<string,unknown>)=>void,basis:CandidateBasis,graft:{receiptFile:string;receiptSha256:string},portChanges:SpecChange[]=[]) {
	if(state.hash()!==basis.workflowSettingsSha256)throw new Error("The setup changed after local candidate review.");
	const current=state.spec();
	if(!current||current.geometry.kind!=="cad")throw new Error("The current setup is incomplete.");
	const mesh={...current.mesh,junctionRepairs:[...(current.mesh.junctionRepairs??[]).filter(row=>row.receiptSha256!==graft.receiptSha256),graft]};
	if(!Value.Check(SimulationSpec,{...current,mesh}))throw new Error("The candidate cannot enter the current preparation settings.");
	state.applyChanges([...portChanges,{path:"/mesh/junctionRepairs",value:mesh.junctionRepairs,source:"user",rationale:"Adopted a reviewed finite local CAD patch."}],next=>{
		if(!Value.Check(SimulationSpec,next))throw new Error("The reviewed native face mappings are invalid.");save(next);
	});state.restoreDraft(state.draft);
}

/** A native pair revision replaces geometry through the preparation contract while preserving region IDs. */
export function adoptPairedCadRepair(state: ProjectState, save: (draft: Record<string, unknown>) => void,
	basis: CandidateBasis, selection: {receiptFile: string; receiptSha256: string}, portChanges: SpecChange[]) {
	if (state.hash() !== basis.workflowSettingsSha256) throw new Error("The setup changed after paired candidate review.");
	const current = state.spec();
	if (!current || current.geometry.kind !== "cad" || current.mesh.mesher !== "gmsh")
		throw new Error("Select the Gmsh tetrahedral mesh plan for the paired replacement.");
	if (current.mesh.pairedReplacement) throw new Error("Restore the current paired replacement before selecting another.");
	if (portChanges.length) throw new Error("This replacement requires an independently verified port assignment before adoption.");
	state.applyChanges([{ path: "/mesh/pairedReplacement", value: selection, source: "user",
		rationale: "Adopted a reimported, source-bound paired CAD revision with verified material ownership." }], next => {
		if (!Value.Check(SimulationSpec, next)) throw new Error("The paired geometry revision cannot enter the current setup.");
		save(next);
	});
	state.restoreDraft(state.draft);
}

export function restorePairedCadRepair(state: ProjectState, save: (draft: Record<string, unknown>) => void,
	basis: CandidateBasis, receiptSha256: string) {
	if (state.hash() !== basis.workflowSettingsSha256) throw new Error("The setup changed before restoration.");
	const current = state.spec();
	if (current?.mesh.pairedReplacement?.receiptSha256 !== receiptSha256) throw new Error("This paired revision is no longer active.");
	const mesh = { ...current.mesh };
	delete mesh.pairedReplacement;
	const next = { ...structuredClone(state.draft), mesh };
	if (!Value.Check(SimulationSpec, next)) throw new Error("The previous geometry cannot enter the current setup.");
	save(next);
	state.restoreDraft(next);
}

export function configureInterfaceRefinement(state:ProjectState,save:(draft:Record<string,unknown>)=>void,basis:CandidateBasis,p:RefinementRequest,graft?:{receiptFile:string;receiptSha256:string}) {
	if(state.hash()!==basis.workflowSettingsSha256)throw new Error("Mesh settings changed. Reopen the review.");
	const {window:w}=p;
	const metres=(xyz:[number,number,number]):[number,number,number]=>[xyz[0]/1000,xyz[1]/1000,xyz[2]/1000];
	const scope={regions:w.regions,min:metres(w.minMm),max:metres(w.maxMm),size:p.meshSizeMm/1000,thickness:p.transitionMm/1000};
	const previous=basis.spec.mesh.cadBoundaryRefinement;
	if(previous&&previous.sourceSha256!==basis.sourceSha256)throw new Error("Existing refinement windows belong to another STEP. Review the current mesh settings.");
	const partitionMethod = p.partitionMethod ?? previous?.partitionMethod;
	if (partitionMethod === "source-shells" && basis.spec.fluidDomain?.kind !== "enclosure") {
		throw new Error("Preserving source shells requires a plain enclosing fluid domain.");
	}
	if (p.repairNativeSolids && partitionMethod !== "source-shells") throw new Error("Native solid repair requires source-shell partition.");
	const repairNativeSolids = partitionMethod === "source-shells" && (p.repairNativeSolids ?? previous?.repairNativeSolids);
	const witnesses = partitionMethod === "source-shells" ? [...(previous?.partitionWitnesses ?? [])] : [];
	if (p.useMeasuredSites) {
		if (partitionMethod !== "source-shells" || !measuredPartitionWitnesses(basis.sourceSha256).length) throw new Error("Measured sites require the matching STEP and source-shell partition.");
		for (const measured of measuredPartitionWitnesses(basis.sourceSha256)) {
			const present = witnesses.find(w=>w.label===measured.label);
			if (!present) witnesses.push(measured);
			else if (present.expectedRegion!==measured.expectedRegion || present.point.some((v,i)=>v!==measured.point[i]) ||
				present.sourceRegions.length!==measured.sourceRegions.length || !present.sourceRegions.every(id=>measured.sourceRegions.includes(id))) {
				throw new Error("A saved partition witness conflicts with the measured Measured site " + measured.label);
			}
		}
	}
	const protectedFaces = repairNativeSolids ? [...(previous?.sourceFaceProtections ?? [])] : [];
	const measuredFaces = p.useMeasuredSites && repairNativeSolids && measuredMatingFaceProtection(basis.sourceSha256);
	if (measuredFaces && basis.spec.geometry.kind === "cad" && basis.spec.geometry.bodies?.some(b=>b.id===measuredFaces.region)) {
		const saved = protectedFaces.find(b=>b.region===measuredFaces.region);
		if (!saved) protectedFaces.push(measuredFaces);
		else if (saved.originalBrepSha256!==measuredFaces.originalBrepSha256) throw new Error("The registered mating faces refer to another source solid.");
		else protectedFaces[protectedFaces.indexOf(saved)] = {...saved,faces:[...new Set([...saved.faces,...measuredFaces.faces])]};
	}
	const scopes=(previous?.scopes??[]).filter(s=>!(s.regions.every(r=>scope.regions.includes(r))&&s.min.every((v,i)=>v===scope.min[i])&&s.max.every((v,i)=>v===scope.max[i])));
	const mesh={...basis.spec.mesh,mesher:"gmsh" as const,...(graft&&{junctionRepairs:[...(basis.spec.mesh.junctionRepairs??[]).filter(r=>r.receiptSha256!==graft.receiptSha256),graft]}),cadBoundaryRefinement:{sourceSha256:basis.sourceSha256,...(partitionMethod==="source-shells"&&{partitionMethod}),...(repairNativeSolids&&{repairNativeSolids}),...(protectedFaces.length>0&&{sourceFaceProtections:protectedFaces}),...(witnesses.length>0&&{partitionWitnesses:witnesses}),scopes:[...scopes,scope],
		acceptance:{volumeRelativeTolerance:p.volumeTolerance,interfaceAreaRelativeTolerance:p.areaTolerance}}};
	if(!Value.Check(SimulationSpec,{...basis.spec,mesh}))throw new Error("The requested refinement is outside the supported mesh settings.");
	const draft={...structuredClone(state.draft),mesh};
	save(draft);state.restoreDraft(draft);
}
