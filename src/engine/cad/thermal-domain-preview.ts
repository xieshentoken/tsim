import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { prepareJunctionGrafts } from "./junction-graft.ts";
import { preparePairedReplacement, junctionsAfterPairedReplacement } from "./paired-replacement.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { cavityBox, channelCap, enclosureFor, tetJob, type CadBody } from "./plan.ts";
import { inspectedSource, sameInspectedSource } from "./inspection-cache.ts";
import type { GeometryWorker, LayerResult, PatchRule, WorkerRunOptions } from "./worker.ts";
import type { SurfaceMeshPatch } from "./feature-envelope.ts";
import { UnsupportedError } from "../templates/blockmesh.ts";
import type { SurfaceBundle } from "../surfaces.ts";
import type { Boundary } from "../../spec/schema.ts";

export type ThermalDomainVector = [number, number, number];
export interface ThermalDomainRegion {
	id: string;
	name: string;
	kind: "solid" | "fluid";
	material: string;
	sourceBodyIndices: number[];
	volumeMm3: number;
	boundsMm: [number, number, number, number, number, number];
}
export interface ThermalDomainFace {
	id: string;
	regionId: string;
	patchId: string;
	role: "boundary" | "interface" | "inlet" | "outlet";
	areaMm2: number;
	centerMm: ThermalDomainVector;
	/** Outward unit normal at the face's native CAD sample point. */
	normal: ThermalDomainVector;
	/** Actual point on the native surface where the outward normal was evaluated. */
	normalOriginMm?: ThermalDomainVector;
	neighborRegionId?: string;
	faceTags: number[];
	/** The exact spec selector where this face has an editable owner. */
	selector?: Boundary["where"];
	portId?: string;
}
export interface ThermalDomainPreview {
	schemaVersion: 1;
	identity: { specSha256: string; geometrySha256: string; geometryFile: string };
	surfaces: SurfaceBundle;
	regions: ThermalDomainRegion[];
	faces: ThermalDomainFace[];
	interfaces: Array<{ id: string; regions: [string, string]; faceIds: string[]; areaMm2: number }>;
	warnings: string[];
	volumeMeshGenerated: false;
}
export type DomainDiagnosticMode = "early" | "full";
export interface ThermalDomainPreviewOptions extends WorkerRunOptions {
	diagnostics?: DomainDiagnosticMode;
}

interface PreviewContext {
	projectDir:string;
	file: string;
	geometryFile: string;
	bodies: CadBody[];
	source: Awaited<ReturnType<typeof inspectedSource>>;
	layer?: LayerResult;
	faceRules: PatchRule[];
	surfacePatches?: SurfaceMeshPatch[];
	worker: GeometryWorker;
	workDir: string;
}

/** Assemble native display evidence; no case generation, meshing or solver call. */
export async function buildThermalDomainPreview(spec: SimulationSpec, context: PreviewContext, opts: ThermalDomainPreviewOptions): Promise<ThermalDomainPreview> {
	const { file, bodies, source, layer } = context;
	const generated = [spec.fluidDomain && "material" in spec.fluidDomain ? spec.fluidDomain.material : undefined, spec.exteriorAir?.material].filter((id): id is string => !!id);
	if (new Set([...bodies.map(body => body.id), ...generated]).size !== bodies.length + generated.length) throw new UnsupportedError("Solid, coolant and exterior-air regions must have distinct IDs.");
	for (const id of generated) if (spec.materials[id]?.kind !== "fluid") throw new UnsupportedError(`Thermal domain '${id}' needs an assigned fluid material.`);
	if (spec.exteriorAir) {
		const air = spec.materials[spec.exteriorAir.material];
		if (air?.kind !== "fluid" || air.preset !== "air" || Object.values(spec.exteriorAir.paddingMm).some(value => !Number.isFinite(value) || value <= 0)) throw new UnsupportedError("Exterior air needs an air material and positive padding on all six sides.");
	}
	const fd = spec.fluidDomain;
	if (fd?.kind === "internalChannels" || fd?.kind === "coverPlate") {
		if (new Set(fd.ports.map(port => port.id)).size !== fd.ports.length) throw new UnsupportedError("Thermal-domain ports need unique IDs.");
		for (const port of fd.ports) {
			if (!(port.diameterMm > 0) || !Number.isFinite(port.diameterMm)) throw new UnsupportedError(`Port '${port.id}' needs a positive finite diameter.`);
			if ("normal" in port && (!(Math.hypot(...port.normal) > 0) || !port.normal.every(Number.isFinite))) throw new UnsupportedError(`Port '${port.id}' needs a nonzero finite outward normal.`);
		}
	}
	const enclosure = layer ? { box: cavityBox(layer), region: (spec.fluidDomain as { material: string }).material } : enclosureFor(spec, bodies);
	const job = tetJob(spec, bodies, enclosure, file, "", layer, true);
	if (spec.mesh.cadBoundaryRefinement?.partitionMethod || spec.mesh.junctionRepairs?.length) job.cadBoundaryRefinement = spec.mesh.cadBoundaryRefinement;
	if (spec.mesh.junctionRepairs?.length || spec.mesh.pairedReplacement) {
		const snapshot = await mkdtemp(join(context.workDir, "domain-graft-inputs-"));
		const pending = await junctionsAfterPairedReplacement(context.projectDir, spec, source.sha256, opts.signal);
		if (spec.mesh.pairedReplacement) job.pairedReplacement = await preparePairedReplacement(context.projectDir, snapshot, spec.mesh.pairedReplacement, source.sha256, opts.signal);
		if (pending.mesh.junctionRepairs?.length) job.junctionGrafts = await prepareJunctionGrafts(context.projectDir,snapshot,pending,source.sha256,opts.signal);
		if (opts.diagnostics === "full") job.ownedPatchDiagnostics = opts.diagnostics;
	}
	job.patches = [...context.faceRules, ...job.patches];
	if (context.surfacePatches?.length) job.surfacePatches = context.surfacePatches;
	// Pending boundary choices still expose their native faces with exact selectors.
	const selectors = new Map(spec.boundaries.map(boundary => [boundary.id, boundary.where]));
	const unusedPatchId = (base: string) => {
		let id = base;
		while (selectors.has(id)) id += "_pending";
		return id;
	};
	if (spec.fluidDomain?.kind === "internalChannels" || spec.fluidDomain?.kind === "coverPlate") {
		for (const port of spec.fluidDomain.ports) {
			const owned = spec.boundaries.some(boundary => boundary.where.kind === "port" && boundary.where.id === port.id);
			if (owned) continue;
			const id = unusedPatchId(`port_${port.id}`);
			selectors.set(id, { kind: "port", id: port.id });
			if (spec.fluidDomain.kind === "internalChannels") {
				const cap = channelCap(port as Extract<NonNullable<SimulationSpec["fluidDomain"]>, { kind: "internalChannels" }>["ports"][number]);
				job.patches.push({ name: id, kind: "channelPort", center: cap.center, normal: cap.normal, radius: cap.radius });
			} else {
				const p = port as Extract<NonNullable<SimulationSpec["fluidDomain"]>, { kind: "coverPlate" }>["ports"][number];
				job.patches.push({ name: id, kind: "port", port: p.id, center: [p.xMm / 1000, p.yMm / 1000], radius: p.diameterMm / 2000 });
			}
		}
	}
	if (enclosure || spec.exteriorAir) {
		for (const face of ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const) {
			if (spec.boundaries.some(boundary => boundary.where.kind === "domainFace" && boundary.where.face === face)) continue;
			const id = unusedPatchId(`domain_${face}`);
			selectors.set(id, { kind: "domainFace", face });
			job.patches.push({ name: id, kind: "domainFace", side: face });
		}
	}
	const raw = await context.worker.previewThermalDomains(job, context.workDir, opts);
	if (!sameInspectedSource(source, await inspectedSource(file, opts.signal))) throw new UnsupportedError("The STEP changed while constructing the thermal-domain preview.");
	const meta = new Map(bodies.map(body => [body.id, { kind: body.role, material: body.material }]));
	for (const material of [spec.fluidDomain && "material" in spec.fluidDomain ? spec.fluidDomain.material : undefined, spec.exteriorAir?.material]) {
		if (material) meta.set(material, { kind: "fluid", material });
	}
	const regions = raw.regions.map(region => ({ ...region, name: region.id, ...meta.get(region.id)! }));
	if (regions.some(region => !region.material || !(region.volumeMm3 > 0))) throw new Error("The thermal-domain partition returned invalid material or volume evidence.");
	const faces = raw.faces.map(face => {
		const selector = selectors.get(face.patchId);
		const condition = spec.boundaries.find(boundary => boundary.id === face.patchId)?.condition;
		return { ...face, ...(selector ? { selector } : {}), ...(selector?.kind === "port" ? { portId: selector.id } : {}),
			...(condition?.kind === "inlet" || condition?.kind === "outlet" ? { role: condition.kind } : {}) };
	});
	const patches = raw.patches.map(patch => ({ region: patch.region, regionKind: meta.get(patch.region)!.kind, patch: patch.patch,
		role: patch.neighbor ? "interface" as const : "boundary" as const, ...(patch.neighbor ? { neighbour: patch.neighbor } : {}),
		positionsMm: Float32Array.from(patch.positionsMm), triangles: Uint32Array.from(patch.triangles), temperatureC: new Float32Array(patch.positionsMm.length / 3) }));
	return { schemaVersion: 1, identity: { specSha256: createHash("sha256").update(JSON.stringify(spec)).digest("hex"), geometrySha256: source.sha256, geometryFile: context.geometryFile },
		surfaces: { time: "", twoD: false, patches, rangeC: [0, 1], preview: "geometry", previewNote: "Native thermal domains · no volume mesh", previewWarnings: raw.warnings },
		regions, faces, interfaces: raw.interfaces, warnings: [...(layer?.notes ?? []), ...raw.warnings], volumeMeshGenerated: false };
}
