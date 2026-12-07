/** Deliver durable topology-validation receipts without another model request. */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TopologyValidationRunner } from "../engine/topology/validation-runner.ts";
import type { TopologyValidationRecord } from "../engine/topology/validation-contracts.ts";

export const TOPOLOGY_VALIDATION_NOTICE = "thermal-topology-validation-notice-v1";
export function topologyValidationNotice(record: TopologyValidationRecord): string {
	const status = { prepared: "Prepared", running: "Running", completed: "Completed", failed: "Failed", cancelled: "Stopped", interrupted: "Interrupted" }[record.status];
	return [`Topology candidate 3D verification ${record.id}: ${status}.`, record.progress,
		...record.results.map(result => {
			const lines = [`${result.kind === "baseline" ? "Source plate" : "Candidate"} ${result.id}: ${result.state}`];
			if (result.values) lines.push(`Maximum temperature ${result.values.maxSurfaceC.toFixed(3)} °C; pressure drop ${result.values.pressureDropPa.toFixed(3)} Pa`);
			if (result.temperatureReductionK !== undefined) lines.push(`Temperature reduction from source plate: ${result.temperatureReductionK.toFixed(3)} K`);
			if (result.verdict) lines.push({ improved: "Comparison threshold passed", not_improved: "Improvement threshold not met", inconclusive: "Improvement evidence incomplete", constraints_failed: "Constraints failed" }[result.verdict]);
			if (result.problems.length) lines.push(result.problems.slice(0, 3).join("；"));
			return lines.join("；");
		}), ...record.problems.slice(0, 5),
		...(record.bestCandidateId ? [`Best candidate passing acceptance: ${record.bestCandidateId}.`] : []),
		"Use topology_validation_status to review complete mesh, conservation, residual, and performance evidence.",
	].join("\n");
}

export function watchTopologyValidations(session: AgentSession, runner: TopologyValidationRunner, taskId: string, onNotice?: (text: string) => void) {
	const seen = new Set(session.sessionManager.getEntries().flatMap(entry => {
		if (entry.type !== "custom_message" || entry.customType !== TOPOLOGY_VALIDATION_NOTICE) return [];
		const details = entry.details as { validationId?: unknown } | undefined;
		return typeof details?.validationId === "string" ? [details.validationId] : [];
	}));
	let disposed = false, checking = false;
	const check = async () => {
		if (disposed || checking || session.isStreaming) return;
		checking = true;
		try {
			for (const record of await runner.list(taskId)) {
				if (disposed || session.isStreaming) break;
				if (seen.has(record.id) || ["prepared", "running"].includes(record.status)) continue;
				const text = topologyValidationNotice(record);
				await session.sendCustomMessage({ customType: TOPOLOGY_VALIDATION_NOTICE, content: text, display: true,
					details: { validationId: record.id, taskId, status: record.status, text } });
				seen.add(record.id);
				if (!disposed) onNotice?.(text);
			}
		} catch (error) { console.error("Could not deliver topology validation notice:", error); }
		finally { checking = false; }
	};
	const timer = setInterval(() => void check(), 2_000); timer.unref();
	return { check, dispose() { disposed = true; clearInterval(timer); } };
}
