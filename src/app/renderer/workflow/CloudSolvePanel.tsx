import { ReviewGridColabControls } from "./ReviewGridColabControls.tsx";
import { CloudReturnDirectoryControls } from "./CloudReturnDirectoryControls.tsx";
import { useEffect, useRef, useState } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { CloudSolveExport } from "../../shared/cloud-solve.ts";
import type { WorkflowScope, WorkflowView } from "../../shared/simulation-workflow.ts";
import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";

const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))
	.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:(?:(?:export|import)CloudSolve|saveCloudColabNotebook)['"]?:\s*(?:Error:\s*)?/, "");

/** Manual transport has its own actions, separate from local solver approval. */
export function CloudSolvePanel({ api, scope, view, disabled, mayExport, onPending, onImported, onCheckpointImported }: {
	api: ThermalApi; scope: WorkflowScope; view: WorkflowView; disabled: boolean; mayExport: boolean;
	onPending(pending: boolean): void; onImported(view: WorkflowView): void;
	onCheckpointImported?(checkpoint: ReviewGridCheckpoint): Promise<void>;
}) {
	const [exported, setExported] = useState<CloudSolveExport>();
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	const claimed = useRef(false);
	const owner = useRef(0);
	useEffect(() => { owner.current++; return () => { owner.current++; }; }, [scope.project, scope.taskId]);
	const transfer = async (kind: "export" | "import" | "notebook") => {
		if (claimed.current || disabled) return;
		const revision = owner.current;
		claimed.current = true;
		onPending(true);
		setError("");
		setMessage("");
		try {
			if (kind === "notebook") {
				const path = await api.saveCloudColabNotebook();
				if (revision === owner.current && path) setMessage(`Colab notebook saved: ${path}`);
			} else if (kind === "export") {
				const result = await api.exportCloudSolve(scope);
				if (revision === owner.current && result) { setExported(result); setMessage("Package exported. Upload and start it manually in Colab or on your Linux server."); }
			} else {
				const next = await api.importCloudSolve(scope);
				if (revision === owner.current && next) { onImported(next); setMessage("Cloud return checked. See the saved result status below."); }
			}
		} catch (error) { if (revision === owner.current) setError(failureMessage(error)); }
		finally { claimed.current = false; if (revision === owner.current) onPending(false); }
	};
	const execution = view.execution;
	const runId = execution?.stage === "verified" ? execution.run?.runId : undefined;
	return <section className="workflow-receipt cloud-solve-panel" aria-label="Cloud solve (manual transfer)">
		<h3>Cloud solve (manual transfer)</h3>
		<p>OpenCFD OpenFOAM v2512 · steady thermal Cases · accepted original mesh. Transient and mechanical coupling require a later workflow.</p>
		<div className="workflow-actions">
			<button disabled={disabled} onClick={() => void transfer("notebook")}>Save Colab notebook</button>
			<button disabled={disabled || !mayExport} onClick={() => void transfer("export")}>Export cloud solve package</button>
			<button disabled={disabled} onClick={() => void transfer("import")}>Import cloud solve results</button>
		</div>
		<details>
			<summary>Colab and Linux instructions</summary>
		<p>For Google Colab: click Save Colab notebook. In Finder, right-click the exported package folder and choose Compress to create its ZIP. In Colab, use File → Upload notebook for the saved .ipynb, then run the cells one at a time and upload that ZIP when asked. Start with 1 CPU core. Download and unzip the returned ZIP before importing.</p>
		<p>For an existing Linux server, upload the entire package folder, then run inside that folder:</p>
		<pre><code>source /usr/lib/openfoam/openfoam2512/etc/bashrc{ "\n" }python3 run-remote.py --cores 1</code></pre>
		<p>Adjust the OpenFOAM installation path and core count for your server. Read the package README before starting. Download its <code>return/</code> folder after completion and import it into this same task.</p>
		</details>
		{!mayExport && <p>Export requires the current task's accepted mesh and matching confirmed settings, before local solver start.</p>}
		{exported && <p>Package <code>{exported.path}</code> · Export <code>{exported.exportId}</code> · Case <code>{exported.caseId}</code></p>}
		{message && <p role="status">{message}</p>}
		{error && <p role="alert">{error}</p>}
		{runId && <p>Use Open result to inspect actual temperature fields. To generate a report manually, send <code>/reportsim {runId}</code> in this task's chat. This command works offline without a model provider.</p>}
		<p>Exporting, importing and viewing results never start the local solver or generate a report.</p>
		<CloudReturnDirectoryControls key={JSON.stringify([scope.project, scope.taskId])} api={api} scope={scope} disabled={disabled} onPending={onPending} />
		{view.currentReviewGrid?.status === "current" && view.currentReviewGrid.selection &&
			<ReviewGridColabControls key={JSON.stringify([scope.project, scope.taskId, view.currentReviewGrid.selection.meshSha256])}
				api={api} scope={scope} meshSha256={view.currentReviewGrid.selection.meshSha256}
				cells={view.currentReviewGrid.selection.cells} disabled={disabled} onPending={onPending} onImported={onCheckpointImported} />}
	</section>;
}
