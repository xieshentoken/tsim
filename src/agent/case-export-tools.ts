import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { CaseExportCheck, CaseExportSelection } from "../app/shared/case-export.ts";

export type CheckCaseExport = (selection: CaseExportSelection, signal?: AbortSignal) => Promise<CaseExportCheck>;
export function caseExportTools(check?: CheckCaseExport) {
	return [defineTool({
		name: "check_case_export", label: "Check export completeness",
		description: "Read-only completeness check for an OpenFOAM export. Choose solver for an already meshed case (fresh or resume), or remote for a source/setup package whose mesh and solver run on another machine (fresh only). Omit runId to check the current setup; provide runId for a saved result. No CAD meshing, solver, benchmark, archive write or network call. Explain every error and warning, distinguish completeness from numerical accuracy, and tell the user to use Project & results → Export after a passing check. The button rechecks fingerprints. You cannot export files yourself or bypass failed checks.",
		parameters: Type.Object({mode:Type.Enum(["solver","remote"]),start:Type.Enum(["fresh","resume"]),runId:Type.Optional(Type.String())}),
		async execute(_id, input, signal) {
			if (!check) throw new Error("Export completeness checking is unavailable in this host.");
			const report=await check({mode:input.mode,start:input.start,target:input.runId?"run":"current",...(input.runId?{runId:input.runId}:{})},signal);
			const summary = {...report,findings:report.findings.slice(0,40),omittedFindings:Math.max(0,report.findings.length-40)};
			return {content:[{type:"text" as const,text:JSON.stringify(summary,null,2)}],details:report};
		},
	})];
}
