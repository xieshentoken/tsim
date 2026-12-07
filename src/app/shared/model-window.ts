import type { SurfaceBundle, SurfacePatch } from "../../engine/surfaces.ts";
import type { WorkflowPreviewModel, WorkflowScope } from "./simulation-workflow.ts";

export type ViewBounds = [number, number, number, number, number, number]; // vtk order
export interface CadProblem {
	id: string;
	message: string;
	bodyIndices?: number[];
	boundsMm?: ViewBounds;
	/** Tessellation of the original, source-bound XDE face, in mm. */
	face?: { bodyIndex: number; faceIndex: number; trianglesMm: number[] };
	detail: string;
}
export interface ModelWindowSource {
	file: string;
	sha256: string;
	revision: number;
}
export interface MeshWindowSummary {
	identity: string;
	status: "unmeshed" | "preparing" | "local" | "no-grid" | "remote" | "stale";
	attemptId?: string;
	caseId?: string;
	cells?: number;
	target?: string;
	check?: "passed" | "failed" | "incomplete" | "standard" | "standard-failed";
	message: string;
	problems?: MeshWindowProblem[];
}
export interface ModelWindowSummary {
	scope: WorkflowScope;
	source: ModelWindowSource;
	preview?: WorkflowPreviewModel;
	cad: CadProblem[];
	mesh: MeshWindowSummary;
}
export interface MeshWindowProblem {
	id: string;
	message: string;
	region?: string;
	detail: string;
	precision?: "faces" | "cell-bounds" | "point-bounds" | "bounds";
	bounds?: ViewBounds;
	surface?: SurfacePatch;
}
export interface MeshWindowPayload {
	identity: string;
	bundle?: SurfaceBundle;
	cells?: number;
	regions?: Array<{ name: string; cells: number; check?: "passed" | "failed" | "incomplete";
		coverage?: { faces: number; displayedFaces: number }; patches: Array<{ name: string; faces: number; displayedFaces?: number }> }>;
	problems: MeshWindowProblem[];
	unavailable?: string;
}

export type HistoricalMeshSelection = { region: string; patch?: string };

export interface HistoricalMeshPatch {
	name: string;
	/** Zero-based row in this payload's native boundary polygons. */
	startFace: number;
	faces: number;
	/** Half-open range in the region's flat display triangle index array. */
	triangleStart: number;
	triangleEnd: number;
	/** Reciprocal native patch backed by the accepted conformal interface evidence. */
	interfaceWith?: { region: string; patch: string };
}
export interface HistoricalMeshRegion {
	region: string;
	regionKind: "solid" | "fluid";
	positionsMm: Float32Array;
	/** Compressed rows of native polygons indexed into the region's shared points. */
	faceOffsets: Uint32Array;
	faceVertices: Uint32Array;
	/** Fill geometry only. Native lines always use faceOffsets and faceVertices. */
	triangles: Uint32Array;
	patches: HistoricalMeshPatch[];
}
export interface HistoricalMeshPayload extends Omit<MeshWindowPayload, "bundle"> {
	bounds?: ViewBounds;
	sectionRegionKinds?: Record<string, "solid" | "fluid">;
	topology?: HistoricalMeshRegion[];
	/** Echoes an explicit region or patch request, including an over-budget response. */
	selection?: HistoricalMeshSelection;
}

/** Current accepted topology, or the existing bounded failed-mesh diagnostic surface. */
export interface CurrentMeshWindowPayload extends MeshWindowPayload {
	bounds?: ViewBounds;
	topology?: HistoricalMeshRegion[];
	selection?: HistoricalMeshSelection;
	sectionRegionKinds?: Record<string, "solid" | "fluid">;
}

export interface HistoricalMeshWindow {
	scope: WorkflowScope;
	runId: string;
	caseId: string;
	/** Geometry source from the run's saved Case, independent of the current draft. */
	source: { kind: "step" | "stl" | "layeredStack" | "plateInChannel" | "lidStack"; file?: string; sha256?: string };
	mesh: HistoricalMeshPayload;
}
