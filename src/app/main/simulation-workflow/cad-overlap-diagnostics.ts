import { relative } from "node:path";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { LocalOverlapEvidence } from "../../../engine/cad/local-overlap.ts";
import { canMeasureOverlapLocation, type CadOverlapAlertTarget, type CadOverlapDiagnostic, type CadOverlapMeasurement, type CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import { repairBounds } from "./guided-repair.ts";
import { jsonHash } from "./execution-store.ts";
import { cadOverlapControls } from "./cad-overlap-controls.ts";
import { withOverlapLocations } from "./cad-overlap-locations.ts";

export type CadOverlapEngine = Pick<SimulationEngine,"probeGeometry"|"measureLocalOverlap">;
function summary(e:LocalOverlapEvidence):CadOverlapMeasurement {
	return {status:e.status,boundsMm:e.coverage?.scopeBoundsMm??e.boundsMm,complete:e.coverage?.complete??!!e.measurement?.wholePairCovered,
		volumeMm3:e.measurement?.volumeMm3,repairEligible:e.repairEligible,blockers:e.blockers.map(b=>
			`${b.phase}${b.bodyIndex === undefined ? "" : ` · Source instance ${b.bodyIndex}`}: ${b.reason}`),
		measuredBoundsMm:e.measurement?.components.slice(0,8).map(c=>c.boundsMm),measuredPieceCount:e.measurement?.components.length,
		evidenceId:e.evidenceId,evidenceFile:e.evidenceFile,...(e.coverage&&{independentCoverage:e.coverage.independentCoverage,sourceControls:{total:e.coverage.witnessChecks.length,verified:e.coverage.witnessChecks.filter(c=>c.sourceVerified).length,failedCellChecks:e.coverage.witnessChecks.reduce((n,c)=>n+c.cellChecks.filter(check=>!check.passed).length,0)},sourceBoundsMm:e.coverage.sourceBoundsMm,unresolvedBoundsMm:e.coverage.unresolvedCells.slice(0,8).map(c=>c.boundsMm),measuredCells:e.coverage.measuredCellCount,unresolvedCells:e.coverage.unresolvedCellCount})};
}

const halfContextMm = .025;
export async function measureCadOverlapAlert(project: string, basis: CandidateBasis, issue: CadPreprocessingIssue,
	diagnostic: CadOverlapDiagnostic, target: CadOverlapAlertTarget, engine: CadOverlapEngine,
	assertCurrent: () => Promise<void>): Promise<NonNullable<CadOverlapDiagnostic["alertWindow"]>> {
	if (!target || (target.scope !== "whole" && target.scope !== "pointWindow") ||
		!Number.isSafeInteger(target.index) || target.index < 0)
		throw new Error("Select a current bounded native alert.");
	const receipt = withOverlapLocations(project, basis, issue, diagnostic)[target.scope];
	const alert = receipt?.nativeLocations?.items[target.index];
	if (!engine.measureLocalOverlap || !receipt || receipt.evidenceId !== target.evidenceId || !alert || !canMeasureOverlapLocation(alert))
		throw new Error("The native alert no longer belongs to the current supported source window.");
	const boundsMm = {
		min: alert.boundsMm.min.map(v => v - halfContextMm) as [number, number, number],
		max: alert.boundsMm.max.map(v => v + halfContextMm) as [number, number, number],
	};
	await assertCurrent();
	const evidence = await engine.measureLocalOverlap({ file: relative(project, basis.sourceFile), sourceSha256: basis.sourceSha256,
		bodyIndices: diagnostic.bodyIndices, boundsMm, coverage: "location-window" });
	await assertCurrent();
	return { code: alert.code, target: { ...target }, measurement: summary(evidence) };
}

/** Pair scope comes from selected native instances; historical point evidence supplies only the fallback box. */
export async function measureCadIssueOverlap(project:string,basis:CandidateBasis,issue:CadPreprocessingIssue,
	indices:Map<string,number>,engine:CadOverlapEngine,assertCurrent:()=>Promise<void>):Promise<CadOverlapDiagnostic> {
	if(!engine.probeGeometry||!engine.measureLocalOverlap)throw new Error("Native overlap diagnostics are unavailable in this engine.");
	if(issue.kind!=="material-conflict"||issue.regions.length!==2||issue.regions.some(id=>!indices.has(id)))
		throw new Error("Overlap diagnostics require two uniquely resolved configured source instances.");
	const bodyIndices=issue.regions.map(id=>indices.get(id)!) as [number,number];
	if(bodyIndices[0]===bodyIndices[1])throw new Error("Select two distinct source instances.");
	const file=relative(project,basis.sourceFile),probe=await engine.probeGeometry({file,bodyIndices});
	await assertCurrent();
	if(probe.source.sha256!==basis.sourceSha256||probe.bodies.length!==2||!bodyIndices.every(index=>probe.bodies.some(b=>b.index===index)))
		throw new Error("Native pair bounds do not identify both current source instances.");
	const boundsMm=repairBounds(probe.bodies);
	const whole=await engine.measureLocalOverlap({file,sourceSha256:basis.sourceSha256,bodyIndices,boundsMm,coverage:"whole-pair",...cadOverlapControls(basis,issue.regions,indices)});
	await assertCurrent();
	const result:CadOverlapDiagnostic={issueId:issue.id,sourceSha256:basis.sourceSha256,settingsSha256:basis.workflowSettingsSha256??jsonHash(basis.spec),
		issueSha256:jsonHash(issue),createdAt:new Date().toISOString(),bodyIndices,whole:summary(whole)};
	if(!result.whole.complete&&issue.pointMm){
		const point=issue.pointMm;
		const window={min:point.map(v=>v-0.25) as [number,number,number],max:point.map(v=>v+0.25) as [number,number,number]};
		try {
			const local=await engine.measureLocalOverlap({file,sourceSha256:basis.sourceSha256,bodyIndices,boundsMm:window});
			result.pointWindow=summary(local);
		}catch(error){result.pointWindowError=error instanceof Error?error.message:String(error);}
		await assertCurrent();
	}
	return result;
}
