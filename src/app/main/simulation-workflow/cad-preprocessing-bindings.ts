import type { CadPreprocessingBinding, CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import type { CadGeometry } from "../../../spec/schema.ts";
import type { InspectedBody } from "../../../engine/cad/inspection-result.ts";
import { cadNameMatches } from "../../../engine/cad/plan.ts";

/** Match plan.ts ownership: earlier rules, including ignore, consume each original instance. */
export function uniqueSourceRegionBodies(geometry:CadGeometry,bodies:InspectedBody[]):Map<string,number>{
	const members=new Map<string,number[]>();
	for(const body of bodies){
		const owner=geometry.bodies.find(rule=>cadNameMatches(rule.cadName,body.cadName));
		if(!owner||owner.role==="ignore")continue;
		const indices=members.get(owner.id)??[];indices.push(body.index);members.set(owner.id,indices);
	}
	return new Map([...members].filter(([,indices])=>indices.length===1).map(([id,indices])=>[id,indices[0]]));
}

/** Material identity can be verified locally; face coverage requires independent evidence. */
export function localCandidateBindings(basis:CandidateBasis,issue:CadPreprocessingIssue,verified=false,sourceBodies:Map<string,number>=new Map()):CadPreprocessingBinding[]{
	const result:CadPreprocessingBinding[]=issue.regions.map(region=>({id:`region:${region}`,label:`Material region · ${region}`,sourceRegion:region,
		candidateRegion:verified?region:undefined,status:verified?"verified":"unresolved",choices:[region],...(sourceBodies.has(region)&&{sourceBodyIndices:[sourceBodies.get(region)!]})}));
	for(const heat of basis.spec.heatSources??[])if(issue.regions.includes(heat.body))result.push({id:`heat:${heat.id}`,label:`Preserved heat input · ${heat.id} · ${heat.powerW} W`,
		sourceRegion:heat.body,candidateRegion:heat.body,status:"protected",choices:[heat.body],...(sourceBodies.has(heat.body)&&{sourceBodyIndices:[sourceBodies.get(heat.body)!]})});
	for(const boundary of basis.spec.boundaries??[]){
		const where=boundary.where;
		if("body" in where&&issue.regions.includes(where.body)||where.kind==="faceGroup"||where.kind==="cadPatch")result.push({id:`boundary:${boundary.id}`,
			label:`Surface binding needs coverage proof · ${boundary.id}`,sourceRegion:"body" in where?where.body:where.kind, status:"unresolved",choices:[]});
		else if(boundary.condition.kind==="inlet"||boundary.condition.kind==="outlet")result.push({id:`boundary:${boundary.id}`,label:`Preserved port · ${boundary.id}`,
			sourceRegion:where.kind,candidateRegion:where.kind,status:"protected",choices:[where.kind]});
	}
	for(const contact of basis.spec.interfaces??[])if(contact.between.some(region=>issue.regions.includes(region)))result.push({id:`contact:${contact.between.join(":")}`,
		label:`Contact law retained; full face mapping requires engineering check · ${contact.between.join(" / ")}`,sourceRegion:contact.between.join(" / "),
		candidateRegion:contact.between.join(" / "),status:"protected",choices:[contact.between.join(" / ")]});
	return result;
}
