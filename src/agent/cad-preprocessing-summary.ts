import type { CadOverlapMeasurement, CadPreprocessingView } from "../app/shared/cad-preprocessing.ts";
import { windowOf } from "../app/shared/interface-repair.ts";

/** Native geometry stays in the viewer; Pi needs identifiers and bounded evidence to choose its next action. */
const text = (value: string) => value.replace(/(^|[\s("'`\[])(?:\/[^\s"'`<>]+|[A-Za-z]:[\\/][^\s"'`<>]+)/g, "$1[local path]").slice(0, 1200);
const overlapMeasurement=(row:CadOverlapMeasurement)=>({status:row.status,complete:row.complete,volumeMm3:row.volumeMm3,
	volumeScope:row.complete?"full-pair":"partial-only",repairEligible:row.repairEligible,evidenceId:row.evidenceId,
	independentCoverage:row.independentCoverage,sourceControls:row.sourceControls,measuredCells:row.measuredCells,unresolvedCells:row.unresolvedCells,blockers:row.blockers.slice(0,12).map(text),
	blockersOmitted:Math.max(0,row.blockers.length-12)});

export function cadPreprocessingSummary(view: CadPreprocessingView) {
	const candidate = view.candidate;
	const overlap=view.overlapDiagnostics?.find(row=>row.issueId===view.selectedIssueId&&row.sourceSha256===view.sourceSha256&&row.settingsSha256===view.settingsSha256);
	return {
		identity: view.identity, taskId: view.taskId, sourceSha256: view.sourceSha256, settingsSha256: view.settingsSha256,
		units: { length: "mm" }, selectedIssueId: view.selectedIssueId,
		overlapDiagnostic:overlap&&{issueId:overlap.issueId,bodyIndices:overlap.bodyIndices,createdAt:overlap.createdAt,
			whole:overlapMeasurement(overlap.whole),pointWindow:overlap.pointWindow&&overlapMeasurement(overlap.pointWindow),
			pointWindowError:overlap.pointWindowError&&text(overlap.pointWindowError),
			limits:"Full-pair volume coverage does not prove connected repair components, positive-gap preservation or permission to generate or adopt. Partial measured volume leaves unresolved regions unknown."},
		issues: view.issues.map(issue => {
			const proposal = issue.proposal, window = proposal && windowOf(proposal);
			return {
				id: issue.id, title: text(issue.title), kind: issue.kind, severity: issue.severity, regions: issue.regions,
				precision: issue.precision, pointMm: issue.pointMm ?? null, boundsMm: issue.boundsMm ?? null,
				bodyIndices: issue.bodyIndices,
				face: issue.face && { bodyIndex: issue.face.bodyIndex, faceIndex: issue.face.faceIndex },
				actualMaterials: issue.actualMaterials ?? null, expectedMaterial: issue.expectedMaterial ?? null, toleranceMm: issue.toleranceMm ?? null,
				evidence: { label: text(issue.evidence.label), sourceSha256: issue.evidence.sourceSha256,
					sha256: issue.evidence.sha256, scope: text(issue.evidence.scope) },
				protection: issue.protection.map(text),
				proposal: proposal && window ? { operation: proposal.operation,
					boundsMm: { min: window.minMm, max: window.maxMm }, regions: window.regions,
					...(proposal.operation === "junction" ? { owner: proposal.parameters.owner, meshSizeMm: proposal.parameters.meshSizeMm,
						witnessCount: proposal.parameters.witnesses.length } : {}),
					...(proposal.operation === "refinement" ? { meshSizeMm: proposal.parameters.meshSizeMm, transitionMm: proposal.parameters.transitionMm,
						volumeTolerance: proposal.parameters.volumeTolerance, areaTolerance: proposal.parameters.areaTolerance } : {}),
				} : null,
				pairedRepair: issue.pairedRepair && { ownerRegion: text(issue.pairedRepair.ownerRegion), windows: issue.pairedRepair.windows },
				nextActions: proposal || issue.pairedRepair ? ["select", "prepare"] : ["select"],
			};
		}),
		candidate: candidate && {
			id: candidate.id, issueId: candidate.issueId, runId: candidate.runId, status: candidate.status, kind: candidate.kind,
			message: text(candidate.message), blockers: candidate.blockers.slice(0, 12).map(text),
			blockersOmitted: Math.max(0, candidate.blockers.length - 12), canAdopt: candidate.canAdopt,
			reviewed: !!candidate.reviewId, receiptSha256: candidate.receiptSha256, scope: text(candidate.scope),
			bindings: candidate.bindings.map(binding => ({ id: binding.id, label: text(binding.label), status: binding.status,
				sourceRegion: binding.sourceRegion, candidateRegion: binding.candidateRegion, choices: binding.choices })),
		},
		feedback: view.feedback && { id: view.feedback.id, issueId: view.feedback.issueId, action: view.feedback.action,
			message: text(view.feedback.message), bindingId: view.feedback.bindingId, region: view.feedback.region },
		next: "Use identity and issues[].id with select or prepare. Prepare stages native parameters; the user confirms generation, binding and adoption in the model review. Missing measurements remain unknown. Mesh and solver approval are separate.",
	};
}
