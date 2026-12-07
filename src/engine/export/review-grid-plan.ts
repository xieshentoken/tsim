import { join } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { StrictMeshQuality } from "../foam/mesh-quality.ts";
import { readBoundary } from "../foam/mesh-interfaces.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { patchTypeFor } from "../templates/patches.ts";
import type { MeshPlan, RegionPlan } from "../templates/blockmesh.ts";

export interface ReviewGridRegion { name: string; bodyId?: string; kind: "solid" | "fluid"; cells: number; }

/** Build the Case writer's plan from actual frozen native boundaries, never CAD adjacency guesses. */
export async function reviewGridPlan(caseDir: string, regions: ReviewGridRegion[], quality: StrictMeshQuality, spec: SimulationSpec, signal?: AbortSignal) {
	if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step") throw new Error("A review-grid validation Case requires the original STEP assignments.");
	const geometry = spec.geometry;
	const planRegions: RegionPlan[] = [];
	const boundaries = new Map<string, ReturnType<typeof readBoundary>>();
	const boundaryFiles = new Map<string, string>();
	const patchTypeChanges: Array<{ region: string; patch: string; from: string; to: string }> = [];
	for (const row of regions) {
		const checked = quality.regions.find(region => region.name === row.name);
		if (!checked || checked.status !== "passed" || checked.cells !== row.cells) throw new Error(`Strict native cells do not match ${row.name}.`);
		const body = geometry.bodies.find(body => body.id === (row.bodyId ?? row.name));
		const fluid = spec.fluidDomain && "material" in spec.fluidDomain ? spec.fluidDomain.material : undefined;
		const material = body?.material ?? (row.kind === "fluid" && row.name === fluid ? fluid : undefined);
		if (!material || spec.materials[material]?.kind !== row.kind || (body && (body.id !== row.name || body.role !== row.kind))) {
			throw new Error(`Native region ${row.name} no longer matches the declared material/body assignment.`);
		}
		const text = await readNativeMeshFile(join(caseDir, "constant", row.name, "polyMesh/boundary"), 2 * 1024 * 1024, signal);
		const patches = readBoundary(text.toString("utf8"));
		boundaries.set(row.name, patches);
		boundaryFiles.set(row.name, text.toString("utf8"));
		planRegions.push({ name: row.name, kind: row.kind, material, cells: row.cells, patches: [] });
	}
	for (const body of geometry.bodies.filter(body => body.role !== "ignore")) {
		if (!planRegions.some(region => region.name === body.id && region.kind === body.role)) throw new Error(`Declared body ${body.id} is absent from the native mesh.`);
	}
	const interfaces: Array<[string, string]> = [];
	const patchTypes: MeshPlan["patchTypes"] = {};
	const exterior: Array<{ region: string; patch: string; faces: number; condition: unknown }> = [];
	for (const region of planRegions) {
		for (const patch of boundaries.get(region.name)!.values()) {
			if (patch.sampleRegion) {
				const reverse = boundaries.get(patch.sampleRegion)?.get(patch.samplePatch ?? "");
				const namedPair = patch.name === `${region.name}_to_${patch.sampleRegion}` && patch.samplePatch === `${patch.sampleRegion}_to_${region.name}`;
				const reciprocal = reverse?.sampleRegion === region.name && reverse.samplePatch === patch.name && reverse.count === patch.count;
				const nearestWalls = patch.type === "mappedWall" && reverse?.type === "mappedWall" && patch.sampleMode === "nearestPatchFace" && reverse.sampleMode === "nearestPatchFace";
				if (!namedPair || !reciprocal || !nearestWalls || patch.count < 1) {
					throw new Error(`Native interface ${region.name}/${patch.name} is not a reciprocal named mappedWall pair.`);
				}
				if (region.name.localeCompare(patch.sampleRegion) < 0) interfaces.push([region.name, patch.sampleRegion]);
				continue;
			}
			if (!["wall", "patch", "symmetry", "empty"].includes(patch.type ?? "")) throw new Error(`Unsupported native exterior patch type on ${region.name}/${patch.name}.`);
			const boundary = spec.boundaries.find(boundary => boundary.id === patch.name);
			const expectedType = patchTypeFor(boundary?.condition);
			if (expectedType !== patch.type) {
				if (!["wall", "patch"].includes(patch.type!) || !["wall", "patch"].includes(expectedType)) throw new Error(`Boundary ${patch.name} needs an incompatible native constraint type.`);
				const escaped = patch.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				const pattern = new RegExp(`(\\b${escaped}\\s*\\{)([^{}]*)(\\})`, "g");
				let changed = 0;
				const text = boundaryFiles.get(region.name)!.replace(pattern, (whole, start, body, end) => {
					if ([...body.matchAll(/\btype\s+[^;]+;/g)].length !== 1) throw new Error(`Native boundary ${patch.name} has an ambiguous type.`);
					changed++;
					return start + body.replace(/\btype\s+[^;]+;/, `type ${expectedType};`) + end;
				});
				if (changed !== 1) throw new Error(`Could not adapt native boundary ${patch.name} to the declared thermal condition.`);
				boundaryFiles.set(region.name, text);
				patchTypeChanges.push({ region: region.name, patch: patch.name, from: patch.type!, to: expectedType });
			}
			region.patches.push(patch.name);
			patchTypes[patch.name] = expectedType;
			exterior.push({ region: region.name, patch: patch.name, faces: patch.count, condition: boundary?.condition ?? { kind: "adiabatic-default" } });
		}
	}
	for (const boundary of spec.boundaries) {
		if (!exterior.some(patch => patch.patch === boundary.id && patch.faces > 0)) throw new Error(`Declared boundary ${boundary.id} has no native exterior faces.`);
	}
	for (const entry of spec.interfaces) {
		if (!interfaces.some(pair => pair.includes(entry.between[0]) && pair.includes(entry.between[1]))) throw new Error(`Declared thermal interface ${entry.between.join(" / ")} has no native mapped pair.`);
	}
	// This is a frozen derivative of the native blockMesh/refineHexMesh route.
	// No mesh generator is run, and no blockMeshDict is emitted or packaged.
	const plan: MeshPlan = { mesher: "blockMesh", regions: planRegions, interfaces, patchTypes,
		cells: planRegions.reduce((sum, region) => sum + region.cells, 0), notes: ["Frozen native Cartesian review grid. Mesher execution and formal mesh/contact adoption are excluded."] };
	const solidNames = new Set(planRegions.filter(region => region.kind === "solid").map(region => region.name));
	const solidPairs = interfaces.filter(pair => pair.every(name => solidNames.has(name)));
	const assumedIdeal = solidPairs.filter(pair => !spec.interfaces.some(entry => pair.includes(entry.between[0]) && pair.includes(entry.between[1])));
	return { plan, exterior, solidPairs, assumedIdeal, boundaryFiles, patchTypeChanges };
}
