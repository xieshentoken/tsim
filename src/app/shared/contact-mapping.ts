/** Read-only source/native correspondence for the right-hand mesh preview. */
export interface ContactMappingFace {
	regions: [string, string];
	faces: [number, number];
	ownerCells: [number, number];
	pointsMm: number[][];
	/** Original metre coordinates are preserved exactly for solver face keys. */
	pointsM?: number[][];
	cellCentresMm: [number[], number[]];
	facetedAreaMm2: number;
	warpageMm: number;
	classification: "sampled_zero" | "sampled_positive_gap" | "sampled_overlap" | "mixed" | "unresolved";
	blockedReasons: string[];
	probes: Array<{ pointMm: number[]; weightMm2: number; category: string; sourceGapMm?: number; normal?: number[]; sourceEndpointsMm?: [number[], number[]] }>;
	/** Diagnostic parallel-column continuum model, never an adopted interface law. */
	planarProof?: { status: string; sourcePlaneGapMm?: number; m2KPerW?: number };
	/** Complete geometric subdomains, independent of diagnostic point samples. */
	curvedProof?: { status: string; nativeOwnerSamplesAgree:boolean; completeSourceFacesExactValid?:boolean; provedPositiveAreaMm2: number; provedApprovedOverlapAreaMm2?:number; wholeFaceApprovedIdealContactM2KPerW?:0; unresolvedAreaMm2: number; pieces: Array<{facet:number;path:string;status:string;areaMm2:number;verticesMm:number[][];reason?:string;gapBoundsMm?:number[];conductanceBoundsWPerK?:number[];overlapVolumeBoundsMm3?:number[]}> };
	continuumDiagnostic?: { conductivityWPerMK: number; sampledConductanceWPerK: number; sampledAreaResistanceM2KPerW: number; minDirectedGapMm: number; maxDirectedGapMm: number };
}
export interface ContactMappingPreview {
	schemaVersion: 1;
	method: "source-native-facet-mapping-preview-v1";
	sourceSha256: string;
	/** Legacy content-key name; meshIdentity distinguishes engineering Cases from review grids. */
	candidateSha256: string;
	sourceBrepSha256: string;
	nativeGeometrySha256: string;
	meshIdentity?: {kind:"candidate-review-grid"|"engineering-case";nativeMeshSha256:string;settingsSha256?:string;caseDir:string};
	coverage: { selectedFaces: number; pairedFaces: number; probes: number; facetedAreaMm2: number; probeWeightsMm2: number; nativeFacePairingComplete: boolean; quadratureInventoryComplete: boolean; sourceAreaCoverageCertified: false };
	faces: ContactMappingFace[];
	curvedAreaCoverage?: {fullyCurvedProvedFaces:number;fullyApprovedOverlapFaces?:number;provedPositiveAreaMm2:number;provedApprovedOverlapAreaMm2?:number;nativeOwnerCompatibleApprovedOverlapAreaMm2?:number;nativeOwnerMismatchApprovedOverlapAreaMm2?:number;unresolvedAreaMm2:number;nativeOwnerCompatibleProvedAreaMm2:number;nativeOwnerMismatchProvedAreaMm2:number;combinedWithPlanarProvedAreaMm2:number;combinedUnresolvedAreaMm2:number;physicalAdoption:false};
	/** A complete exact-polygon map under the explicitly supplied continuum model; requires confirmation. */
	proposedFaceContactResistance?: { kind: "faceContactResistance"; sourceSha256: string; faces: Array<{ verticesM: Array<[number, number, number]>; m2KPerW: number }> };
	physicalAdoption: false;
	limits: string[];
}
