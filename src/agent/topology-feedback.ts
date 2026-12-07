/** Durable, model-free completion notices for the original CNC study conversation. */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { getTopologyStudy, listTopologyStudies, type TopologyStudy } from "../engine/topology/study-runner.ts";

export const TOPOLOGY_STUDY_NOTICE = "thermal-topology-study-notice-v1";
const terminal = (study: TopologyStudy) => !["queued", "running"].includes(study.status);

/** A resumed study keeps its runId; its next terminal receipt is a new deliverable. */
export function topologyStudyNoticeIdentity(study: TopologyStudy): string {
	return createHash("sha256").update(JSON.stringify([study.runId, study.executionAttempts ?? 0,
		study.status, study.updatedAt, study.reportSha256 ?? null])).digest("hex");
}

export function topologyStudyNotice(study: TopologyStudy): string {
	const shown = (value: number) => value.toFixed(2);
	const labels = { completed: "Completed", failed: "Failed", cancelled: "Stopped", no_eligible: "No candidate meets the constraints", queued: "Queued", running: "Running" };
	const lines = [`CNC cold-plate study ${study.runId}: ${labels[study.status]}.`, study.progress];
	if ((study.executionAttempts ?? 1) > 1) lines.push(`Execution attempt ${study.executionAttempts}, resumed from the frozen checkpoint.`);
	if (study.baseline) lines.push(`Source plate (2D depth-averaged estimate): maximum ${shown(study.baseline.maxSurfaceC)} °C, average ${shown(study.baseline.avgSurfaceC)} °C, pressure drop ${shown(study.baseline.pressureDropPa)} Pa.`);
	if (study.status === "completed" && study.candidate) {
		if (study.selected) {
			lines.push(`Candidate (2D depth-averaged estimate): maximum ${shown(study.selected.maxSurfaceC)} °C, average ${shown(study.selected.avgSurfaceC)} °C, pressure drop ${shown(study.selected.pressureDropPa)} Pa.`);
			if (study.baseline) {
				const delta = study.selected.maxSurfaceC - study.baseline.maxSurfaceC;
				lines.push(`Candidate maximum temperature ${delta > 0 ? "increased" : delta < 0 ? "decreased" : "changed"} by ${shown(Math.abs(delta))} °C compared with the source plate.`);
			}
		}
		lines.push(`Candidate STEP: ${study.projectRoot}/${study.candidate.relativePath}`, `Ask to open the candidate from CNC study ${study.runId} in the model window.`);
	}
	if (study.problems?.length) lines.push(...study.problems.slice(0, 8));
	lines.push(`Evidence directory: ${study.projectRoot}/${study.outputRelativePath}`, "Strict 3D mesh checks and thermal performance are not yet verified. The source plate and current simulation setup are unchanged.");
	return lines.join("\n");
}

export function watchTopologyStudies(session: AgentSession, projectRoot: string, taskId: string, onNotice?: (text: string) => void) {
	const pending = new Set<string>();
	const seen = new Set<string>();
	const legacy = new Map<string, Array<{ status?: string; sentAt: number; attempt: number }>>();
	for (const entry of session.sessionManager.getEntries()) {
		if (entry.type !== "custom_message" || entry.customType !== TOPOLOGY_STUDY_NOTICE) continue;
		const details = entry.details as { noticeId?: unknown; runId?: unknown; status?: unknown; executionAttempts?: unknown } | undefined;
		if (typeof details?.noticeId === "string") seen.add(details.noticeId);
		else if (typeof details?.runId === "string") {
			const previous = legacy.get(details.runId) ?? [];
			previous.push({ status: typeof details.status === "string" ? details.status : undefined, sentAt: Date.parse(entry.timestamp),
				attempt: typeof details.executionAttempts === "number" && Number.isSafeInteger(details.executionAttempts) ? details.executionAttempts : 1 });
			legacy.set(details.runId, previous);
		}
	}
	const delivered = (study: TopologyStudy, noticeId: string) => seen.has(noticeId) || (legacy.get(study.runId) ?? []).some(previous =>
		(study.executionAttempts ?? 1) <= previous.attempt && (previous.status === undefined || previous.status === study.status) && (Number.isFinite(previous.sentAt)
			? Date.parse(study.updatedAt) <= previous.sentAt : (study.executionAttempts ?? 1) <= 1));
	let disposed = false;
	let checking = false;
	let initial = true;
	const check = async () => {
		if (disposed || checking || session.isStreaming) return;
		checking = true;
		try {
			if (initial) {
				for (const study of listTopologyStudies(projectRoot, taskId)) pending.add(study.runId);
				initial = false;
			}
			for (const runId of pending) {
				if (disposed || session.isStreaming) break;
				let study: TopologyStudy;
				let text: string;
				let noticeId: string;
				try {
					study = getTopologyStudy(projectRoot, runId);
					if (study.taskId !== taskId) { pending.delete(runId); continue; }
					if (!terminal(study)) continue;
					noticeId = topologyStudyNoticeIdentity(study);
					if (delivered(study, noticeId)) { pending.delete(runId); continue; }
					text = topologyStudyNotice(study);
				}
				catch (error) {
					// A damaged receipt remains available to explicit status diagnostics; it cannot
					// prevent delivery of the other studies or cause an automatic restart.
					pending.delete(runId);
					console.error(`Could not read CNC study receipt ${runId}:`, error);
					continue;
				}
				await session.sendCustomMessage({ customType: TOPOLOGY_STUDY_NOTICE, content: text,
					details: { runId, taskId, noticeId, status: study.status, updatedAt: study.updatedAt, executionAttempts: study.executionAttempts ?? 0, text }, display: true });
				seen.add(noticeId);
				pending.delete(runId);
				if (!disposed) onNotice?.(text);
			}
		} catch (error) { console.error("Could not deliver CNC study receipt:", error); }
		finally { checking = false; }
	};
	const timer = setInterval(() => void check(), 2_000);
	timer.unref();
	// Defer until AgentHost has made this the active task and installed its sink.
	const first = setTimeout(() => void check(), 0);
	first.unref();
	return {
		track(runId: string) { if (!disposed) pending.add(runId); },
		check,
		dispose() { disposed = true; clearInterval(timer); clearTimeout(first); },
	};
}
