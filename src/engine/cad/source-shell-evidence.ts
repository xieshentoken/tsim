import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const id = Type.String({minLength:1,maxLength:160});
const count = Type.Optional(Type.Integer({minimum:0}));
const occupancy = Type.Object({
	inside:Type.Array(id,{maxItems:256}), boundary:Type.Array(id,{maxItems:256}),
	insideFragmentCount:count, unknownFragmentCount:count,
});
const witness = Type.Object({
	label:id, pointMm:Type.Tuple([Type.Number(),Type.Number(),Type.Number()]), source:occupancy, candidate:occupancy,
	expectedRegion:id, passed:Type.Boolean(),
});
const validity = Type.Object({status:Type.Union([Type.Literal("passed"),Type.Literal("blocked"),Type.Literal("not-run")]),
	topologyValid:Type.Optional(Type.Boolean()), exactGeometryValid:Type.Optional(Type.Boolean()),
	readbackFragmentCount:count, failedFragmentIndices0:Type.Optional(Type.Array(Type.Integer({minimum:0}),{maxItems:10000})),
});
const volumeBalance = Type.Object({
	enclosureVolumeMm3:Type.Number({exclusiveMinimum:0}), fragmentVolumeMm3:Type.Number({exclusiveMinimum:0}),
	differenceMm3:Type.Number(), relativeError:Type.Number(), passed:Type.Boolean(),
});
const fluidRepair = Type.Object({
	status:Type.Union([Type.Literal("reconciled"),Type.Literal("unresolved")]),
	originalFragmentCount:Type.Integer({minimum:1}), originalVolumeBalance:volumeBalance,
	removedFluidFragmentIndices0:Type.Optional(Type.Array(Type.Integer({minimum:0}),{maxItems:10000})),
	removedInternalFaceCount:count, reason:Type.Optional(Type.String({maxLength:1000})),
});
const nativeRepair = Type.Object({ status:Type.Literal("ready"), exactCount:Type.Integer({minimum:1}),
	bodies:Type.Array(Type.Object({originalExact:Type.Boolean(),passed:Type.Literal(true),relativeVolumeChange:Type.Number()}),{minItems:1,maxItems:10000}) });
const report = Type.Object({
	schemaVersion:Type.Literal(1), method:Type.Literal("native-shared-source-shells"),
	sourceSha256:Type.String({pattern:"^[a-f0-9]{64}$"}), bodyCount:Type.Integer({minimum:1}),
	fragmentCount:Type.Integer({minimum:1}), relativeVolumeTolerance:Type.Number({exclusiveMinimum:0}),
	bodies:Type.Array(Type.Object({region:id,relativeVolumeError:Type.Number()}),{minItems:1,maxItems:10000}),
	nativeSolidRepair:Type.Optional(nativeRepair), nativeValidity:Type.Optional(validity), enclosureVolumeBalance:Type.Optional(volumeBalance), fluidCoverRepair:Type.Optional(fluidRepair),
	materialWitnesses:Type.Optional(Type.Object({method:Type.Literal("occt-native-IN-ON-OUT"),rows:Type.Array(witness,{maxItems:256})})),
});
export interface SourceShellEvidence {
	solidCount:number; fragmentCount:number; maxRelativeVolumeError:number; volumeTolerance:number;
	witnesses:Array<Static<typeof witness>>; nativeValidity?:Static<typeof validity>;
	enclosureVolumeBalance?:Static<typeof volumeBalance>;
	nativeRepair?:{exactCount:number; repairedCount:number; maxRelativeVolumeChange:number};
	fluidCoverRepair?:Static<typeof fluidRepair>;
}
function occupancySummary({inside,boundary,insideFragmentCount,unknownFragmentCount}:Static<typeof occupancy>) {
	return {inside,boundary,insideFragmentCount,unknownFragmentCount};
}
export function readSourceShellEvidence(value:unknown,sourceSha256:string):SourceShellEvidence|undefined {
	if (!Value.Check(report,value) || value.sourceSha256!==sourceSha256 || value.bodyCount!==value.bodies.length) return;
	return {solidCount:value.bodyCount,fragmentCount:value.fragmentCount,
		maxRelativeVolumeError:Math.max(...value.bodies.map(row=>Math.abs(row.relativeVolumeError))),
		volumeTolerance:value.relativeVolumeTolerance,nativeValidity:value.nativeValidity,enclosureVolumeBalance:value.enclosureVolumeBalance,
		nativeRepair:value.nativeSolidRepair && {exactCount:value.nativeSolidRepair.exactCount,
			repairedCount:value.nativeSolidRepair.bodies.filter(body=>!body.originalExact).length,
			maxRelativeVolumeChange:Math.max(...value.nativeSolidRepair.bodies.map(body=>Math.abs(body.relativeVolumeChange)))},
		fluidCoverRepair:value.fluidCoverRepair && {status:value.fluidCoverRepair.status,originalFragmentCount:value.fluidCoverRepair.originalFragmentCount,
			originalVolumeBalance:value.fluidCoverRepair.originalVolumeBalance,removedFluidFragmentIndices0:value.fluidCoverRepair.removedFluidFragmentIndices0,
			removedInternalFaceCount:value.fluidCoverRepair.removedInternalFaceCount,reason:value.fluidCoverRepair.reason},
		witnesses:(value.materialWitnesses?.rows??[]).map(({label,pointMm,source,candidate,expectedRegion,passed})=>({label,pointMm,source:occupancySummary(source),candidate:occupancySummary(candidate),expectedRegion,passed}))};
}
