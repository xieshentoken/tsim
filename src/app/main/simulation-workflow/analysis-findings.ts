import { inspectedSource, sameInspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker.ts";
import type { GeometryReport, SimulationEngine } from "../../../engine/types.ts";
import type { AnalysisBasis, AnalysisFinding } from "../../shared/analysis-workflow.ts";
import { overlapBodies } from "./model-window-cad.ts";

interface AnalysisInputs {
	projectDir: string;
	readBasis(): AnalysisBasis;
	engine: Pick<SimulationEngine, "inspectGeometry">;
	setupProblems(): string[];
	onProgress?: WorkerRunOptions["onProgress"];
}

const MAX_FINDINGS_PER_KIND = 25;

function excerpt(text: string, limit: number): string {
	const prefix = text.slice(0, limit * 2);
	const chars = Array.from(prefix);
	return prefix.length < text.length || chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text;
}

function unnamedBody(name: string): string {
	return excerpt(name, 120) || "Unnamed CAD body";
}

function addCoverageFinding(findings: AnalysisFinding[], count: number, finding: Omit<AnalysisFinding, "evidence">): void {
	if (count > MAX_FINDINGS_PER_KIND) findings.push({ ...finding, evidence: { undisplayedCount: count - MAX_FINDINGS_PER_KIND } });
}

function geometryFindings(report: GeometryReport): AnalysisFinding[] {
	const result: AnalysisFinding[] = [];
	const check = report.overlapCheck;
	const validity = report.geometryIssues ?? [];
	const inventory = { lengthUnit: report.lengthUnit, bodyCount: report.bodyCount };
	const declaredUnit = ["m", "mm", "um", "cm", "in"].includes(report.lengthUnit);
	if (!report.bodyCount) result.push({
		id: "geometry-no-bodies", area: "geometry", severity: "error",
		message: "The STEP inspection found no solid bodies.", evidence: inventory,
		nextAction: "Inspect the source geometry and export the intended solid bodies to a new STEP revision.",
		acceptance: "Inspection identifies the intended solid bodies in the selected revision.",
	});
	if (!declaredUnit) result.push({
		id: "geometry-unconfirmed-unit", area: "geometry", severity: "warning",
		message: "The STEP inspection could not identify a supported declared length unit.", evidence: inventory,
		nextAction: "Compare measured dimensions with a trusted model dimension and confirm the setup length unit.",
		acceptance: "The confirmed unit gives the expected model dimensions and is recorded in the setup.",
	});
	for (const issue of validity.slice(0, MAX_FINDINGS_PER_KIND)) result.push({
		id: `geometry-volume-${issue.bodyIndex}-${issue.tag}`, area: "geometry", severity: "error",
		message: `CAD body ${unnamedBody(issue.cadName)} has non-positive signed volume.`,
		location: { bodyIndices: [issue.bodyIndex], detail: "Native body" },
		evidence: {
			lengthUnit: report.lengthUnit, volumeMm3: issue.volumeMm3,
			entities: [{ cadName: unnamedBody(issue.cadName), bodyIndex: issue.bodyIndex, tag: issue.tag }],
		},
		nextAction: "Run the existing CAD validity diagnosis for this body, then review a repair candidate against the source.",
		acceptance: "A repeated inspection finds positive signed volume and confirms the intended solid was preserved.",
	});
	addCoverageFinding(result, validity.length, {
		id: "geometry-more-invalid-bodies", area: "geometry", severity: "error",
		message: "The CAD inspection found additional bodies with validity issues.",
		nextAction: "Review the full CAD validity evidence before approving a repair candidate.",
		acceptance: "Every affected body has an inspected disposition.",
	});
	if (!check?.complete) {
		const pair = check?.failedPair;
		result.push({
			id: "geometry-overlap-coverage", area: "geometry", severity: "error",
			message: "The overlap evidence needs a completed check.",
			...(pair && { location: { bodyIndices: [pair.aIndex, pair.bIndex], detail: "Native pair under examination" } }),
			evidence: {
				overlapCheckComplete: false, testedPairs: check?.testedPairs, candidatePairs: check?.candidatePairs,
				detail: check?.reason ? excerpt(check.reason, 400) : undefined,
				entities: pair ? [
					{ cadName: unnamedBody(pair.aName), bodyIndex: pair.aIndex, tag: pair.aTag },
					{ cadName: unnamedBody(pair.bName), bodyIndex: pair.bIndex, tag: pair.bTag },
				] : undefined,
			},
			nextAction: "Investigate the failed pair or incomplete check in the CAD diagnostics, then repeat the overlap check.",
			acceptance: "The selected revision has a complete overlap check and dispositions for every measured overlap.",
		});
	}
	for (const [index, overlap] of report.overlaps.slice(0, MAX_FINDINGS_PER_KIND).entries()) result.push({
		id: `geometry-overlap-${index + 1}`, area: "geometry", severity: "error",
		message: `Positive overlap volume between ${unnamedBody(overlap.a)} and ${unnamedBody(overlap.b)}.`,
		location: { bodyIndices: overlapBodies(overlap, report), detail: "Native overlap measurement" },
		evidence: {
			relationship: "overlap", lengthUnit: report.lengthUnit, volumeMm3: overlap.volumeMm3,
			entities: [{ cadName: unnamedBody(overlap.a) }, { cadName: unnamedBody(overlap.b) }],
		},
		nextAction: "Confirm both CAD body instances and the intended owner of the overlapping volume before reviewing a repair candidate.",
		acceptance: "Repeated CAD measurements confirm the overlap is resolved and the intended solids and interfaces are preserved.",
	});
	addCoverageFinding(result, report.overlaps.length, {
		id: "geometry-more-overlaps", area: "geometry", severity: "error",
		message: "The CAD inspection found additional positive overlaps.",
		nextAction: "Review all measured pairs before choosing repairs or sharing an overlap disposition.",
		acceptance: "Every measured overlap has an inspected disposition.",
	});
	if (report.bodyCount > 1) result.push({
		id: "geometry-contacts-unverified", area: "geometry", severity: "warning",
		message: "Contact interfaces and fluid connectivity need separate evidence for the selected setup.",
		evidence: { ...inventory, relationship: "contacts_unverified" },
		nextAction: "Confirm the intended interfaces and fluid passages. Use CAD interface or strict mesh diagnostics to verify them.",
		acceptance: "The expected interfaces and fluid regions are identified and their measured connectivity matches the setup.",
	});
	if (report.bodyCount) result.push({
		id: "geometry-inventory", area: "geometry", severity: "info",
		message: "The CAD inventory is available for this STEP revision.",
		evidence: { ...inventory, overlapCheckComplete: check?.complete, testedPairs: check?.testedPairs, candidatePairs: check?.candidatePairs },
		nextAction: "Compare the inspected solids and scale with the intended assembly.",
		acceptance: "The inventory and scale match the intended assembly.",
	});
	return result;
}

function setupFindings(problems: string[]): AnalysisFinding[] {
	const result: AnalysisFinding[] = problems.slice(0, MAX_FINDINGS_PER_KIND).map((problem, index) => ({
		id: `setup-${index + 1}`, area: "setup", severity: "error", message: excerpt(problem, 500),
		nextAction: "Resolve this setup issue using confirmed inputs in the simulation draft.",
		acceptance: "The draft validation clears this issue for the selected source and setup.",
	}));
	addCoverageFinding(result, problems.length, {
		id: "setup-more-problems", area: "setup", severity: "error",
		message: "The simulation draft has additional validation problems.",
		nextAction: "Review the full simulation setup checklist.",
		acceptance: "Draft validation clears every reported problem.",
	});
	return result;
}

function verifyBasis(basis: AnalysisBasis, current: AnalysisBasis): void {
	if (basis.sourceFile !== current.sourceFile || basis.sourceSha256 !== current.sourceSha256 ||
		basis.draftRevision !== current.draftRevision || basis.specHash !== current.specHash) {
		throw new Error("The selected STEP or simulation draft changed during analysis. Run the investigation for the current revision.");
	}
}

export async function investigateAnalysis(
	inputs: AnalysisInputs, basis: AnalysisBasis, signal?: AbortSignal,
): Promise<{ findings: AnalysisFinding[]; geometryBlocked: boolean; setupBlocked: boolean }> {
	const selected = { ...basis };
	const source = () => inspectedSource(projectStepFile(inputs.projectDir, selected.sourceFile), signal);
	signal?.throwIfAborted();
	verifyBasis(selected, inputs.readBasis());
	const before = await source();
	if (before.sha256 !== selected.sourceSha256) throw new Error("The selected STEP hash changed before analysis.");
	verifyBasis(selected, inputs.readBasis());
	let report: GeometryReport | undefined;
	let failure: string | undefined;
	try {
		report = await inputs.engine.inspectGeometry(selected.sourceFile, { signal, onProgress: inputs.onProgress });
	} catch (error) {
		signal?.throwIfAborted();
		failure = excerpt(error instanceof Error ? error.message : String(error), 600);
	}
	const after = await source();
	if (!sameInspectedSource(before, after)) throw new Error("The selected STEP changed during analysis. Run the investigation for the current revision.");
	const geometry: AnalysisFinding[] = report ? geometryFindings(report) : [{
		id: "geometry-inspection-failed", area: "geometry", severity: "error",
		message: "The STEP inspection did not complete.", evidence: { detail: failure },
		nextAction: "Review the worker error and rerun CAD inspection once the reported cause is resolved.",
		acceptance: "The CAD worker returns a completed inspection for the selected STEP revision.",
	}];
	const setup = setupFindings(inputs.setupProblems());
	verifyBasis(selected, inputs.readBasis());
	signal?.throwIfAborted();
	return { findings: [...geometry, ...setup], geometryBlocked: geometry.some(finding => finding.severity === "error"), setupBlocked: setup.length > 0 };
}
