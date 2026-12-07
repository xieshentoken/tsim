import { useEffect, useRef, useState } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { ReviewGridColabExport } from "../../shared/cloud-solve.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";

export function ReviewGridColabControls({ api, scope, meshSha256, cells, disabled, onPending, onImported }: {
	api: ThermalApi; scope: WorkflowScope; meshSha256: string; cells: number; disabled: boolean;
	onPending(pending: boolean): void;
	onImported?(checkpoint: ReviewGridCheckpoint): Promise<void>;
}) {
	const active = useRef(false);
	const [working, setWorking] = useState(false);
	const [operation, setOperation] = useState<"export" | "import">();
	const [saved, setSaved] = useState<ReviewGridColabExport>();
	const [error, setError] = useState("");
	const [message, setMessage] = useState("");
	const owner = useRef(0);
	useEffect(() => { owner.current++; return () => { owner.current++; }; }, [scope.project, scope.taskId, meshSha256]);
	const transfer = async (kind: "export" | "import") => {
		if (disabled || active.current) return;
		const revision = owner.current;
		active.current = true;
		setWorking(true);
		setOperation(kind);
		onPending(true);
		setError("");
		setMessage("");
		try {
			if (kind === "export") {
				const result = await api.exportReviewGridColab(scope, meshSha256);
				if (revision === owner.current && result) setSaved(result);
			} else {
				const result = await api.importReviewGridCheckpoint(scope, meshSha256);
				if (revision === owner.current && result) {
					if (result.importedCheckpoint) await onImported?.(result.importedCheckpoint);
					if (revision === owner.current) setMessage("Checkpoint opened and saved. Open it from Project & results at any time. No solver was started.");
				}
			}
		} catch (err) {
			if (revision === owner.current) setError(err instanceof Error ? err.message : String(err));
		} finally {
			active.current = false;
			if (revision === owner.current) { setWorking(false); onPending(false); }
		}
	};
	return <section aria-label="Review-grid thermal validation">
		<h4>Review-grid thermal validation</h4>
		<p>Run the current thermal settings on the {cells.toLocaleString()}-cell review grid. Unspecified solid interfaces use ideal contact on the mesh. CAD material boundaries and gaps still need validation.</p>
		<div className="workflow-actions">
			<button disabled={disabled || working} onClick={() => void transfer("export")}>Export Colab validation ZIP and notebook</button>
			<button disabled={disabled || working} onClick={() => void transfer("import")}>Import existing checkpoint…</button>
		</div>
		<p>Already ran this grid in Colab? Choose the returned checkpoint ZIP. If its matching thermal-review-grid.zip is not beside it, choose that input ZIP when prompted. Existing checkpoints can be viewed without running the simulation again.</p>
		{working && <p role="status">{operation === "import" ? "Verifying the archives and reading native temperatures…" : "Checking review-grid files…"}</p>}
		{saved && <p role="status">Colab files saved in <code style={{overflowWrap:"anywhere"}}>{saved.folder}</code>. Upload the notebook to Colab and select its matching ZIP.</p>}
		{error && <p role="alert">{error}</p>}
		{message && <p role="status">{message}</p>}
	</section>;
}
