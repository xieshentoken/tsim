import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import type { SimulationSpec } from "../../spec/schema.ts";

export function interfaceRegionOptions(spec: SimulationSpec) {
	const bodies = spec.geometry.kind === "cad" ? spec.geometry.bodies : [];
	const solids = bodies.filter(body => body.role === "solid").map(body => body.id);
	const fluid = spec.fluidDomain;
	const all = new Set(bodies.filter(body => body.role !== "ignore").map(body => body.id));
	if (fluid && fluid.kind !== "fromCad") all.add(fluid.material);
	if (spec.exteriorAir) all.add(spec.exteriorAir.material);
	return { solids, materials: [...all] };
}

const xyz = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const region = Type.String({ minLength: 1, maxLength: 160 });
const positive = Type.Number({ exclusiveMinimum: 0 });
export const InterfaceWindow = Type.Object({
	regions: Type.Tuple([region, region]), minMm: xyz, maxMm: xyz,
}, { additionalProperties: false });
const layerCount = Type.Integer({ minimum: 2, maximum: 256 });
const TransfiniteCells = Type.Object({
	normalAxis: Type.Integer({ minimum: 0, maximum: 2 }),
	tangential: layerCount, solidNormal: layerCount, fluidNormal: layerCount,
}, { additionalProperties: false });
export const JunctionRequest = Type.Object({
	window: InterfaceWindow, owner: region, meshSizeMm: positive,
	sourceProof: Type.Optional(Type.Object({method:Type.Literal("native-four-half-prism-enclosure"),maxDepth:Type.Integer({minimum:0,maximum:3})},{additionalProperties:false})),
	transfiniteCells: Type.Optional(TransfiniteCells),
	repairSharedPcurves: Type.Optional(Type.Boolean()),
	subcellGasResistance:Type.Optional(Type.Boolean()), method:Type.Optional(Type.Union([Type.Literal("exact"),Type.Literal("source-ray-cartesian"),Type.Literal("two-solid-source-ownership")])),
	witnesses: Type.Array(Type.Object({ pointMm: xyz, expectedRegion: region }, { additionalProperties: false }), { minItems: 1, maxItems: 128 }),
}, { additionalProperties: false });
export type JunctionRequest = Static<typeof JunctionRequest>;
export type InterfaceWindow = Static<typeof InterfaceWindow>;
export const RefinementRequest = Type.Object({
	window: InterfaceWindow, meshSizeMm: positive, transitionMm: positive,
	partitionMethod: Type.Optional(Type.Union([Type.Literal("fragment"), Type.Literal("source-shells")])),
	repairNativeSolids: Type.Optional(Type.Boolean()),
	useMeasuredSites: Type.Optional(Type.Boolean()),
	volumeTolerance: Type.Number({ exclusiveMinimum: 0, maximum: 0.1 }),
	areaTolerance: Type.Number({ exclusiveMinimum: 0, maximum: 0.1 }),
}, { additionalProperties: false });
export type RefinementRequest = Static<typeof RefinementRequest>;

export const InterfaceProposal = Type.Union([
	Type.Object({ operation: Type.Literal("junction"), parameters: JunctionRequest }, { additionalProperties:false }),
	Type.Object({ operation: Type.Literal("contacts"), parameters: InterfaceWindow, conductivityWPerMK:Type.Optional(positive), idealOverlap:Type.Optional(Type.Boolean()), certifyCurvedFaces:Type.Optional(Type.Boolean()),
		detailedFace:Type.Optional(Type.Integer({minimum:0,maximum:100_000_000})) }, { additionalProperties:false }),
	Type.Object({ operation: Type.Literal("refinement"), parameters: RefinementRequest }, { additionalProperties:false }),
]);
export type InterfaceProposal = Static<typeof InterfaceProposal>;
export type InterfaceMeshSource = "review-grid" | "engineering-case";
export type InterfaceOperation = InterfaceProposal["operation"];
export const windowOf = (p: InterfaceProposal) => p.operation === "contacts" ? p.parameters : p.parameters.window;
export function validateInterfaceProposal(p: InterfaceProposal) {
	if (!Value.Check(InterfaceProposal, p)) throw new Error("Invalid local interface parameters. Enter coordinates and sizes in millimetres.");
	const w = windowOf(p);
	if (w.regions[0] === w.regions[1] || w.minMm.some((v,i) => v >= w.maxMm[i])) throw new Error("Choose two distinct regions and a box with positive extent on every axis.");
	if (p.operation==="contacts" && p.certifyCurvedFaces && p.conductivityWPerMK===undefined)
		throw new Error("Enter the gap conductivity to check curved face coverage.");
	if (p.operation==="contacts" && p.detailedFace!==undefined && !p.certifyCurvedFaces)
		throw new Error("Enable curved coverage to check a single native face in detail.");
	if (p.operation === "junction") {
		const ownedPair = p.parameters.method === "two-solid-source-ownership";
		if(p.parameters.sourceProof&&!ownedPair)throw new Error("Native half-prism source bounds require a finite two-solid ownership repair.");
		if (p.parameters.repairSharedPcurves && (p.parameters.method === "source-ray-cartesian" || ownedPair)) throw new Error("Shared-edge curve repair requires an exact CAD reconstruction.");
		if (p.parameters.transfiniteCells && (p.parameters.method === "source-ray-cartesian" || ownedPair)) throw new Error("Choose the exact CAD method to use a transfinite mesh.");
		if(p.parameters.subcellGasResistance&&p.parameters.method!=="source-ray-cartesian")throw new Error("Subcell gas resistance requires a sampled Cartesian comparison.");
		if (!w.regions.includes(p.parameters.owner)) throw new Error("Choose which of the two solids owns their overlap.");
		for (const {pointMm,expectedRegion} of p.parameters.witnesses) {
			if (ownedPair) {
				if (expectedRegion!=="air" || !pointMm.some((v,i)=>v<w.minMm[i] || v>w.maxMm[i]))
					throw new Error("Enter an original air-gap witness outside the two-solid repair window.");
				continue;
			}
			if (!["air",...w.regions].includes(expectedRegion) || pointMm.some((v,i) => v <= w.minMm[i] || v >= w.maxMm[i]))
				throw new Error("Each witness must be inside the local box and name air or one of the selected solids.");
		}
	}
}
export interface InterfaceRun {
	id: string; identity: string; sourceSha256: string; proposal: InterfaceProposal;
	status: "running" | "verified" | "review" | "blocked" | "cancelled";
	message: string; receiptFile?: string; meshSha256?: string; candidateId?: string; meshSource?:InterfaceMeshSource;
	canPreview?: boolean; confirmable?:boolean; graftAvailable?:boolean; details?: string[]; counts?: Record<string,number>;
	/** New records separate failed checks from measurements. details remains for older interface views. */
	blockers?:string[]; evidence?:string[];
	mappedFaces?: Array<{id:number;classification:string}>;
}
export interface InterfaceRepairView {
	proposal?: InterfaceProposal; runs: Partial<Record<InterfaceOperation, InterfaceRun>>;
}
export interface InterfacePreview {
	regions: Array<{region:string; positions:number[]; indices:number[]}>;
	/** Original STEP skin clipped at the candidate window in world mm, for comparison only. */
	sourceRegions?: InterfacePreview["regions"];
	sourceWarnings?: string[];
	sourceDeflectionMm?: number;
}
export type InterfaceRepairAction =
	| {kind:"local-interface-run";identity:string;proposal:InterfaceProposal;candidateId?:string;junctionRunId?:string;meshSource?:InterfaceMeshSource}
	| {kind:"local-interface-open";identity:string;operation:InterfaceOperation}
	| {kind:"local-interface-apply-contact";identity:string;id:string}
	| {kind:"local-interface-cancel";identity:string;id:string};
