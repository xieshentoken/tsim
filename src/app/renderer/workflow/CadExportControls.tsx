import { useRef, useState } from "react";
import type { CadExportRequest, CadExportResult } from "../../shared/cad-export.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";

export interface CadExportChoice { label: string; request: CadExportRequest }

export function CadExportControls({ scope, choices, description, disabled }: {
	scope: WorkflowScope; choices: CadExportChoice[]; description: string; disabled?: boolean;
}) {
	const [pending, setPending] = useState(false);
	const [result, setResult] = useState<CadExportResult>();
	const [error, setError] = useState("");
	const active = useRef(false);
	const fail = (reason: unknown) => setError((reason instanceof Error ? reason.message : String(reason))
		.replace(/^Error invoking remote method ['"]thermal:(?:exportCad|revealCadExport|cancelCadExport)['"]:\s*(?:Error:\s*)?/, ""));
	const save = async (request: CadExportRequest) => {
		if (active.current) return;
		active.current = true;
		setPending(true);
		setError("");
		try {
			const saved = await window.thermal.exportCad(scope, request);
			if (saved) setResult(saved);
		} catch (reason) { fail(reason); }
		finally { active.current = false; setPending(false); }
	};
	return <details className="cad-export">
		<summary>Export CAD…</summary>
		<p>{description}</p>
		<div className="cad-export-actions">
			{choices.map(({ label, request }) => <button key={label} type="button" disabled={disabled || pending} onClick={() => void save(request)}>{label}</button>)}
			{pending && <button type="button" onClick={() => void window.thermal.cancelCadExport(scope).catch(fail)}>Cancel export</button>}
		</div>
		{pending && <p role="status">Preparing CAD export…</p>}
		{result && <div className="cad-export-result">
			<p role="status">Saved {result.file.split(/[\\/]/).at(-1)}{result.bodies ? ` · ${result.bodies} solids` : ""}
				{result.quality === "for-editing" ? " · For CAD editing" : result.quality === "exact" ? " · Exact geometry verified" : ""}</p>
			<button type="button" onClick={() => void window.thermal.revealCadExport(scope, result.id).catch(fail)}>Show in Finder</button>
		</div>}
		{error && <p role="alert">{error}</p>}
	</details>;
}
