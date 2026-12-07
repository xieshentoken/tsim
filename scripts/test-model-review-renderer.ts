import assert from "node:assert/strict";
import { domainFocus } from "../src/app/renderer/viewer/useDomainReview.ts";
import { portFaceCandidates } from "../src/app/renderer/viewer/domainReviewActions.ts";
import type { ThermalDomainFace } from "../src/engine/cad/thermal-domain-preview.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
const patch = { region: "fluid", patch: "opening", regionKind: "fluid" as const, role: "boundary" as const,
	positionsMm: Float32Array.from([2,3,4,5,3,4,2,7,4]), triangles: Uint32Array.from([0,1,2]), temperatureC: new Float32Array(3) };
assert.deepEqual(domainFocus("native-face", [patch], 1)?.bounds, [2,5,3,7,4,4]);
assert.equal(domainFocus("missing", [], 1), undefined);
const face = (id: string, changes: Partial<ThermalDomainFace> = {}): ThermalDomainFace => ({ id, regionId:"fluid",patchId:id,role:"boundary",areaMm2:1,centerMm:[0,0,0],normal:[1,0,0],faceTags:[1],selector:{kind:"domainFace",face:"xMin"},...changes });
const inlet = face("inlet", {role:"inlet",portId:"in"});
const candidates = [inlet, face("outlet",{role:"outlet"}), face("free"), face("other-fluid",{regionId:"other"}), face("interface",{role:"interface"}), face("heater",{selector:{kind:"domainFace",face:"yMax"}}), face("group",{selector:{kind:"faceGroup",id:"wall"}})];
const spec = { boundaries:[],heatSources:[{where:candidates[5].selector}] } as unknown as SimulationSpec;
assert.deepEqual(portFaceCandidates(candidates, inlet, spec).map(row=>row.id), ["outlet","free"]);
console.log("ok native review focus uses exact source triangles; port choices exclude other fluids, interfaces, loads and arbitrary face groups");
