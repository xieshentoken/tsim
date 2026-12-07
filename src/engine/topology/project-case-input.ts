import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeLayout, resolveHomeRoot } from "../../platform/home.ts";
import { fluidMaterialIssues, fluidMaterialProperties } from "../../spec/fluid-properties.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { parseInspectResult, type InspectResult } from "../cad/inspection-result.ts";
import { inspectionCacheKey, readInspectionCache, type InspectedSource } from "../cad/inspection-cache.ts";
import { mapBodies } from "../cad/plan.ts";
import { ProjectFeatureEvidence } from "../cad/project-feature-evidence.ts";
import { findGeometryWorker, GeometryWorker } from "../cad/worker.ts";
import type { TopologyDomainJob } from "./case-input.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const inventories = new Map<string, InspectResult>();
async function inventory(project: string, source: InspectedSource, resourceRoot: string): Promise<InspectResult> {
	const key = inspectionCacheKey(source, 9);
	if (inventories.has(key)) return inventories.get(key)!;
	let cursor = project;
	for (const part of [".thermal", "geometry", "inspect-cache.json"]) {
		cursor = join(cursor, part);
		const info = lstatSync(cursor, { throwIfNoEntry: false });
		if (!info) break;
		if (info.isSymbolicLink()) throw new Error("Symbolic links are not accepted in topology inspection evidence paths.");
	}
	const cache = readInspectionCache(join(project, ".thermal/geometry/inspect-cache.json"));
	for (const version of [9, 8]) {
		const found = cache[inspectionCacheKey(source, version)];
		if (found) {
			const parsed = parseInspectResult(found); inventories.set(key, parsed); return parsed;
		}
	}
	const home = homeLayout(resolveHomeRoot({ repoRoot: resourceRoot }));
	const worker = findGeometryWorker(home, join(resourceRoot, "src/engine/cad/worker.py"));
	if (!worker) throw new Error("This STEP needs a current read-only CAD inspection; the CAD runtime is unavailable.");
	const work = mkdtempSync(join(tmpdir(), "thermal-topology-inspect-"));
	try {
		const parsed = await worker.inspect(source.path, work);
		if (inventories.size >= 32) inventories.clear();
		inventories.set(key, parsed);
		return parsed;
	} finally { rmSync(work, { recursive: true, force: true }); }
}

export async function topologyJobFromCase(project: string, spec: SimulationSpec, source: InspectedSource, resourceRoot: string) {
	const geometry = spec.geometry, cover = spec.fluidDomain;
	if (geometry.kind !== "cad" || cover?.kind !== "coverPlate") throw new Error("A STEP coverPlate Case is required.");
	if (geometry.units !== "mm" || !geometry.unitsConfirmedByUser) throw new Error("The source STEP must have confirmed millimetre units.");
	if (spec.physics.time.kind !== "steady") throw new Error("Transient conditions are not supported by the steady 2D topology model.");
	if (spec.physics.gravity.kind !== "off" || spec.physics.radiation !== "none") throw new Error("Gravity and radiation must be off for the 2D model.");
	if (spec.physics.flowRegime === "turbulent") throw new Error("The 2D model does not reproduce the Case's turbulent closure.");
	if (spec.heatSources.length) throw new Error("Volumetric heat sources cannot be translated into a bottom surface heat patch.");
	if (spec.interfaces.some(i => i.resistance.kind !== "perfectContact")) throw new Error("Contact resistance and thin layers are not supported by this 2D model.");
	const inspected = await inventory(project, source, resourceRoot);
	if (inspected.lengthUnit !== "mm") throw new Error("The original STEP declares a non-mm or unknown length unit.");
	const mapped = mapBodies(geometry, inspected);
	if (!mapped.length || mapped.some(b => b.role !== "solid")) throw new Error("The source must contain only assigned solid plate and pin bodies.");
	const width = Math.max(...mapped.map(b => b.cad.maxMm[0])) - Math.min(...mapped.map(b => b.cad.minMm[0]));
	const depth = Math.max(...mapped.map(b => b.cad.maxMm[1])) - Math.min(...mapped.map(b => b.cad.minMm[1]));
	const nx = Math.max(1, Math.ceil(width / 0.5 - 1e-9)), ny = Math.max(1, Math.round(depth / (width / nx)));
	if (nx * ny > 30000 || Math.max(nx, ny) > 600) throw new Error(`The default 0.5 mm 2D study mesh has ${nx} × ${ny} = ${nx * ny} cells, exceeding the budget of 30,000 cells or 600 cells per axis. Controlled adaptive resolution is not available in this version. The source STEP and setup are unchanged.`);
	const k = mapped.map(b => {
		const material = spec.materials[b.material];
		if (material?.kind !== "solid" || material.conductivity.kind !== "isotropic") throw new Error("The model needs constant isotropic conductivity for every plate and pin body.");
		return material.conductivity.wPerMK;
	});
	if (new Set(k).size !== 1) throw new Error("Different plate/pin conductivities need an explicit base-versus-pin mapping, which is not supported yet.");
	const material = spec.materials[cover.material];
	if (material?.kind !== "fluid") throw new Error("The coverPlate coolant material is missing.");
	const issues = fluidMaterialIssues(material).filter(issue => issue.level === "error");
	if (issues.length) throw new Error(`Invalid coolant properties: ${issues.map(i => i.message).join("; ")}`);
	const boundaries = spec.boundaries;
	if (cover.ports.length !== 2 || new Set(cover.ports.map(p => p.id)).size !== 2) throw new Error("Exactly two distinct ports are required.");
	const ports: TopologyDomainJob["ports"] = cover.ports.map(port => {
		const matches = boundaries.filter(b => b.where.kind === "port" && b.where.id === port.id);
		if (matches.length !== 1 || !["inlet", "outlet"].includes(matches[0].condition.kind)) throw new Error(`Port '${port.id}' needs exactly one inlet or outlet condition.`);
		return { id: port.id, center: [port.xMm, port.yMm], diameter: port.diameterMm, role: matches[0].condition.kind as "inlet" | "outlet" };
	});
	if (ports.filter(p => p.role === "inlet").length !== 1) throw new Error("Exactly one inlet and one outlet are required.");
	const inlet = boundaries.find(b => b.condition.kind === "inlet")?.condition;
	if (inlet?.kind !== "inlet") throw new Error("Missing inlet conditions.");
	const props = fluidMaterialProperties(material, inlet.temperatureC);
	if (props.idealGas) throw new Error("Compressible gas cooling is not supported by the constant-density 2D liquid model.");
	if (![props.rho, props.mu, props.cp, props.k].every(v => Number.isFinite(v) && v > 0)) throw new Error("Coolant properties at the inlet must be finite and positive.");
	if (inlet.flow.kind === "velocity") throw new Error("Velocity inlet conversion requires the actual unblocked port area; use a saved volume or mass flow Case.");
	const flowLpm = inlet.flow.kind === "volumetric" ? inlet.flow.litersPerMin : inlet.flow.kgPerS / props.rho * 60000;
	const heat: TopologyDomainJob["heat"] = [];
	const evidence: string[] = [digest(JSON.stringify(inspected))];
	const warnings: string[] = [];
	// Version 1 source bindings included display copy. Retain those bytes only for hashing old studies.
	const bindingWarnings: string[] = [];
	const resolver = new ProjectFeatureEvidence(project, ".thermal/geometry", new GeometryWorker(""));
	for (const boundary of boundaries) {
		const condition = boundary.condition;
		if (boundary.where.kind === "port") {
			if (!cover.ports.some(p => p.id === (boundary.where as { id: string }).id) || !["inlet", "outlet"].includes(condition.kind)) throw new Error(`Unsupported port boundary '${boundary.id}'.`);
			continue;
		}
		if (condition.kind === "adiabatic") continue;
		if (boundary.where.kind === "bodyFace" && boundary.where.side === "zMin" && (condition.kind === "heatFlux" || condition.kind === "surfacePower")) {
			if (!mapped.some(body => body.id === (boundary.where as { body: string }).body)) throw new Error("The heated body is not assigned in this STEP.");
			if (condition.kind === "heatFlux" && condition.wPerM2 <= 0) throw new Error("Bottom heat flux must be positive.");
			heat.push({ kind: "bodyBottom", region: boundary.where.body, ...(condition.kind === "heatFlux" ? { wPerM2: condition.wPerM2 } : { powerW: condition.powerW }) });
			warnings.push("Bottom heat is resolved and conserved on the actual STEP bottom face, excluding holes. The 2D conducting base uses a rectangular envelope; 3D conduction effects from holes require independent verification." );
			bindingWarnings.push("底面热量按原 STEP 的真实底面（扣孔）解析并守恒；二维导热底板采用矩形包络，孔的三维导热影响需独立验证。");
			continue;
		}
		if (boundary.where.kind !== "cadPatch" || condition.kind !== "surfacePower")
			throw new Error(`Boundary '${boundary.id}' (${condition.kind}) needs an exact bottom CAD heating rectangle; the current 2D input cannot infer its heated area.`);
		if (!lstatSync(join(project, ".thermal/geometry/feature-evidence")).isDirectory()) throw new Error("The original CAD surface evidence directory is missing.");
		const patch = resolver.resolvePatch(boundary.where, source);
		if (!mapped.some(body => body.indices.includes(patch.plate.bodyIndex))) throw new Error("The heating patch belongs to an unassigned source body.");
		heat.push({ kind: "rectangle", xMin: patch.boundsMm.min[0], xMax: patch.boundsMm.max[0],
			yMin: patch.boundsMm.min[1], yMax: patch.boundsMm.max[1], powerW: condition.powerW });
		evidence.push(boundary.where.evidenceSha256);
	}
	if (!heat.length) throw new Error("A positive bottom surface heat source is required.");
	if (material.temperatureDependent) {
		warnings.push(`The 2D model fixes temperature-dependent properties of '${material.name}' at the inlet temperature of ${inlet.temperatureC} °C. This approximation does not replace the original 3D temperature-dependent setup.`);
		bindingWarnings.push(`二维模型将 '${material.name}' 的温变物性固定在入口 ${inlet.temperatureC} °C；此近似不替代原三维温变工况。`);
	}
	if (spec.physics.flowRegime === "auto") {
		warnings.push("The 2D model uses laminar depth-averaged flow; it does not reproduce the source Case's automatic turbulence closure.");
		bindingWarnings.push("二维模型使用层流深度平均流动；不会复现原 Case 的自动湍流闭合。");
	}
	const outline = cover.outline;
	const job: TopologyDomainJob = { file: source.path, bodies: mapped.flatMap(b => b.indices.map(index => ({ index, region: b.id }))),
		fluidRegion: cover.material, outline: outline.kind === "auto" ? { kind: "auto", margin: outline.marginMm / 1000 }
			: { kind: "rectangle", min: [outline.xMinMm / 1000, outline.yMinMm / 1000], max: [outline.xMaxMm / 1000, outline.yMaxMm / 1000] },
		ports, heat, kBase: k[0], kRib: k[0], flowLpm, inletC: inlet.temperatureC,
		fluid: { density: props.rho, viscosity: props.mu, cp: props.cp, conductivity: props.k } };
	return { job, evidence, warnings, bindingWarnings, bindingSummary: [
		`源 Case：${spec.title}；STEP：${geometry.file}。`,
		`${heat.map(h => h.kind === "bodyBottom" && h.wPerM2 !== undefined ? `${h.wPerM2} W/m²（原 STEP 底面扣孔，总功率运行时实测）` : `${h.powerW} W`).join(" + ")}；${flowLpm} L/min；入口 ${inlet.temperatureC} °C；固体 k = ${k[0]} W/(m·K)。`,
		`冷却液：${material.name}；入口物性 ρ ${props.rho} kg/m³，μ ${props.mu} Pa·s，cp ${props.cp} J/(kg·K)，k ${props.k} W/(m·K)。`,
	], summary: [
		`Source Case: ${spec.title}; STEP: ${geometry.file}.`,
		`${heat.map(h => h.kind === "bodyBottom" && h.wPerM2 !== undefined ? `${h.wPerM2} W/m² (actual STEP bottom excluding holes; total power measured at runtime)` : `${h.powerW} W`).join(" + ")}; ${flowLpm} L/min; inlet ${inlet.temperatureC} °C; solid k = ${k[0]} W/(m·K).`,
		`Coolant: ${material.name}; inlet properties: ρ ${props.rho} kg/m³, μ ${props.mu} Pa·s, cp ${props.cp} J/(kg·K), k ${props.k} W/(m·K).`,
	] };
}
