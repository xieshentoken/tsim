export interface CaseExportSelection {
	mode: "solver" | "remote";
	target: "current" | "run";
	runId?: string;
	start: "fresh" | "resume";
}
export interface CaseExportFinding { level: "error" | "warning" | "info"; message: string }
export interface CaseExportCheck {
	id: string;
	project: string;
	selection: CaseExportSelection;
	label: string;
	checkedAt: string;
	ready: boolean;
	findings: CaseExportFinding[];
	files: number;
	bytes: number;
	fingerprint: string;
}
export interface CaseExportRequest { project: string; checkId: string }
export interface CaseExportOutcome { cancelled: boolean; path?: string }
