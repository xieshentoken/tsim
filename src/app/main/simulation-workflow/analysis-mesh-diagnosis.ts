import type { AnalysisDiagnostic } from "../../shared/analysis-workflow.ts";
import type { CasePreparationReceipt } from "../../shared/case-preparation.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";

/** The native mesh controller decides which retry is eligible. These summaries preserve its reasons and file references. */
export function meshDiagnosis(preparation: CasePreparationReceipt, execution?: SimulationExecutionReceipt): AnalysisDiagnostic | undefined {
	const failure = preparation.meshFailure;
	if (!["blocked", "mesh_repair_review"].includes(preparation.stage) || !failure ||
		(failure.sourceSha256 && failure.sourceSha256 !== preparation.sourceSha256)) return;
	const caseId = /^cases\/([\w-]+)$/.exec(failure.caseDirectory ?? "")?.[1];
	const failedAttempt = execution?.stage === "failed" && execution.fingerprint === preparation.setupFingerprint &&
		execution.meshFailure?.caseDirectory === failure.caseDirectory && execution.meshFailure?.message === failure.message ? execution.attemptId : undefined;
	const retry = preparation.stage === "mesh_repair_review" && failedAttempt &&
		preparation.meshRepair?.failedAttemptId === failedAttempt ? preparation.meshRepair : undefined;
	const evidence: string[] = [];
	const add = (line: string) => { if (evidence.length < 24) evidence.push(line.slice(0, 500)); };
	for (const region of failure.rectilinearRegions ?? []) {
		add(`${region.region} → ${region.cadName} (STEP bodies ${region.bodyIndices.join(", ")}), bounds (mm) ${JSON.stringify(region.boundsMm)}`);
	}
	const partition = failure.meshPartition;
	if (partition) {
		add(`Partition lineage: ${partition.issueCount} issues (${partition.omittedIssueCount} omitted), ${JSON.stringify(partition.categoryCounts)}`);
		for (const issue of partition.issues.slice(0, 6)) {
			const location = [issue.region, issue.sourceName, issue.sourceIndex === undefined ? undefined : `body ${issue.sourceIndex}`,
				issue.fragmentTag === undefined ? undefined : `fragment ${issue.fragmentTag}`, issue.ownerRegions?.join(", ")].filter(Boolean);
			add(`${issue.kind}${location.length ? ` · ${location.join(" · ")}` : ""}`);
		}
	}
	if (failure.checks) {
		add(`checkMesh log: ${failure.checks.logFile}`);
		for (const region of failure.checks.regions) {
			const location = region.sourceCadPattern ? `${region.name} (configured CAD pattern ${region.sourceCadPattern})` : region.name;
			if (region.checks) add(`${location} · check output ${region.checks.file}`);
			for (const set of region.sets.filter(set => set.count > 0).slice(0, 4)) {
				const bounds = set.geometry ? `; bounds (mm) ${JSON.stringify(set.geometry.boundsMm)} in ${set.geometry.file}` : "";
				add(`${location} · ${set.name}: ${set.count} ${set.kind}(s) in ${set.file}${bounds}`);
			}
		}
	}
	if (failure.gmsh?.log) add(`Gmsh log: ${failure.gmsh.log.file}`);
	for (const surface of failure.gmsh?.surfaces?.slice(0, 4) ?? []) {
		add(`Gmsh surface ${surface.tag}${surface.region ? ` · ${surface.region}` : ""}, bounds (mm) ${surface.boundsMm.join(", ")}`);
	}

	const kind = partition || failure.rectilinearRegions?.length ? "cad-partition"
		: failure.phase === "mesh-resource-check" ? "resources"
		: failure.checks ? "mesh-quality" : failure.gmsh ? "mesher" : "case";
	const nextAction = retry?.localRefinement ? "Review the native two-short-arc surface refinement and rerun the mesh checks after approval."
		: retry?.change ? "Review the proposed switch from the rectilinear mesher to Gmsh and rerun the mesh checks after approval."
		: retry?.sizing ? "Review the measured bad-set bounds and proposed local Gmsh sizing; approve one new mesh and compare the same strict checks."
		: kind === "resources" ? "Review the approved cell and memory limits and prepare a new setup."
		: kind === "mesh-quality" ? "Read the saved Case checks and locate the bad sets. Confirm their CAD ownership before planning changes."
		: kind === "cad-partition" ? "Review the measured source and fragment mapping before planning a CAD correction."
		: "Inspect the recorded phase and logs before preparing a new Case.";
	return { kind, caseId, attemptId: retry?.failedAttemptId ?? failedAttempt, sourceSha256: failure.sourceSha256,
		phase: failure.phase, message: failure.message, evidence, nextAction, retryId: retry?.id };
}

export function solverDiagnosis(execution: SimulationExecutionReceipt): AnalysisDiagnostic {
	return {
		kind: "solver", phase: execution.stage, attemptId: execution.attemptId, message: execution.message,
		evidence: [...(execution.run ? [execution.run.runId] : []),
			...(execution.verification?.filter(check => check.status !== "pass").map(check => check.detail).slice(0, 8) ?? [])],
		nextAction: "Review the saved solver state and verification checks before preparing a new run.",
	};
}
