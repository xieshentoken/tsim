import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { CloudMeshAcceptanceNotice } from "../../shared/api.ts";
import type { CloudResidentMesh } from "../../shared/cloud-job.ts";

export const CLOUD_MESH_ACCEPTANCE_NOTICE = "thermal.cloud-mesh-acceptance";

const noticeData = z.object({
	version: z.literal(1),
	jobId: z.string().min(1).max(128),
	receiptSha256: z.string().regex(/^[a-f0-9]{64}$/),
	cells: z.int().positive(),
	targetLabel: z.string().min(1).max(256),
});

export function cloudMeshNoticeItem(entry: { id: string; timestamp: string; data?: unknown }): CloudMeshAcceptanceNotice | undefined {
	const parsed = noticeData.safeParse(entry.data);
	if (!parsed.success) return;
	const { cells, targetLabel, jobId } = parsed.data;
	const text = `Cloud mesh accepted on runtime. ${cells.toLocaleString("en")} cells passed strict checkMesh on ${targetLabel}. Mesh job ${jobId}. Review Simulation Setup for in-place solver approval.`;
	return { kind: "notice", noticeType: "cloudMeshAcceptance", text, entryId: entry.id, timestamp: entry.timestamp };
}

/** The accepted cloud-job record is the durable source. Publishing the chat notice can be retried. */
export function recordCloudMeshNotice(manager: SessionManager, mesh: CloudResidentMesh): CloudMeshAcceptanceNotice | undefined {
	const data = noticeData.parse({ version: 1, jobId: mesh.jobId, receiptSha256: mesh.receiptSha256, cells: mesh.cells, targetLabel: mesh.targetLabel });
	for (const entry of manager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== CLOUD_MESH_ACCEPTANCE_NOTICE) continue;
		const saved = noticeData.safeParse(entry.data);
		if (saved.success && saved.data.jobId === data.jobId && saved.data.receiptSha256 === data.receiptSha256) return;
	}
	const id = manager.appendCustomEntry(CLOUD_MESH_ACCEPTANCE_NOTICE, data);
	return cloudMeshNoticeItem({ id, timestamp: manager.getEntry(id)!.timestamp, data });
}
