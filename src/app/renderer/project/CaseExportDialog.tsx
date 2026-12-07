import { Select, SelectOption } from "../ui/Select.tsx";
import { useEffect, useRef, useState } from "react";
import type { ProjectContents } from "../../shared/api.ts";
import type { CaseExportCheck, CaseExportSelection } from "../../shared/case-export.ts";
import { Modal } from "../ui/Modal.tsx";
import "../styles/case-export.css";

const sameSelection = (a: CaseExportSelection, b: CaseExportSelection) => a.mode === b.mode && a.target === b.target && a.runId === b.runId && a.start === b.start;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const bytes = (value: number) => value < 1e6 ? `${(value / 1e3).toFixed(1)} KB` : `${(value / 1e6).toFixed(1)} MB`;

/** A file-bound completeness report enables a button; the backend rechecks it at export. */
export function CaseExportDialog({ project, runs, locked, onClose, onAsk }: {
	project: string;
	runs: ProjectContents["runs"];
	locked: boolean;
	onClose: () => void;
	onAsk: (text: string) => void;
}) {
	const [selection, setSelection] = useState<CaseExportSelection>({ mode: "solver", target: "current", start: "fresh" });
	const [report, setReport] = useState<CaseExportCheck>();
	const [pending, setPending] = useState<"loading" | "checking" | "exporting" | undefined>("loading");
	const [error, setError] = useState<string>();
	const [message, setMessage] = useState<string>();
	const request = useRef(0);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		const ticket = ++request.current;
		void window.thermal.caseExportChecks().then(checks => {
			if (!alive.current || ticket !== request.current) return;
			const latest = checks.filter(c => c.project === project).sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
			if (latest && (latest.selection.target === "current" || runs.some(r => r.runId === latest.selection.runId))) {
				setSelection(latest.selection); setReport(latest);
			}
		}, error => { if (alive.current && ticket === request.current) setError(errorText(error)); })
			.finally(() => { if (alive.current && ticket === request.current) setPending(undefined); });
		return () => { alive.current = false; request.current++; };
	}, [project]);
	const change = (next: CaseExportSelection) => {
		request.current++;
		setSelection(next); setReport(undefined); setError(undefined); setMessage(undefined);
	};
	const check = async () => {
		const ticket = ++request.current;
		setPending("checking"); setError(undefined); setMessage(undefined); setReport(undefined);
		try {
			const checked = await window.thermal.checkCaseExport(selection);
			if (!alive.current || ticket !== request.current) return;
			if (checked.project !== project || !sameSelection(checked.selection, selection)) throw new Error("The project or export options changed. Check again.");
			setReport(checked);
		} catch (error) { if (alive.current && ticket === request.current) setError(errorText(error)); }
		finally { if (alive.current && ticket === request.current) setPending(undefined); }
	};
	const exportArchive = async () => {
		if (!report?.ready || report.project !== project || !sameSelection(report.selection, selection)) return;
		const ticket = ++request.current;
		setPending("exporting"); setError(undefined); setMessage(undefined);
		try {
			const outcome = await window.thermal.exportCase({ project, checkId: report.id });
			if (!alive.current || ticket !== request.current) return;
			setMessage(outcome.cancelled ? "Export cancelled. No archive was written." : `Exported archive: ${outcome.path}`);
		} catch (error) {
			if (alive.current && ticket === request.current) { setError(errorText(error)); setReport(undefined); }
		} finally { if (alive.current && ticket === request.current) setPending(undefined); }
	};
	const ask = () => {
		const target = selection.target === "current" ? "the current setup" : `saved run ${selection.runId}`;
		const mode = selection.mode === "solver" ? "a ready-to-run OpenFOAM case" : "a remote mesh and solve project";
		const start = selection.start === "fresh" ? "starting from initial conditions" : "continuing from the saved result";
		onAsk(`Please check the export completeness of ${target} for ${mode}, ${start}. Use the app's completeness check and explain any missing files, compatibility requirements and scope limits. Do not generate a mesh, start a solver, or export files. I will use the Export button after the check passes.`);
	};
	const disabled = locked || !!pending;
	const ready = report?.ready && report.project === project && sameSelection(report.selection, selection);
	return <Modal label="Export OpenFOAM project" className="case-export" onClose={pending === "exporting" ? undefined : onClose}>
		<div className="dialog-heading"><h2>Export OpenFOAM project</h2><p className="muted">Check completeness here or ask Pi first, then save the checked files as an archive.</p></div>
		<fieldset className="case-export-options" disabled={disabled}>
			<label>Export mode<Select aria-label="Export mode" value={selection.mode} onValueChange={value => change({ ...selection, mode: value as CaseExportSelection["mode"], ...(value === "remote" ? { start: "fresh" } : {}) })}>
				<SelectOption value="solver">Ready-to-run OpenFOAM case</SelectOption><SelectOption value="remote">Remote mesh and solve project</SelectOption>
			</Select></label>
			<p className="small muted">{selection.mode === "solver" ? "Includes an existing OpenFOAM mesh and solver inputs. No mesh is generated during export." : "Includes the setup, source geometry and preparation scripts. Meshing and solving happen on the destination machine."}</p>
			<label>Export source<Select aria-label="Export source" value={selection.target === "current" ? "current" : `run:${selection.runId}`} onValueChange={value => change({ ...selection, target: value === "current" ? "current" : "run", runId: value === "current" ? undefined : value.slice(4) })}>
				<SelectOption value="current">Current setup</SelectOption>{runs.map(run => <SelectOption key={run.runId} value={`run:${run.runId}`}>{run.title}</SelectOption>)}
			</Select></label>
			<label>Starting point<Select aria-label="Starting point" disabled={selection.mode === "remote"} value={selection.start} onValueChange={value => change({ ...selection, start: value as CaseExportSelection["start"] })}>
				<SelectOption value="fresh">Start from initial conditions</SelectOption><SelectOption value="resume">Continue from the saved result</SelectOption>
			</Select></label>
			<div className="row"><button onClick={() => void check()}>Check completeness</button><button onClick={ask}>Ask Pi to check</button></div>
		</fieldset>
		{locked && <p className="msg msg-error" role="alert">Finish the current operation or confirmation before exporting.</p>}
		{pending && <p className="small" role="status">{pending === "loading" ? "Loading the latest saved check…" : pending === "checking" ? "Checking files and export requirements…" : "Rechecking files and saving archive…"}</p>}
		{error && <p className="msg msg-error" role="alert">{error}</p>}
		{report && <section className={`case-export-report ${report.ready ? "is-ready" : "is-blocked"}`} aria-label="Export completeness report">
			<strong>{report.ready ? "Ready to export" : "Export needs attention"}</strong>
			<p className="small muted">{report.label} · {report.files} files · {bytes(report.bytes)}<br />Checked {new Date(report.checkedAt).toLocaleString()}</p>
			<ul>{report.findings.map((finding, index) => <li key={index} className={`finding-${finding.level}`}><span>{finding.level === "error" ? "Required" : finding.level === "warning" ? "Note" : "Checked"}</span> {finding.message}</li>)}</ul>
			<p className="small muted">Changing these options clears this check. Files are checked again before saving.</p>
		</section>}
		{message && <p className="case-export-message small" role="status">{message}</p>}
		<div className="case-export-footer row"><button disabled={pending === "exporting"} onClick={onClose}>Close</button><button className="primary" disabled={disabled || !ready} onClick={() => void exportArchive()}>Export archive…</button></div>
	</Modal>;
}
