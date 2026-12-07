import type { SurfaceBundle, SurfacePatch } from "../../../engine/surfaces.ts";
import type { CadProblem, ViewBounds } from "../../shared/model-window.ts";
import { geometryBodiesSurface } from "./geometryParts.ts";

export interface SceneFocus {
	id: string;
	request?: number;
	bounds: ViewBounds;
	surface?: SurfacePatch;
	marker?: boolean;
	/** A measured evidence point in world millimetres, displayed as a point marker. */
	pointMm?: [number, number, number];
	/** Outward direction measured on a native face, shown with a display-scaled arrow. */
	normal?: { originMm: [number, number, number]; direction: [number, number, number]; lengthMm: number };
}

function surfaceBounds(patch: SurfacePatch): ViewBounds | undefined {
	const box: ViewBounds = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
	for (const label of patch.triangles) for (let axis = 0; axis < 3; axis++) {
		const value = patch.positionsMm[3 * label + axis];
		box[2 * axis] = Math.min(box[2 * axis], value);
		box[2 * axis + 1] = Math.max(box[2 * axis + 1], value);
	}
	return box.every(Number.isFinite) ? box : undefined;
}

export function cadProblemFocus(bundle: SurfaceBundle | undefined, problem: CadProblem): SceneFocus | undefined {
	if (!bundle || bundle.preview !== "geometry") return;
	if (problem.boundsMm) return { id: problem.id, bounds: problem.boundsMm, marker: true };
	if (!problem.bodyIndices?.length) return;
	let surface: SurfacePatch | undefined;
	if (problem.face && problem.bodyIndices.includes(problem.face.bodyIndex)) {
		const positionsMm = Float32Array.from(problem.face.trianglesMm);
		const count = positionsMm.length / 3;
		if (positionsMm.length && positionsMm.length % 9 === 0 && positionsMm.every(Number.isFinite))
			surface = { region: "cad-finding", patch: "cad-face", role: "boundary", regionKind: "solid", positionsMm,
				triangles: Uint32Array.from({ length: count }, (_, i) => i), temperatureC: new Float32Array(0) };
	}
	surface ??= geometryBodiesSurface(bundle, problem.bodyIndices);
	const bounds = surface && surfaceBounds(surface);
	return bounds ? { id: problem.id, bounds, surface } : undefined;
}
