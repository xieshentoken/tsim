export type AnalysisCadExport = "step" | "paired" | "source-only";
export type CadExportFormat = "step" | "brep";

export type CadExportRequest =
	| { kind: "analysis" | "original"; modelId: string; revision: number; format: CadExportFormat }
	| { kind: "sewn-shell"; identity: string; modelId: string; format: "step" }
	| { kind: "candidate"; identity: string; candidateId: string; receiptSha256: string; format: CadExportFormat };

export interface CadExportResult {
	id: string;
	file: string;
	quality: "original" | "exact" | "for-editing";
	bodies?: number;
}

export const CAD_EXPORT_CHANNELS = {
	save: "thermal:exportCad",
	cancel: "thermal:cancelCadExport",
	reveal: "thermal:revealCadExport",
} as const;
