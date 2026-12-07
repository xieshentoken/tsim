export type WorkspaceActivityKind =
	| "stepInspection" | "mesh" | "solver" | "workflow" | "cloud" | "approval" | "agent" | "files" | "preview" | "opening";

export interface WorkspaceActivity {
	kind: WorkspaceActivityKind;
	detail?: string;
}

export interface WorkspaceActivitySnapshot {
	project: string;
	taskId?: string;
	activity?: WorkspaceActivity;
}

export const workspaceActivityLabels: Record<WorkspaceActivityKind, string> = {
	stepInspection: "Inspecting STEP",
	mesh: "Preparing mesh",
	solver: "Running solver",
	workflow: "Working",
	cloud: "Cloud job active",
	approval: "Awaiting approval",
	agent: "AI working",
	files: "Reading files",
	preview: "Preparing preview",
	opening: "Opening workspace",
};
