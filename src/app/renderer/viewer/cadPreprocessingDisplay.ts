import type { SurfacePatch } from "../../../engine/surfaces.ts";
import type { ViewPayload } from "../../shared/api.ts";
import type { CadPreprocessingBinding, CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { InterfacePreview } from "../../shared/interface-repair.ts";
import type { SceneFocus } from "./modelWindowFocus.ts";
import { geometryBodiesSurface } from "./geometryParts.ts";
import { domainFocus } from "./useDomainReview.ts";

export type CadComparisonMode = "source" | "candidate" | "overlay";
const sourceColour: [number, number, number] = [60, 120, 184];
const candidateColour: [number, number, number] = [221, 128, 51];
function colour(patch: SurfacePatch, rgb: [number, number, number], prefix: string): SurfacePatch {
	const previewColors = new Uint8Array(patch.positionsMm.length);
	for (let i = 0; i < previewColors.length; i += 3) previewColors.set(rgb, i);
	return { ...patch, region: `${prefix}:${patch.region}`, patch: `${prefix}:${patch.patch}`, previewColors };
}

/** Coordinates remain in the evidence's world millimetres. Neither side is centred or scaled. */
export function cadComparisonPatches(geometry: InterfacePreview, mode: CadComparisonMode, highlightedRegion?: string): SurfacePatch[] {
	const patches = (regions: InterfacePreview["regions"], prefix: string, rgb: [number,number,number]): SurfacePatch[] => regions.map(region => colour({
		region: region.region, patch: region.region, regionKind: region.region === "air" ? "fluid" : "solid", role: "boundary",
		positionsMm: Float32Array.from(region.positions), triangles: Uint32Array.from(region.indices), temperatureC: new Float32Array(0),
	}, region.region === highlightedRegion ? (prefix === "source" ? [70,170,235] : [240,188,41]) : rgb, prefix));
	return [...(mode === "candidate" ? [] : patches(geometry.sourceRegions ?? [], "source", sourceColour)),
		...(mode === "source" ? [] : patches(geometry.regions, "candidate", candidateColour))];
}

export function cadIssueFocus(issue: CadPreprocessingIssue, request: number): SceneFocus | undefined {
	const face = issue.face;
	if (face?.trianglesMm.length && face.trianglesMm.length % 9 === 0 && face.trianglesMm.every(Number.isFinite)) {
		const positionsMm = Float32Array.from(face.trianglesMm);
		const bounds: SceneFocus["bounds"] = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
		for (let i = 0; i < positionsMm.length; i++) { const slot = i % 3 * 2; bounds[slot] = Math.min(bounds[slot], positionsMm[i]); bounds[slot+1] = Math.max(bounds[slot+1], positionsMm[i]); }
		return { id: issue.id, request, bounds, surface: { region: "cad-issue", patch: "source-face", regionKind: "solid", role: "boundary", positionsMm,
			triangles: Uint32Array.from({ length: positionsMm.length / 3 }, (_, i) => i), temperatureC: new Float32Array(0) } };
	}
	const point = issue.pointMm;
	if (point?.length === 3 && point.every(Number.isFinite)) return {
		id: issue.id, request, bounds: [point[0], point[0], point[1], point[1], point[2], point[2]], pointMm: point,
	};
	const box = issue.boundsMm;
	if (box && [...box.min, ...box.max].every(Number.isFinite) && box.min.every((v, i) => v <= box.max[i]))
		return { id: issue.id, request, bounds: [box.min[0], box.max[0], box.min[1], box.max[1], box.min[2], box.max[2]], marker: true };
}

export function cadComparisonClip(axis: "none" | "x" | "y" | "z", coordinateMm: number) {
	if (axis === "none" || !Number.isFinite(coordinateMm)) return;
	const origin: [number, number, number] = [0, 0, 0], normal: [number, number, number] = [0, 0, 0];
	const index = { x: 0, y: 1, z: 2 }[axis]; origin[index] = coordinateMm; normal[index] = 1;
	return { origin, normal };
}

/** Bindings carry backend-resolved source occurrence indices; names are never guessed here. */
export function cadBindingFocus(source: ViewPayload, binding: CadPreprocessingBinding, request: number): SceneFocus | undefined {
	if (!binding.sourceBodyIndices?.length) return;
	const surface = geometryBodiesSurface(source.bundle, binding.sourceBodyIndices);
	return surface && domainFocus(`cad-binding:${binding.id}`, [surface], request);
}
