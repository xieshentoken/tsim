/** A task-scoped projection of persisted evidence. Entries never authorize workflow actions. */
export interface CadProcessingEntry {
	id: string;
	kind: "source" | "measurement" | "surface" | "setup" | "mesh" | "repair" | "revision";
	title: string;
	detail: string;
	stepEffect: "source" | "unchanged" | "candidate" | "adopted";
	at?: string;
	evidence?: { file: string; sha256?: string; facts?: { label: string; value: string }[] };
	sourceFile?: string;
	sourceSha256?: string;
	modelFile?: string;
	modelSha256?: string;
}
