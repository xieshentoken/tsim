import { Type } from "typebox";
import { Value } from "typebox/value";

const count = Type.Integer({minimum:0});
const status = Type.Object({status:Type.Union([Type.Literal("passed"),Type.Literal("blocked"),Type.Literal("not-run")])});
const materialNames = Type.Array(Type.String({minLength:1,maxLength:160}),{maxItems:256});
const occupancy = Type.Object({inside:materialNames,boundary:materialNames});
const outside = Type.Object({checked:count,failed:count,rows:Type.Array(Type.Object({
	label:Type.String({minLength:1,maxLength:160}),pointMm:Type.Tuple([Type.Number(),Type.Number(),Type.Number()]),
	sourceRegions:materialNames,before:occupancy,after:occupancy,passed:Type.Boolean(),
}),{maxItems:256})});
const receipt = Type.Object({
	contract:Type.Literal("two-solid-source-ownership"), sourceSha256:Type.String({pattern:"^[a-f0-9]{64}$"}),
	engineeringAccepted:Type.Literal(false), nativeBrep:status, originalNativeBrep:status,
	diagnosticStage:Type.Optional(Type.Union([Type.Literal("finite-patch-coverage"),Type.Literal("full-source")])),
	bodyBindings:Type.Array(Type.Object({sourceIndex:count,region:Type.String({minLength:1,maxLength:160})}),{minItems:2,maxItems:10000}),
	finalSeamFailureCount:count,
	outsideMaterialWitnesses:Type.Optional(outside),
	patches:Type.Array(Type.Object({
		sourceBodyIndices:Type.Tuple([count,count]), boundsMm:Type.Array(Type.Number(),{minItems:6,maxItems:6}),
		componentEnclosed:Type.Boolean(),boundarySamples:count,outsideBoundarySamples:count,
	}),{minItems:1,maxItems:8}),
	remainingOverlapCoverage:Type.Object({status:Type.Union([Type.Literal("open-components-remain"),Type.Literal("proved-complete-within-selected-components")])}),
});

/** Compact display data from a failed whole-assembly graft, bound to the current CAD source. */
export function readOwnedPatchEvidence(value:unknown, sourceSha256:string) {
	if (!Value.Check(receipt,value) || value.sourceSha256!==sourceSha256) return;
	const stoppedAtCoverage = value.diagnosticStage === "finite-patch-coverage";
	if (stoppedAtCoverage && (value.remainingOverlapCoverage.status !== "open-components-remain" ||
		!value.patches.some(patch => !patch.componentEnclosed) || value.nativeBrep.status !== "not-run" ||
		value.originalNativeBrep.status !== "not-run" || value.finalSeamFailureCount !== 0 || value.outsideMaterialWitnesses)) return;
	const regions = new Map(value.bodyBindings.map(row=>[row.sourceIndex,row.region]));
	if (regions.size!==value.bodyBindings.length) return;
	const patches=[];
	for (const row of value.patches) {
		const [a,b]=row.sourceBodyIndices.map(i=>regions.get(i));
		if (!a || !b || a===b || [0,1,2].some(i=>!(row.boundsMm[i]<row.boundsMm[i+3]))) return;
		patches.push({regions:[a,b],boundsMm:row.boundsMm,componentEnclosed:row.componentEnclosed,
			seamChecks:row.boundarySamples+row.outsideBoundarySamples});
	}
	const remote=value.outsideMaterialWitnesses;
	if(remote && (remote.checked!==remote.rows.length || remote.failed!==remote.rows.filter(row=>!row.passed).length)) return;
	return {patches,sourceBodyCount:regions.size,sourceExact:value.originalNativeBrep.status,candidateExact:value.nativeBrep.status,
		...(remote&&{outside:{checked:remote.checked,failed:remote.rows.filter(row=>!row.passed)}}),
		finalSeamFailureCount:value.finalSeamFailureCount,coverage:value.remainingOverlapCoverage.status,
		...(stoppedAtCoverage && { stoppedAtCoverage })};
}
export type OwnedPatchEvidence=NonNullable<ReturnType<typeof readOwnedPatchEvidence>>;
