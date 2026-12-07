/** Stages reported by the native CAD worker and OpenFOAM mesh commands. */
export const MESH_STAGE_LABELS = {
	"geometry-input": "Reading geometry",
	"step-read": "Reading STEP model",
	"cache-lock": "Waiting for model preparation",
	"cache-read": "Loading prepared geometry",
	"cache-write": "Saving prepared geometry",
	"measure-body": "Inspecting solid bodies",
	"overlap-start": "Preparing overlap checks",
	"overlap-check": "Checking body overlaps",
	"geometry-repair": "Preparing a geometry repair",
	"geometry-verification": "Verifying the revised geometry",
	"repair-check-source": "Checking the repair scope and source bodies",
	"repair-cut": "Trimming the overlap in a candidate",
	"repair-write-step": "Writing the STEP candidate",
	"repair-reimport": "Checking the reimported STEP candidate",
	"repair-verified": "STEP candidate checks completed",
	"assembly-repair-source": "Reading the source assembly",
	"assembly-repair-xde": "Identifying assembly instances",
	"assembly-repair-validity": "Checking selected solid boundaries",
	"assembly-repair-cut": "Trimming the selected assembly instance",
	"assembly-repair-measured-protection": "Checking the approved measured overlap and protections",
	"assembly-repair-write": "Writing the assembly candidate",
	"assembly-repair-readback": "Checking the assembly after STEP exchange",
	"assembly-repair-protected": "Checking existing contact patches",
	"assembly-repair-gmsh": "Verifying candidate instances in Gmsh",
	"assembly-repair-verified": "Assembly candidate checks completed",
	"assembly-repair-memory-limit": "Assembly repair stopped at the memory limit",
	"assembly-repair-memory-monitor-error": "Could not check assembly repair memory",
	"cad-validity-source": "Reading the STEP for native validity checks",
	"cad-validity-xde": "Identifying the selected STEP occurrences",
	"cad-validity-detail": "Measuring failed native face and edge relations",
	"cad-protection-source-inventory": "Verifying the STEP for repair protection",
	"cad-protection-measure-trim": "Checking one-sided trim fits on the original guides",
	"local-overlap-source": "Identifying the two source solids",
	"local-boundary-source": "Identifying the original shared edges",
	"local-boundary-trim": "Measuring both sides of the selected edge",
	"local-boundary-support-intersection": "Checking nearby support intersections",
	"local-overlap-pair-common": "Checking the two solids' complete intersection",
	"local-overlap-clip-body": "Checking the solid clipped to the measurement window",
	"local-overlap-window-common": "Measuring the intersection inside the window",
	"pcurve-repair-source": "Reading the source STEP",
	"pcurve-repair-reconcile": "Matching the selected assembly occurrence",
	"pcurve-repair-project": "Reprojecting the approved parameter curves",
	"pcurve-repair-export": "Writing and reading back the repaired STEP",
	"pcurve-repair-gmsh": "Checking the repaired STEP inventory in Gmsh",
	"reconstruction-source-inventory": "Verifying source STEP and assembly identity",
	"reconstruction-source-protection": "Measuring protected contacts, clearances and material ownership",
	"reconstruction-native": "Reconstructing selected solid boundaries",
	"reconstruction-exterior-trim-native": "Correcting approved 2D exterior trims on original supports",
	"reconstruction-exterior-trim-readback": "Verifying the approved exterior trims and unchanged 3D guides",
	"cad-reconstruction-body": "Checking and rebuilding a selected solid",
	"cad-reconstruction-boundaries": "Reconstructing shared 3D edges",
	"cad-reconstruction-supports": "Reconstructing support surfaces",
	"reconstruction-local-overlap": "Resolving approved local penetrations",
	"reconstruction-natural-interface": "Reconstructing the approved natural overlap boundary",
	"reconstruction-postcut-stock": "Checking the reconstructed trim in a fresh STEP reader",
	"reconstruction-exchange-split": "Refitting measured STEP trim segments",
	"reconstruction-step-write": "Writing a separate STEP candidate",
	"reconstruction-step-readback": "Verifying exact validity and full instance mapping after STEP exchange",
	"reconstruction-protection-readback": "Rechecking protected contacts, clearances and occupancy",
	"mesh-resource-check": "Checking the mesh resource budget",
	"mesh-case-preparation": "Preparing an isolated mesh case",
	"mesh-plan": "Preparing mesh settings",
	"mesh-grid": "Building the block grid",
	"mesh-partition": "Partitioning the geometry",
	"mesh-region-mapping": "Assigning mesh regions",
	"mesh-interfaces": "Preparing interfaces and boundary patches",
	"mesh-generate": "Generating the volume mesh",
	"mesh-section": "Generating the section mesh",
	"mesh-optimize": "Optimizing the mesh",
	"mesh-conformity": "Verifying mesh interfaces",
	"mesh-write": "Writing the mesh",
	"case-write": "Writing the OpenFOAM case",
	"mesh-convert": "Converting the mesh for OpenFOAM",
	"mesh-block": "Generating the OpenFOAM block mesh",
	"mesh-region-split": "Splitting the OpenFOAM mesh into regions",
	"mesh-check": "Checking OpenFOAM mesh quality",
	"mesh-boundaries": "Checking boundary assignments on the mesh",
	"mesh-cancelled": "Cancelled",
	"mesh-timeout": "Timed out",
} as const;

export type MeshStage = keyof typeof MESH_STAGE_LABELS;
type NaturalInterfaceProgress =
	| { method: "duplicate-shell" | "anchor-custody"; status: "running" | "complete" }
	| { method: "verify-duplicate-rays" | "verify-reconstructed-signed-rays"; completedRays: number; totalRays: number };

export interface MeshProgressUpdate {
	phase: MeshStage;
	elapsedMs: number;
	attempt?: number;
	attempts?: number;
	note?: string;
	naturalInterface?: NaturalInterfaceProgress;
}
export type MeshOutcome = "passed" | "quality-failed" | "mesh-failed" | "inspected" | "blocked" | "candidate" | "repair_review";

export function isMeshStage(phase: unknown): phase is MeshStage {
	return typeof phase === "string" && Object.hasOwn(MESH_STAGE_LABELS, phase);
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function naturalInterfaceProgress(value: unknown): NaturalInterfaceProgress | undefined {
	const update = object(value);
	switch (update?.method) {
		case "duplicate-shell":
		case "anchor-custody":
			if (update.status === "running" || update.status === "complete")
				return { method: update.method, status: update.status };
			return;
		case "verify-duplicate-rays":
		case "verify-reconstructed-signed-rays": {
			const { completedRays, totalRays } = update;
			if (typeof completedRays === "number" && Number.isSafeInteger(completedRays) &&
				typeof totalRays === "number" && Number.isSafeInteger(totalRays) &&
				totalRays > 0 && totalRays <= 4096 && completedRays >= 0 && completedRays <= totalRays)
				return { method: update.method, completedRays, totalRays };
		}
	}
}

export function meshStageLabel(update: MeshProgressUpdate): string {
	const stage = update.naturalInterface;
	switch (stage?.method) {
		case "duplicate-shell":
			return stage.status === "complete" ? "Closed overlap volume verified" : "Checking the closed overlap volume";
		case "anchor-custody":
			return stage.status === "complete" ? "Original anchors verified" : "Checking original anchors";
		case "verify-duplicate-rays":
		case "verify-reconstructed-signed-rays": {
			const label = stage.method === "verify-duplicate-rays" ? "Checking removed overlap" : "Checking clearances and material ownership";
			return `${label} · ${stage.completedRays.toLocaleString()} of ${stage.totalRays.toLocaleString()} rays verified`;
		}
		default:
			return MESH_STAGE_LABELS[update.phase];
	}
}

export function meshProgressFrom(details: unknown): MeshProgressUpdate | undefined {
	const update = object(object(details)?.meshProgress);
	if (!update || !isMeshStage(update.phase) || typeof update.elapsedMs !== "number" || !Number.isFinite(update.elapsedMs) || update.elapsedMs < 0) return;
	if (update.phase === "reconstruction-natural-interface") {
		const native = object(update.details ?? update.naturalInterface);
		const substage = naturalInterfaceProgress(native);
		const method = native?.method;
		if (!substage && method !== undefined && method !== "signed-native-ribbon" &&
			method !== "partition-signed-native-ribbon" && method !== "verify-signed-native-ribbon") return;
		return { phase: update.phase, elapsedMs: update.elapsedMs, naturalInterface: substage };
	}
	const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
	return { phase: update.phase, elapsedMs: update.elapsedMs, attempt: count(update.attempt), attempts: count(update.attempts),
		note: typeof update.note === "string" ? update.note.slice(0, 240) : undefined };
}

export function meshOutcomeFrom(tool: string, details: unknown): MeshOutcome | undefined {
	const data = object(details);
	if (tool === "mesh_case" && typeof data?.checkMeshPassed === "boolean") return data.checkMeshPassed ? "passed" : "quality-failed";
	if (tool !== "prepare_conformal_mesh") return;
	switch (data?.status) {
		case "mesh_verified": return "passed";
		case "mesh_failed": return object(data.mesh)?.checkMeshPassed === false ? "quality-failed" : "mesh-failed";
		case "inspected":
		case "blocked":
		case "candidate":
		case "repair_review": return data.status;
	}
}
