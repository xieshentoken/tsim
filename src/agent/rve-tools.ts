/**
 * rve_study: the effective conductivity of a particle-filled material (a TIM, a filled epoxy, a
 * potting compound) from a generated microstructure. It builds the RVE (rve.ts, worker rve), runs
 * one conduction case per load direction in the background (an adaptive study: after each run its
 * k is computed from the heat through the RVE and the interior temperature gradient), compares
 * each k with the Wiener and Hashin–Shtrikman bounds, and can save the result to the user's
 * material library. The project's setup is not touched.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StudyRunner } from "../engine/study.ts";
import type { SimulationEngine } from "../engine/types.ts";
import { rveDirectionSpec, rveHeat, rveInteriorConductivity, rveMaterial, rvePlanes, rveScatter, rveText, type Axis, type RveInfo } from "../engine/rve.ts";
import type { SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import { materialId, type UserLibrary } from "../spec/user-library.ts";
import { LIBRARY } from "../spec/library.ts";
import type { ProjectState } from "./project-state.ts";
import type { AppUi } from "../engine/types.ts";

export function rveSpec(file: string, matrixCad: string, matrix: SolidMaterial, filler: SolidMaterial, resolution: "coarse" | "medium" | "fine", interfaceConductanceWPerM2K?: number): SimulationSpec {
	if (interfaceConductanceWPerM2K !== undefined && !(interfaceConductanceWPerM2K > 0 && Number.isFinite(interfaceConductanceWPerM2K) && Number.isFinite(1 / interfaceConductanceWPerM2K)))
		throw new Error("Particle–matrix conductance must give a positive, finite area-specific resistance.");
	return {
		schemaVersion: "0.1",
		title: `RVE ${file.replace(/^cad\//, "").replace(/\.step$/, "")}`,
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "matrix", cadName: matrixCad, role: "solid", material: "matrix" }, { id: "filler", cadName: "*", role: "solid", material: "filler" }] },
		materials: { matrix, filler },
		heatSources: [],
		boundaries: [],
		interfaces: interfaceConductanceWPerM2K ? [{ between: ["matrix", "filler"], resistance: { kind: "contactResistance", m2KPerW: 1 / interfaceConductanceWPerM2K } }] : [],
		physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "gmsh", resolution, maxCells: 3_000_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [],
	} as unknown as SimulationSpec;
}

/** The planner of an RVE study: the next load direction, after computing the last one's k. */
export function rvePlanner(engine: SimulationEngine, info: RveInfo, base: SimulationSpec, fillerOnFaces: Record<string, boolean>) {
	return async (study: { variants: Array<{ verified?: boolean; runId?: string; changes: Array<{ path: string; value: unknown }> }>; rve?: RveInfo }) => {
		const done = study.variants.filter((v) => v.verified && v.runId);
		for (const v of done) {
			const axis = v.changes.find((c) => c.path === "/title")?.value as string | undefined;
			const a = (axis?.split(" - ").at(-1) ?? "") as Axis;
			if (!a || info.results.some((r) => r.runId === v.runId)) continue;
			const heat = rveHeat({ matrix: engine.heatFlows!(v.runId!, "matrix"), filler: engine.heatFlows!(v.runId!, "filler") });
			const readings = await engine.readSensors!(v.runId!, rvePlanes(a, info.sizeMm));
			info.results.push({ axis: a, runId: v.runId!, heatW: heat, kWPerMK: rveInteriorConductivity(heat, info.sizeMm, readings).kWPerMK });
		}
		if (study.rve) study.rve.results = info.results;
		const next = info.directions.find((a) => !study.variants.some((v) => (v.changes.find((c) => c.path === "/title")?.value as string | undefined)?.endsWith(` - ${a}`)));
		if (!next) {
			info.ended = "All directions solved.";
			return undefined;
		}
		const spec = rveDirectionSpec(base, next, info.deltaTK, fillerOnFaces);
		return { label: `load along ${next}`, changes: [{ path: "/title", value: spec.title }, { path: "/boundaries", value: spec.boundaries }], reason: `Conduction along ${next}.` };
	};
}

export function rveTools(deps: { engine: SimulationEngine; state: ProjectState; ui: AppUi; studies?: StudyRunner; materials?: UserLibrary }) {
	const { engine, ui, studies, materials } = deps;
	const material = (id: string): SolidMaterial => {
		const m = materials?.resolve(id)?.material ?? LIBRARY.find((e) => e.id === id)?.material;
		if (!m || m.kind !== "solid") throw new Error(`'${id}' is not a solid in the libraries (lookup_material).`);
		if (m.conductivity.kind !== "isotropic") throw new Error(`'${id}' must have an isotropic conductivity for the two-phase bounds.`);
		return structuredClone(m);
	};
	return [
		defineTool({
			name: "rve_study",
			label: "Effective conductivity (RVE)",
			description: [
				"Effective thermal conductivity of a particle-filled material from a generated microstructure: a cube of matrix with spherical filler particles at a volume fraction, solved along x, y and z with a temperature difference across the cube; k from the heat through it and the interior temperature gradient.",
				"Each k is checked against the Wiener and Hashin–Shtrikman bounds (and compared with Maxwell–Garnett). Runs in the background (study_status); saveAs puts the result into the user's material library (source: the RVE runs). The setup is not changed.",
				"Materials by id from lookup_material or the user's library (isotropic). The RVE should be several particle diameters wide (default 4): a larger one averages better and takes longer.",
			].join(" "),
			parameters: Type.Object({
				matrix: Type.String({ description: "Matrix material id, e.g. an epoxy or silicone from the user's library" }),
				filler: Type.String({ description: "Filler material id, e.g. alumina, boron nitride (isotropic)" }),
				volumeFraction: Type.Number({ exclusiveMinimum: 0, maximum: 0.35, description: "Filler volume fraction (random packing of equal spheres reaches about 0.35 here)" }),
				particleDiameterMm: Type.Number({ exclusiveMinimum: 0 }),
				sizeInDiameters: Type.Optional(Type.Number({ minimum: 3, maximum: 8, description: "Cube edge in particle diameters, default 4" })),
				resolution: Type.Optional(Type.Enum(["coarse", "medium", "fine"])),
				seed: Type.Optional(Type.Integer({ minimum: 1, description: "Random placement; another seed gives another realisation" })),
				saveAs: Type.Optional(Type.String({ description: "Name for the user's material library, e.g. 'Epoxy + 20 % alumina (RVE)'" })),
				interfaceConductanceWPerM2K: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Particle–matrix interface conductance (e.g. diamond–copper 1e7–1e8 W/(m²·K)); default perfect contact. spreader_material_law fits its law to such runs." })),
			}),
			async execute(_id, input, signal) {
				if (!studies) throw new Error("RVE studies need OpenFOAM installed in this app's runtime folder.");
				if (!engine.generateRve || !engine.heatFlows || !engine.readSensors) throw new Error("This engine cannot run RVE studies.");
				const m = material(input.matrix);
				const f = material(input.filler);
				const d = input.particleDiameterMm;
				const sizeMm = Number(((input.sizeInDiameters ?? 4) * d).toPrecision(6));
				const name = `rve-${input.matrix}-${input.filler}-${Math.round(100 * input.volumeFraction)}pct-${input.seed ?? 1}`.replace(/[^A-Za-z0-9_-]/g, "_");
				const g = await engine.generateRve(name, { sizeMm, radiusMm: d / 2, volumeFraction: input.volumeFraction, seed: input.seed ?? 1 }, { signal });
				const inspected = await engine.inspectGeometry(g.file, { signal });
				const matrixCad = [...inspected.bodies].sort((a, b) => b.volumeMm3 - a.volumeMm3)[0].cadName;
				const base = rveSpec(g.file, matrixCad, m, f, input.resolution ?? "coarse", input.interfaceConductanceWPerM2K);
				const estimate = await engine.estimateResources(rveDirectionSpec(base, "x", 1));
				if (!estimate.fitsBudget) throw new Error(`The RVE needs about ${estimate.cells} cells, beyond this computer's budget; use a coarser resolution or a smaller cube.`);
				const info: RveInfo = { file: g.file, sizeMm, diameterMm: d, volumeFraction: g.volumeFraction, particles: g.particles, deltaTK: 1, directions: ["x", "y", "z"], matrix: m.name, filler: f.name, kMatrix: (m.conductivity as { wPerMK: number }).wPerMK, kFiller: (f.conductivity as { wPerMK: number }).wPerMK, ...(input.interfaceConductanceWPerM2K ? { interfaceConductanceWPerM2K: input.interfaceConductanceWPerM2K } : {}), results: [] };
				const minutes = estimate.runtimeMinutes.map((x) => Math.round(3 * x));
				const decision = await ui.reviewSpec(rveDirectionSpec(base, "x", 1), `RVE study: ${m.name} with ${g.particles} ${f.name} particles of ${d} mm (${(100 * g.volumeFraction).toFixed(1)} vol%${g.complete ? "" : `, ${(100 * input.volumeFraction).toFixed(1)} % requested: random placement could not fit more`}) in a ${sizeMm} mm cube; three runs (x, y, z) of about ${estimate.cells.toLocaleString("en")} cells, ${minutes[0]}–${minutes[1]} min in all.${input.saveAs ? ` The result goes into your library as '${input.saveAs}'.` : ""}`);
				if (!decision.confirmed) return { content: [{ type: "text" as const, text: `The user asked for changes: ${decision.feedback}` }], details: undefined };
				const study = studies.startAdaptive(`RVE: ${m.name} + ${(100 * g.volumeFraction).toFixed(1)} % ${f.name}`, base, async (s) => {
					const next = await rvePlanner(engine, info, base, g.fillerOnFaces ?? {})(s as never);
					if (!next && input.saveAs && materials && info.results.length) {
						const mat = rveMaterial(info, m, f, input.saveAs, info.results[0].runId);
						materials.save({ id: materialId(input.saveAs), names: [input.saveAs], material: mat, provenance: { method: `RVE study ${s.id}: ${g.particles} spheres of ${d} mm at ${(100 * info.volumeFraction).toFixed(1)} vol% in ${m.name}, k from the interior gradient along ${info.results.map((r) => r.axis).join(", ")} (${info.results.map((r) => r.kWPerMK.toPrecision(4)).join(", ")} W/(m·K); scatter ${(100 * rveScatter(info)).toFixed(1)} %, the RVE's sampling uncertainty)`, composition: `${(100 * info.volumeFraction).toFixed(1)} vol% ${f.name} in ${m.name}` } } as never, true);
					}
					return next;
				}, { rve: info });
				return { content: [{ type: "text" as const, text: `${rveText(info, info.kMatrix, info.kFiller).slice(0, 2).join("\n")}\nStudy ${study.id} runs the three directions in the background; study_status shows each k against the bounds.` }], details: { studyId: study.id, file: g.file } };
			},
		}),
	];
}
