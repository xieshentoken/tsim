import type { ViewBounds } from "./model-window.ts";

import type { WorkflowScope } from "./simulation-workflow.ts";

export type SectionAxis = "x" | "y" | "z";
export type MeshPointMm = [number, number, number];
export type SectionMeasure = { fromMm: MeshPointMm; toMm: MeshPointMm };

export interface HistoricalSectionRequest {
	identity: string;
	axis: SectionAxis;
	coordinateMm: number;
	measure?: SectionMeasure;
}

export interface HistoricalSectionRegion {
	region: string;
	kind: "solid" | "fluid";
	areaMm2: number;
	planeOnNativePoints: boolean;
	ownership: "negative" | "positive-boundary";
	positionsMm: Float32Array;
	/** Source OpenFOAM label for each polygon. Labels are local to a region. */
	cellIds: Uint32Array;
	polygonOffsets: Uint32Array;
	polygonIndices: Uint32Array;
	/** Display-only triangle indices. */
	triangles: Uint32Array;
	/** vtk.js cell array of unique native polygon sides. */
	lines: Uint32Array;
}

export type SectionInterval = { from: number; to: number; lengthMm: number };
export interface HistoricalSectionMeasurement extends SectionMeasure {
	lengthMm: number;
	regions: { region: string; cellIds: number[] }[];
	startOnBoundary: boolean;
	endOnBoundary: boolean;
	pointOnlyContacts: number;
	ambiguous: SectionInterval[];
	outside: SectionInterval[];
}

export interface HistoricalSectionResponse {
	scope: WorkflowScope;
	runId: string;
	identity: string;
	axis: SectionAxis;
	coordinateMm: number;
	bounds: ViewBounds;
	regions?: HistoricalSectionRegion[];
	measurement?: HistoricalSectionMeasurement;
}
