import { posix } from "node:path";

export const CAD_EVIDENCE_AREA = ".thermal/geometry";
export const CAD_REPAIR_AREA = CAD_EVIDENCE_AREA + "/geometry-repairs/";

export const cadUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function repairOutputId(file: string): string | undefined {
	const suffix = "/revision.step";
	if (typeof file !== "string" || !file.startsWith(CAD_REPAIR_AREA) || !file.endsWith(suffix)) return;
	const id = file.slice(CAD_REPAIR_AREA.length, -suffix.length);
	if (cadUuid.test(id)) return id;
}

export function isManagedRepairPath(file: string): boolean {
	return ("/" + posix.normalize(file.replaceAll("\\", "/")).toLowerCase()).includes("/" + CAD_REPAIR_AREA);
}

function cadFile(draft: Record<string, unknown>): string | undefined {
	const geometry = draft.geometry as { kind?: unknown; file?: unknown } | undefined;
	return geometry?.kind === "cad" && typeof geometry.file === "string" ? geometry.file : undefined;
}

/** Candidate artifacts are selected by the local adoption action. */
export function guardCadCandidateSelection(before: Record<string, unknown>, next: Record<string, unknown>): void {
	const file = cadFile(next);
	if (file && file !== cadFile(before) && isManagedRepairPath(file)) {
		throw new Error("Choose Adopt repaired STEP in the CAD review card to select this candidate.");
	}
}
