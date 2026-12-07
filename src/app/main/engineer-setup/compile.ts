/** Local GUI values -> the existing solver contract. No file I/O, mesh or solver here. */
import { Value } from "typebox/value";
import { SolidMaterial, type SimulationSpec } from "../../../spec/schema.ts";
import type { GeometryReport } from "../../../engine/types.ts";
import type { EngineerAssignment, EngineerSetupInput } from "../../shared/engineer-setup.ts";

export function inventory(report: GeometryReport): EngineerAssignment[] {
	return report.bodies.map((body, index) => ({ cadName: body.cadName, id: `part${index + 1}`, status: "missing" }));
}

export function inputProblems(report: GeometryReport | undefined, input: EngineerSetupInput): string[] {
	const issues: string[] = [];
	if (!report) return ["Run the read-only STEP inspection before assigning materials."];
	if (!input || !Array.isArray(input.assignments) || !input.settings) return ["Fill in the component materials and operating conditions."];
	const { settings: s, assignments } = input;
	if (report.bodyCount !== report.bodies.length) issues.push("The complete component inventory is unavailable; inspect all instances before confirming.");
	const names = new Set(report.bodies.map(b => b.cadName));
	if (assignments.length !== names.size || new Set(assignments.map(a => a.cadName)).size !== names.size || assignments.some(a => !names.has(a.cadName))) issues.push("Every inspected component must appear exactly once in the material review.");
	if (new Set(assignments.map(a => a.id)).size !== assignments.length || assignments.some(a => !/^[a-z][a-zA-Z0-9_]*$/.test(a.id))) issues.push("Component IDs must be distinct simple identifiers.");
	for (const a of assignments) {
		if (a.status === "missing") issues.push(`${a.cadName}: select a material or explicitly ignore this component.`);
		else if (a.status !== "assigned" && a.status !== "ignored") issues.push(`${a.cadName}: invalid material review status.`);
		else if (a.status === "assigned" && !Value.Check(SolidMaterial, a.material)) issues.push(`${a.cadName}: supply valid conductivity (W/(m·K)), density (kg/m³), heat capacity (J/(kg·K)) and material source.`);
		if (a.stationaryAir && a.status !== "assigned") issues.push(`${a.cadName}: the stationary air region needs material properties.`);
	}
	const active = assignments.filter(a => a.status === "assigned");
	if (!active.length) issues.push("At least one component must conduct heat.");
	if (!["conduction", "stationaryAir"].includes(s.mode)) issues.push("Select the thermal analysis mode.");
	if (!["m", "mm", "um", "in"].includes(s.units) || !s.unitsConfirmed) issues.push("Confirm the STEP length unit using the inspected dimensions.");
	if (s.mode === "stationaryAir" && (!s.gasConfirmed || !active.some(a => a.stationaryAir))) issues.push("Stationary air requires an explicit air body, its k/ρ/cp and confirmation that convection and radiation are excluded.");
	if (s.mode === "conduction" && active.some(a => a.stationaryAir)) issues.push("Select Stationary air — conduction only to include a marked air body.");
	if (!active.some(a => a.id === s.heatBody)) issues.push("Select a heat input component.");
	if (!active.some(a => a.id === s.sinkBody)) issues.push("Select an outer heat sink component.");
	const sides = ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"];
	if (!sides.includes(s.heatSide) || !sides.includes(s.sinkSide)) issues.push("Select the heat input and sink faces.");
	if (!["heatFlux", "surfacePower"].includes(s.heatKind) || !Number.isFinite(s.heatValue) || s.heatValue <= 0) issues.push("Supply a positive heat flux (W/m²) or surface power (W).");
	if (!Number.isFinite(s.sinkTemperatureC) || s.sinkTemperatureC <= -273.15) issues.push("Supply the sink temperature in °C above absolute zero.");
	if (!s.boundariesConfirmed) issues.push("Confirm that the selected heat input and sink are exterior faces and the remaining exterior is adiabatic.");
	if (s.heatBody === s.sinkBody && s.heatSide === s.sinkSide) issues.push("Heat input and fixed temperature must use different faces.");
	// Directional selection is supported for box-like parts. Curved/oblique faces use the existing face-group workflow.
	for (const id of [s.heatBody, s.sinkBody]) {
		const a = active.find(a => a.id === id), b = report.bodies.find(b => b.cadName === a?.cadName);
		if (b && !b.boxShaped) issues.push(`${b.cadName}: directional face selection needs a box-like component; use the existing measured face-group setup for curved faces.`);
	}
	return [...new Set(issues)];
}

export function compileEngineerSetup(base: Record<string, unknown>, file: string, report: GeometryReport, input: EngineerSetupInput): SimulationSpec {
	const issues = inputProblems(report, input);
	if (issues.length) throw new Error(issues.join("\n"));
	const { assignments, settings: s } = input;
	const materials: SimulationSpec["materials"] = {};
	const bodies = assignments.map(a => {
		const materialId = `material_${a.id}`;
		if (a.status === "assigned") {
			const material = structuredClone(a.material!);
			if (a.registry) material.source = { kind: "library", libraryId: `registry:${a.registry.ref}#sha256=${a.registry.hash}` };
			materials[materialId] = material;
		}
		return { id: a.id, cadName: a.cadName, role: a.status === "ignored" ? "ignore" as const : "solid" as const, material: materialId };
	});
	// Ignore entries still require a syntactically valid material ID in the legacy contract.
	const firstMaterial = Object.keys(materials)[0]!;
	for (const b of bodies) if (b.role === "ignore") b.material = firstMaterial;
	return {
		schemaVersion: "0.1", title: "Reviewed STEP conduction analysis", scale: "device",
		runtime: base.runtime as SimulationSpec["runtime"],
		geometry: { kind: "cad", file, format: "step", units: s.units, unitsConfirmedByUser: true, bodies },
		materials, heatSources: [], interfaces: [],
		boundaries: [
			{ id: "heatInput", where: { kind: "bodyFace", body: s.heatBody, side: s.heatSide }, condition: s.heatKind === "heatFlux" ? { kind: "heatFlux", wPerM2: s.heatValue } : { kind: "surfacePower", powerW: s.heatValue } },
			{ id: "outerSink", where: { kind: "bodyFace", body: s.sinkBody, side: s.sinkSide }, condition: { kind: "fixedTemperature", temperatureC: s.sinkTemperatureC } },
		],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: s.sinkTemperatureC },
		mesh: base.mesh as SimulationSpec["mesh"] ?? { mesher: "auto", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature", "averageTemperature"], probes: [] }, execution: base.execution as SimulationSpec["execution"] ?? { cores: 1 },
		assumptions: [
			{ path: "/boundaries", source: "user", rationale: "GUI confirmation: selected exterior heat input and fixed-temperature sink; all other exterior faces adiabatic. Interfaces use perfect thermal contact." },
			...(s.mode === "stationaryAir" ? [{ path: "/geometry/bodies", source: "user" as const, rationale: `Explicit air regions ${assignments.filter(a => a.stationaryAir).map(a => a.cadName).join(", ")} represented as temperature-only conductive regions with the confirmed k, density and heat capacity. No velocity, buoyancy, convection or radiation is solved.` }] : []),
		],
	};
}
