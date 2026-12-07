import { Value } from "typebox/value";
import { SimulationSpec, type Boundary } from "../../../spec/schema.ts";
import type { SpecChange } from "../../../agent/project-state.ts";
import type { ThermalDomainPreview } from "../../../engine/cad/thermal-domain-preview.ts";
import type { ModelReviewEdit } from "../../shared/model-operation-review.ts";

/** Geometry can be reviewed before temperatures, loading or a mesh have been chosen. */
export function reviewGeometrySpec(draft: Record<string, unknown>, file: string) {
	const mesh = draft.mesh as SimulationSpec["mesh"] | undefined;
	const cadMesh = mesh?.cadBoundaryRefinement;
	const usesPartition = !!cadMesh?.partitionMethod || !!mesh?.junctionRepairs?.length;
	const spec = {
		schemaVersion: "0.1", title: "Domain preview", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		heatSources: [], interfaces: [], boundaries: [], assumptions: [], physics: { time: { kind: "steady" },
			flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: usesPartition ? "gmsh" : "auto", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false,
			...(usesPartition && cadMesh && { cadBoundaryRefinement: cadMesh }),
			...(mesh?.junctionRepairs?.length && { junctionRepairs: mesh.junctionRepairs }) },
		outputs: { metrics: ["maxTemperature"], probes: [] }, geometry: draft.geometry, materials: draft.materials,
		...(draft.fluidDomain !== undefined && { fluidDomain: draft.fluidDomain }), ...(draft.exteriorAir !== undefined && { exteriorAir: draft.exteriorAir }),
		...(draft.interfaces !== undefined && { interfaces: draft.interfaces }), ...(draft.boundaries !== undefined && { boundaries: draft.boundaries }),
		...(draft.heatSources !== undefined && { heatSources: draft.heatSources }),
	};
	return Value.Check(SimulationSpec, spec) && spec.geometry.kind === "cad" && spec.geometry.file === file
		? spec as SimulationSpec & { geometry: Extract<SimulationSpec["geometry"], { kind: "cad" }> } : undefined;
}

const change = (path: string, value: unknown): SpecChange => ({ path, value, source: "user", rationale: "Selected in the model review." });
export function modelReviewChanges(spec: NonNullable<ReturnType<typeof reviewGeometrySpec>>, data: ThermalDomainPreview, edit: ModelReviewEdit): SpecChange[] {
	if (edit.kind === "region") {
		const region = data.regions.find(row => row.id === edit.regionId);
		const material = spec.materials[edit.material];
		if (!region || !["solid", "fluid", "ignore"].includes(edit.role) || !material || (edit.role !== "ignore" && material.kind !== edit.role))
			throw new Error("Choose a material of the selected region type from this setup.");
		const index = spec.geometry.bodies.findIndex(body => body.id === region.id);
		if (index >= 0) return [change(`/geometry/bodies/${index}/role`, edit.role), change(`/geometry/bodies/${index}/material`, edit.material)];
		const exterior = spec.exteriorAir;
		const path = spec.fluidDomain && "material" in spec.fluidDomain && spec.fluidDomain.material === region.id ? "/fluidDomain/material"
			: exterior?.material === region.id ? "/exteriorAir/material" : undefined;
		if (!path || edit.role !== "fluid") throw new Error("The extracted fluid volume requires a fluid material.");
		if (path === "/exteriorAir/material" && (material.kind !== "fluid" || material.preset !== "air")) throw new Error("The exterior air region requires an air material.");
		if (edit.material !== region.id && data.regions.some(row => row.id === edit.material)) throw new Error("A different region already uses that name.");
		return [change(path, edit.material), ...spec.interfaces.flatMap((row, i) => row.between.flatMap((id, j) => id === region.id ? [change(`/interfaces/${i}/between/${j}`, edit.material)] : []))];
	}
	const openings = data.faces.filter(row => row.role === "inlet" || row.role === "outlet");
	const first = openings.find(row => row.patchId === (edit.kind === "swap-ports" ? edit.first : edit.portId));
	const target = edit.kind === "swap-ports" ? openings.find(row => row.patchId === edit.second) : data.faces.find(row => row.id === edit.faceId);
	if (!first || !target || first.regionId !== target.regionId || first.patchId === target.patchId ||
		data.regions.find(r => r.id === first.regionId)?.kind !== "fluid") throw new Error("Choose a different opening of the same fluid region.");
	const indexOf = (patchId: string, role: string) => {
		const indices = spec.boundaries.flatMap((b: Boundary, i: number) => b.condition.kind === role && b.id === patchId ? [i] : []);
		if (indices.length !== 1) throw new Error("The displayed port has no unique boundary assignment.");
		return indices[0];
	};
	const i = indexOf(first.patchId, first.role);
	if (target.role === "inlet" || target.role === "outlet") {
		if (target.role === first.role) throw new Error("Choose opposite port roles to swap.");
		const j = indexOf(target.patchId, target.role);
		return [change(`/boundaries/${i}/where`, spec.boundaries[j].where), change(`/boundaries/${j}/where`, spec.boundaries[i].where)];
	}
	const where = target.selector;
	if (target.role !== "boundary" || !where || (where.kind !== "port" && where.kind !== "domainFace") ||
		spec.boundaries.some(b => b.id === target.patchId || (where.kind === "port" && b.where.kind === "port" && b.where.id === where.id) ||
			(where.kind === "domainFace" && b.where.kind === "domainFace" && b.where.face === where.face)))
		throw new Error("That face is not an available fluid opening.");
	return [change(`/boundaries/${i}/where`, where)];
}
