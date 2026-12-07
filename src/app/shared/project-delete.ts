export interface ProjectDeleteItem { kind: "model" | "run" | "study"; id: string }
export interface ProjectDeleteRequest { project: string; items: ProjectDeleteItem[] }
export interface ProjectDeleteOutcome {
	deleted: ProjectDeleteItem[];
	failures: Array<{ item: ProjectDeleteItem; message: string }>;
}
