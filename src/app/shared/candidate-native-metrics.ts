export const PARENT_CAD_CLASSIFICATION_METHOD = "native-refinement-inherited-original-CAD-parent-control-volumes";

/** Display projection of measured native generation evidence; never an acceptance gate. */
export interface CandidateNativeMetrics {
	method?:string;
	classificationMethod?:string;
	connectivityMethod?:string;
	regions:Array<{name:string;kind?:"solid"|"fluid";cells?:number;nativeMm3?:number;cadMm3?:number;relative?:number;nativeComponents?:number;largestComponentCells?:number;predictedMinimumDeterminant?:number;predictedUnderdeterminedCells?:number}>;
	cadWitnesses?:{scope:"parent"|"native";cells:number;method?:string;regions:Array<{region:string;insideCentres?:number;rays?:number;pointClassifiedRays?:number;maxSharedRayCoordinateDeviationMm?:number;overlapCentres?:number}>};
	childOwnershipAudit?:
		| {status:"not-run"}
		| {status:"unverified"}
		| {status:"measured";method:string;cells:number;mismatchedCells:number;mismatchedVolumeMm3:number;cellRatio:number;volumeRatio?:number};
	sourceTensorAliasing?:{cells?:number;nativeMm3?:number};
	issues:string[];
}
const object=(value:unknown):Record<string,unknown>|undefined=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
const finite=(value:unknown)=>typeof value==="number"&&Number.isFinite(value)?value:undefined;
const positive=(value:unknown)=>{const n=finite(value);return n!==undefined&&n>0?n:undefined;};
const count=(value:unknown)=>{const n=finite(value);return n!==undefined&&Number.isSafeInteger(n)&&n>=0?n:undefined;};
const text=(value:unknown)=>typeof value==="string"?value:undefined;
const sha=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);

export function candidateNativeMetrics(value:unknown):CandidateNativeMetrics|undefined {
	const raw=object(value);
	if(!raw||!Array.isArray(raw.regions))return;
	const rows=raw.regions.map(object).filter((row):row is Record<string,unknown>=>!!row&&typeof row.name==="string");
	if(!rows.some(row=>row.nativeMm3!==undefined||row.nativeComponents!==undefined)&&!raw.cadClassificationEvidence&&!raw.nativeMaterialQuality&&!raw.childCentroidOwnershipAudit)return;
	const issues:string[]=[];
	const regions=rows.map(row=>{
		if(row.nativeMm3!==undefined&&positive(row.nativeMm3)===undefined)issues.push(`${row.name}: native volume is not a finite positive measurement.`);
		if(row.nativeComponents!==undefined&&!(count(row.nativeComponents)!>0))issues.push(`${row.name}: native component count is unavailable or invalid.`);
		return {name:String(row.name),kind:row.kind==="solid"?"solid" as const:row.kind==="fluid"?"fluid" as const:undefined,cells:count(row.cells),nativeMm3:positive(row.nativeMm3),cadMm3:positive(row.cadMm3),relative:finite(row.relative),
			nativeComponents:count(row.nativeComponents)!>0?count(row.nativeComponents):undefined,largestComponentCells:count(row.nativeLargestComponentCells),
			predictedMinimumDeterminant:finite(row.nativePredictedMinimumDeterminant),predictedUnderdeterminedCells:count(row.nativePredictedUnderdeterminedCells)};
	});
	const witness=object(raw.cadClassificationEvidence);
	let cadWitnesses:CandidateNativeMetrics["cadWitnesses"];
	if(witness){
		const sourceHash=witness.sourceHash??witness.sourceSha256;
		const parentScope=raw.classificationMethod===PARENT_CAD_CLASSIFICATION_METHOD;
		const expected=parentScope?object(raw.parentCadAssignment):raw;
		const sourceMatches=sha(sourceHash)&&sourceHash===raw.sourceHash;
		const labelsMatch=sha(witness.labelsSha256)&&witness.labelsSha256===expected?.labelSha256;
		const cellsMatch=count(witness.cells)!>0&&count(witness.cells)===count(expected?.cells);
		const geometryMatches=!parentScope||sha(witness.geometrySha256)&&witness.geometrySha256===expected?.geometrySha256;
		if(!sourceMatches||!labelsMatch||!cellsMatch||!geometryMatches)issues.push(parentScope
			?"Parent cell-centre CAD witnesses do not match the source and parent geometry, labels and cell inventory."
			:"Native source-CAD witnesses do not match the candidate source, labels and cell inventory.");
		else if(Array.isArray(witness.regions)){
			const names=new Set(regions.map(region=>region.name));
			const sourceRegions=new Set(rows.filter(row=>row.kind==="solid").map(row=>String(row.name)));
			cadWitnesses={scope:parentScope?"parent":"native",cells:count(witness.cells)!,method:text(witness.method),regions:witness.regions.flatMap((value:unknown)=>{
				const row=object(value);if(!row||typeof row.region!=="string"||!names.has(row.region))return[];
				const overlaps=object(row.overlapsWith);
				return[{region:row.region,insideCentres:count(row.insideCentres),rays:count(row.rays),pointClassifiedRays:count(row.pointClassifiedRays),
					maxSharedRayCoordinateDeviationMm:finite(row.maxSharedRayCoordinateDeviationMm),
					overlapCentres:overlaps&&Object.values(overlaps).every(value=>count(value)!==undefined)?Object.values(overlaps).reduce<number>((sum,value)=>sum+Number(value),0):undefined}];
			})};
			if(cadWitnesses.regions.length!==sourceRegions.size||new Set(cadWitnesses.regions.map(row=>row.region)).size!==sourceRegions.size||cadWitnesses.regions.some(row=>!sourceRegions.has(row.region))){issues.push("Native source-CAD witness region coverage is incomplete.");cadWitnesses=undefined;}
		}
	}
	const alias=object(raw.sourceTensorAliasing),quality=object(raw.nativeMaterialQuality);
	return {method:text(raw.method),classificationMethod:text(raw.classificationMethod),connectivityMethod:text(quality?.connectivityMethod),regions,cadWitnesses,childOwnershipAudit:childOwnershipAudit(raw,regions,issues),
		sourceTensorAliasing:alias?{cells:count(alias.cells),nativeMm3:finite(alias.actualNativeMm3)}:undefined,issues};
}

function childOwnershipAudit(raw:Record<string,unknown>,regions:CandidateNativeMetrics["regions"],issues:string[]):CandidateNativeMetrics["childOwnershipAudit"] {
	const audit=object(raw.childCentroidOwnershipAudit);
	if(!audit)return;
	if(audit.status==="not-run")return{status:"not-run"};
	const cells=count(audit.cells),mismatchedCells=count(audit.mismatchedCells),volume=finite(audit.mismatchedVolumeMm3);
	const sourceMatches=sha(audit.sourceSha256)&&audit.sourceSha256===raw.sourceHash;
	const geometryMatches=sha(audit.geometrySha256)&&audit.geometrySha256===raw.geometrySha256;
	const labelsMatch=sha(audit.inheritedLabelsSha256)&&audit.inheritedLabelsSha256===raw.labelSha256&&sha(audit.sourceLabelsSha256);
	const measurementsValid=cells!==undefined&&cells>0&&cells===count(raw.cells)&&mismatchedCells!==undefined&&mismatchedCells<=cells&&volume!==undefined&&volume>=0;
	if(audit.status!=="measured"||audit.method!=="source-CAD-at-refined-native-centroids"||!sourceMatches||!geometryMatches||!labelsMatch||!measurementsValid){
		issues.push("Child cell-centre CAD ownership audit is stale or invalid for the current source, child geometry, inherited labels and cell inventory. Measured values are hidden.");
		return{status:"unverified"};
	}
	const totalVolume=regions.length>0&&regions.every(region=>region.nativeMm3!==undefined)?regions.reduce((sum,region)=>sum+region.nativeMm3!,0):undefined;
	if(totalVolume!==undefined&&volume>totalVolume){
		issues.push("Child ownership mismatch volume exceeds the recorded total native volume. Measured values are hidden.");
		return{status:"unverified"};
	}
	return{status:"measured",method:audit.method,cells,mismatchedCells,mismatchedVolumeMm3:volume,cellRatio:mismatchedCells/cells,
		volumeRatio:totalVolume!==undefined&&Number.isFinite(totalVolume)&&totalVolume>0?volume/totalVolume:undefined};
}
