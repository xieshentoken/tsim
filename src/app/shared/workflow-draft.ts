export interface WorkflowModelOption {
	/** Direct local GUI selection; never implies this file was sent to a model. */
	origin?: "gui";
	attachmentId: string;
	memberPath?: string;
	name: string;
	projectFile?: string;
	sha256: string;
	bytes: number;
}

export interface WorkflowModel extends WorkflowModelOption {
	projectFile: string;
}

export interface WorkflowFieldSource {
	attachmentId: string;
	memberPath?: string;
	fileName: string;
	sha256: string;
	locator: string;
	quote: string;
}

export interface WorkflowFieldCandidate {
	value: string | number;
	unit?: string;
	kind: "measured" | "rated" | "assumed" | "user";
	source?: WorkflowFieldSource;
	userMessage?: { id: string; quote: string };
	note?: string;
}

export interface WorkflowField {
	key: string;
	label: string;
	category?: "environment" | "heat-source" | "boundary" | "material" | "measurement" | "acceptance" | "other";
	status: "missing" | "draft" | "conflict";
	candidates: WorkflowFieldCandidate[];
}

export interface SimulationWorkflowDraft {
	version: 1;
	taskId: string;
	revision: number;
	title: string;
	model?: WorkflowModel;
	fields: WorkflowField[];
	updatedAt?: string;
}
