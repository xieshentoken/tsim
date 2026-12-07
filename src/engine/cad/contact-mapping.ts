import { contactFaceKey } from "../../spec/face-contact.ts";
import type { ContactMappingFace, ContactMappingPreview } from "../../app/shared/contact-mapping.ts";
import { contactFacetQuadrature } from "../foam/contact-facet-quadrature.ts";

type Point = number[];
export interface MappingNativeFace { region: string; face: number; ownerCell: number; pointsMm: Point[]; pointsM?: Point[]; cellCentreMm: Point; cellVolumeMm3: number; areaVectorMm2: Point; }
export interface MappingProbe { facet: number; pointMm: Point; weightMm2: number; category: string; sourceGapMm?: number; endpointOffsetsMm?: number[]; }
export interface MappingProbeFace { region: string; neighbour: string; face: number; neighbourFace: number; actualSourceOwnershipAgrees: boolean; probes: MappingProbe[]; }
export interface MappingProbeReport { sourceSha256: string; sourceBrepSha256: string; candidateSha256: string; nativeGeometrySha256: string; numericalToleranceMm: number; faces: MappingProbeFace[]; }
export interface MappingVoidReport { sourceSha256: string; sourceBrepSha256: string; candidateSha256: string; nativeGeometrySha256: string; segments: Array<{ regions: string[]; face: number; neighbourFace: number; probe: number; status: string; sourceGapMm: number; }> }
const finitePoint = (p: Point) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
const samePoint = (a: Point, b: Point) => finitePoint(a) && finitePoint(b) && a.every((v, i) => Math.abs(v-b[i]) <= 1e-11);
const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= 1e-10*Math.max(1, Math.abs(a), Math.abs(b));
const key = (region: string, face: number) => JSON.stringify([region, face]);

/** Reject stale, duplicated, reordered or incomplete evidence instead of finding a nearest face.
 * A complete quadrature inventory covers its discrete nodes, not the CAD area between them.
 */
export function buildContactMappingPreview(input: { nativeFaces: MappingNativeFace[]; probes: MappingProbeReport; voids: MappingVoidReport; expectedSourceSha256: string; expectedCandidateSha256: string; conductivityWPerMK?: number }): ContactMappingPreview {
	const { probes, voids } = input;
	for (const name of ["sourceSha256", "sourceBrepSha256", "candidateSha256", "nativeGeometrySha256"] as const)
		if (!/^[a-f0-9]{64}$/.test(probes[name]) || probes[name] !== voids[name]) throw new Error(`Contact mapping ${name} differs between source evidence.`);
	if (input.expectedSourceSha256 !== probes.sourceSha256 || input.expectedCandidateSha256 !== probes.candidateSha256) throw new Error("Contact mapping source or candidate identity changed.");
	if (!(probes.numericalToleranceMm > 0) || !Number.isFinite(probes.numericalToleranceMm)) throw new Error("Invalid contact mapping numerical tolerance.");
	if (input.conductivityWPerMK !== undefined && (!(input.conductivityWPerMK > 0) || !Number.isFinite(input.conductivityWPerMK))) throw new Error("Continuum conductivity must be finite and positive.");
	if (!probes.faces.length || probes.faces.length > 512) throw new Error("Contact mapping needs a bounded selected face inventory.");
	const native = new Map<string, MappingNativeFace>();
	for (const face of input.nativeFaces) {
		if (!Number.isSafeInteger(face.face) || face.face < 0 || !Number.isSafeInteger(face.ownerCell) || face.ownerCell < 0 || !finitePoint(face.cellCentreMm) || !(face.cellVolumeMm3 > 0) || !Number.isFinite(face.cellVolumeMm3)) throw new Error("Invalid actual native face/cell geometry.");
		if (native.has(key(face.region, face.face))) throw new Error("Duplicate native face identity.");
		native.set(key(face.region, face.face), face);
	}
	const segments = new Map<string, MappingVoidReport["segments"][number]>();
	for (const segment of voids.segments) {
		const id=JSON.stringify([segment.regions,segment.face,segment.neighbourFace,segment.probe]);
		if (segments.has(id)) throw new Error("Duplicate source-void segment evidence.");
		segments.set(id,segment);
	}
	const used = new Set<string>(), usedSegments = new Set<string>();
	let count=0, area=0, weights=0;
	const faces: ContactMappingFace[] = probes.faces.map(face => {
		const left=native.get(key(face.region,face.face)), right=native.get(key(face.neighbour,face.neighbourFace));
		if (!left || !right || left.region === right.region) throw new Error("A reciprocal native contact face is missing.");
		for (const row of [left,right]) { const id=key(row.region,row.face); if(used.has(id))throw new Error("A native contact face was paired more than once."); used.add(id); }
		if (contactFaceKey(left.pointsMm) !== contactFaceKey(right.pointsMm)) throw new Error("Reciprocal native contact polygon cycles differ.");
		const magnitude=Math.hypot(...left.areaVectorMm2);
		if (!finitePoint(left.areaVectorMm2) || !finitePoint(right.areaVectorMm2) || !(magnitude>0) || Math.hypot(...left.areaVectorMm2.map((v,i)=>v+right.areaVectorMm2[i])) > magnitude*1e-9) throw new Error("Reciprocal native contact orientations differ.");
		if(left.pointsM || right.pointsM){
			if(!left.pointsM||!right.pointsM||contactFaceKey(left.pointsM)!==contactFaceKey(right.pointsM)||left.pointsM.length!==left.pointsMm.length||left.pointsM.some((p,i)=>!samePoint(p.map(v=>v*1000),left.pointsMm[i])))throw new Error("Original native metre geometry differs from source-probe geometry.");
		}
		const quadrature=contactFacetQuadrature(left.pointsMm,left.areaVectorMm2);
		const expected=quadrature.facets.flatMap(f=>f.samples.map(s=>({...s,facet:f.index,normal:f.normal})));
		if (expected.length !== face.probes.length) throw new Error("Source probes do not cover the complete selected quadrature inventory.");
		let faceWeights=0;
		for (const [i,p] of face.probes.entries()) {
			const e=expected[i];
			if (p.facet!==e.facet || !samePoint(p.pointMm,e.pointMm) || !(p.weightMm2>0) || !close(p.weightMm2,e.weightMm2)) throw new Error("Source probe geometry, order or area differs from the actual native facet.");
			if (p.sourceGapMm !== undefined && !Number.isFinite(p.sourceGapMm)) throw new Error("A source gap is non-finite.");
			if ((p.category==="zero_normal_gap" && p.sourceGapMm!==0) || (p.category==="negative_normal_gap" && !(p.sourceGapMm! < -probes.numericalToleranceMm))) throw new Error("Source gap classification contradicts the raw signed distance.");
			faceWeights+=p.weightMm2;
		}
		if (!close(faceWeights,quadrature.areaMm2)) throw new Error("Native facet sample weights do not close area.");
		const blockedReasons: string[]=[];
		if (!face.actualSourceOwnershipAgrees) blockedReasons.push("source_owner_mismatch");
		const classes=new Set(face.probes.map(p=>p.category));
		const classification=classes.size>1?"mixed":classes.has("zero_normal_gap")?"sampled_zero":classes.has("positive_normal_gap")?"sampled_positive_gap":classes.has("negative_normal_gap")?"sampled_overlap":"unresolved";
		if (classification === "unresolved" || classification === "mixed") blockedReasons.push(classification);
		if (classification === "sampled_overlap") blockedReasons.push("source_overlap_requires_explicit_policy");
		let voidComplete=true;
		for (const [i,p] of face.probes.entries()) if (p.category === "positive_normal_gap") {
			if (!(p.sourceGapMm! > probes.numericalToleranceMm)) throw new Error("Positive source classification contradicts raw gap/tolerance.");
			const id=JSON.stringify([[face.region,face.neighbour],face.face,face.neighbourFace,i]),segment=segments.get(id);
			if (!segment || !close(segment.sourceGapMm,p.sourceGapMm!)) throw new Error("Positive source probe has missing or inconsistent all-solid exclusion evidence.");
			usedSegments.add(id);
			if (segment.status!=="source_free_open_segment") voidComplete=false;
		}
		if (!voidComplete) blockedReasons.push("source_gap_occupied_or_unresolved");
		const row: ContactMappingFace={regions:[left.region,right.region],faces:[left.face,right.face],ownerCells:[left.ownerCell,right.ownerCell],pointsMm:left.pointsMm,pointsM:left.pointsM,cellCentresMm:[left.cellCentreMm,right.cellCentreMm],facetedAreaMm2:quadrature.areaMm2,warpageMm:quadrature.warpageMm,classification,blockedReasons,probes:face.probes.map((p,i)=>{
			if(p.endpointOffsetsMm&&(p.endpointOffsetsMm.length!==2||p.endpointOffsetsMm.some(v=>!Number.isFinite(v))||!close(p.endpointOffsetsMm[1]-p.endpointOffsetsMm[0],p.sourceGapMm!)))throw new Error("Source endpoint offsets disagree with the signed gap.");
			return {...p,normal:expected[i].normal,...(p.endpointOffsetsMm?{sourceEndpointsMm:p.endpointOffsetsMm.map(t=>p.pointMm.map((v,d)=>v+expected[i].normal[d]*t)) as [number[],number[]]}:{})};
		})};
		if (classification==="sampled_positive_gap" && !blockedReasons.length && input.conductivityWPerMK!==undefined) {
			const gaps=face.probes.map(p=>p.sourceGapMm!);
			const conductance=face.probes.reduce((s,p)=>s+p.weightMm2*1e-6*input.conductivityWPerMK!/(p.sourceGapMm!*1e-3),0);
			if (!(conductance>0) || !Number.isFinite(conductance)) throw new Error("Continuum diagnostic conductance is not finite and positive.");
			row.continuumDiagnostic={conductivityWPerMK:input.conductivityWPerMK,sampledConductanceWPerK:conductance,sampledAreaResistanceM2KPerW:quadrature.areaMm2*1e-6/conductance,minDirectedGapMm:Math.min(...gaps),maxDirectedGapMm:Math.max(...gaps)};
		}
		count+=face.probes.length; area+=quadrature.areaMm2; weights+=faceWeights;
		return row;
	});
	if (used.size!==native.size || usedSegments.size!==segments.size) throw new Error("Unconsumed native faces or source-void segments in the selected mapping inventory.");
	return {schemaVersion:1,method:"source-native-facet-mapping-preview-v1",sourceSha256:probes.sourceSha256,candidateSha256:probes.candidateSha256,sourceBrepSha256:probes.sourceBrepSha256,nativeGeometrySha256:probes.nativeGeometrySha256,
		coverage:{selectedFaces:faces.length,pairedFaces:faces.length,probes:count,facetedAreaMm2:area,probeWeightsMm2:weights,nativeFacePairingComplete:true,quadratureInventoryComplete:true,sourceAreaCoverageCertified:false},faces,physicalAdoption:false,
		limits:["Only selected native faces are paired; counts do not imply global interface coverage.","Facet nodes classify signed directed source intervals. Sampling cannot certify contact or the CAD area between nodes; zero samples do not prove a contacting surface.","Continuum diagnostics use parallel independent directed columns with supplied constant conductivity. They do not establish curved film thickness, connected fluid, rarefied gas behavior, radiation or engineering thermal resistance.","Separate complete-area certificates may propose source-bound resistance data. Current Case/settings acceptance and explicit confirmation remain required before writing or solving."]};
}
