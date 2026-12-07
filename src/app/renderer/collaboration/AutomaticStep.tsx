import { maxBrowserStepMiB } from "../../../collaboration/cad.ts";
import type { AutomaticStepStatus, CollaborationDetails } from "../../shared/collaboration.ts";

export function AutomaticStepSource({ source, granted, checked, disabled, onChange }: {
	source: CollaborationDetails["cadAutomaticStep"];
	granted: boolean;
	checked: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
}) {
	return <div className="handoff-feedback">
		{source?.state === "available" && !granted && <label className="handoff-check">
			<input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)} />
			<span>Allow ChatGPT to retrieve the original STEP for this revision</span>
		</label>}
		<p className="muted small">
			{granted ? "Automatic STEP transfer is allowed for this revision." : source?.state === "available"
				? `Original STEP · ${source.sizeBytes.toLocaleString()} bytes. Allowing transfer shares the complete file with ChatGPT.`
				: source?.state === "tooLarge" ? `The original STEP (${source.sizeBytes.toLocaleString()} bytes) exceeds the ${source.limit === "file" ? "file size" : "compressed text"} limit for small-file MCP transfer. Use Browser STEP transfer for files up to ${maxBrowserStepMiB} MiB, or Save original STEP for ChatGPT… to attach the file manually when available.`
					: "An original STEP is unavailable for automatic transfer."}
		</p>
		{source && !granted && <p className="muted small">Small-file MCP transfer supports original files up to 64 KiB and encoded compressed payloads up to 12 KiB.</p>}
	</div>;
}

const transferText = {
	ready: "Waiting for a STEP candidate from ChatGPT.",
	downloading: "Receiving the STEP file from ChatGPT…",
	received: "STEP received. Select the candidate below to validate and save it.",
	failed: "Automatic STEP receipt failed.",
} as const;

export function AutomaticStepProgress({ status }: { status: AutomaticStepStatus }) {
	return <div role={status.state === "failed" ? "alert" : "status"} className="handoff-feedback">
		<p className={status.state === "failed" ? "warn small" : "muted small"}>{transferText[status.state]}</p>
		{status.state === "failed" && <>
			{status.detail && <p className="muted small">{status.detail}</p>}
			<p className="muted small">Retry in ChatGPT, or ask it for a STEP download and a manual import manifest.</p>
		</>}
	</div>;
}
