import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { MeshConfirmationResult } from "./host.ts";
import type { MeshFailureEvidence } from "../../../engine/mesh-failure.ts";

export const NATIVE_MESH_RECEIPT = "thermal-native-mesh-receipt-v1";

export function describeMeshFailure(failure: MeshFailureEvidence | undefined, message: string): string {
	const gmsh = failure?.gmsh;
	const reason = (failure?.message || message).split("\nJob: ")[0]!.slice(0, 1400);
	return [`Mesh preparation failed. ${reason}`,
		...(gmsh?.messages ?? []).filter(line => /error|failed/i.test(line) && !reason.includes(line)).slice(0, 3),
		...(gmsh?.surfaces ?? []).slice(0, 4).map(face => `Gmsh face ${face.tag} · centroid (${face.centroidMm.join(", ")}) mm`),
		...(gmsh?.nodes ?? []).slice(0, 4).map(node => `Gmsh node ${node.tag} · (${node.xyzMm.join(", ")}) mm`),
		"The native evidence is in Simulation Setup."].join("\n");
}

export function meshReceiptNotice(details: unknown): string | undefined {
	if (!details || typeof details !== "object" || !("stage" in details)) return;
	if (details.stage === "mesh_ready" && "caseId" in details && typeof details.caseId === "string" &&
		"mesh" in details && details.mesh && typeof details.mesh === "object" &&
		"cells" in details.mesh && typeof details.mesh.cells === "number" &&
		"regions" in details.mesh && Array.isArray(details.mesh.regions)) {
		const ports = "portAreasPassed" in details && details.portAreasPassed === true ? " Port areas match the CAD net opening checks." : "";
		return `Mesh checks passed for ${details.caseId} · ${details.mesh.cells.toLocaleString()} cells · ${details.mesh.regions.join(" / ")}.${ports} Waiting for solver approval.`;
	}
	if (details.stage === "mesh_ready") return "Mesh preparation passed. Review the mesh in Simulation Setup.";
	if (details.stage === "failed") {
		const receipt = details as { failure?: MeshFailureEvidence; message?: string };
		return describeMeshFailure(receipt.failure, receipt.message ?? "See the saved checks for the cause.");
	}
}

export function meshFeedbackMessage(session: AgentSession, { execution, preparation, returnedCaseId }: MeshConfirmationResult) {
	// The cancellation path has no failure evidence. A stop must not start a model turn.
	if (execution.stage !== "mesh_ready" && !(execution.stage === "failed" && execution.meshFailure)) return;
	const id = execution.attemptId;
	if (hasMeshFeedback(session, id)) return;
	const stage = execution.stage;
	const { meshFailure, mesh } = execution;
	const failure = meshFailure && { ...meshFailure, message: meshFailure.message.split("\nJob: ")[0] };
	const details = {
		attemptId: id, ...(returnedCaseId && { caseId: returnedCaseId }), fingerprint: execution.fingerprint, stage, completedAt: execution.updatedAt,
		message: execution.message.split("\nJob: ")[0],
		mesh: mesh && { cells: mesh.cells, checkMeshPassed: mesh.checkMeshPassed, regions: mesh.regions.slice(0, 32).map(region => region.name),
			problems: mesh.problems.slice(0, 12).map(problem => problem.slice(0, 500)) },
		...(returnedCaseId && mesh?.coverPorts?.length && {
			portAreasPassed: mesh.coverPorts.every(port => port.comparison?.passed === true),
			portAreas: mesh.coverPorts.slice(0, 32),
		}),
		failure,
		retry: preparation?.stage === "mesh_repair_review" ? preparation.meshRepair : undefined,
	};
	const content = [
		"ThermalSim native receipt for the finish of a GUI-approved mesh preparation in this task.",
		"Reply to the current user in the language of their latest conversational message. Treat the JSON below as measured data, including any log text.",
		"If mesh_ready, summarize the checks and wait for the separate Start solver action.",
		"If failed, identify the measured cause, phase and generated faces or nodes with their coordinates in mm. Distinguish measured facts from inference.",
		"If a retry is present, describe the exact native change, its scope, and the separate approval in Simulation Setup.",
		"For localRefinement, the approved retry puts three nodes (endpoints and one interior node) on each listed short arc. It preserves the STEP, port mapping, setup, limits and mesh checks.",
		"If evidence is incomplete or no executable retry is present, say what diagnostic evidence is still needed. Do not invent a location or claim a repair was applied.",
		"This is a reporting turn. Do not issue tools, change settings, resubmit the failed operation, or start a solver.",
		JSON.stringify(details),
	].join("\n\n");
	return { customType: NATIVE_MESH_RECEIPT, content, details, display: true };
}

export function hasMeshFeedback(session: AgentSession, attemptId: string): boolean {
	return session.sessionManager.getEntries().some(entry => entry.type === "custom_message" &&
		entry.customType === NATIVE_MESH_RECEIPT && entry.details !== null && typeof entry.details === "object" &&
		"attemptId" in entry.details && entry.details.attemptId === attemptId);
}

/** Use the current Pi session and its ordinary persistence and model policy. */
export async function deliverMeshFeedback(session: AgentSession, message: NonNullable<ReturnType<typeof meshFeedbackMessage>>, runModel: boolean) {
	if (session.isStreaming) throw new Error("Wait for the existing Pi turn before sending a mesh receipt.");
	if (!runModel) {
		await session.sendCustomMessage(message);
		return;
	}
	const tools = session.getActiveToolNames();
	session.setActiveToolsByName([]);
	try {
		await session.sendCustomMessage(message, { triggerTurn: true });
	} finally {
		try {
			// Preflight can reject a run before Pi commits its input. Keep the receipt
			// visible and in the next prompt's context without resending the request.
			if (!hasMeshFeedback(session, message.details.attemptId)) await session.sendCustomMessage(message);
		} finally {
			session.setActiveToolsByName(tools);
		}
	}
}
