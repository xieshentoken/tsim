import { fluidDensityBounds } from "../../spec/fluid-properties.ts";
import { assertFaceContacts } from "../../spec/face-contact.ts";
/**
 * Spec → complete ESI OpenFOAM case for chtMultiRegionSimpleFoam (steady CHT).
 *
 * Pure function: returns file contents keyed by path, plus the mesh plan and
 * the list of monitors so later steps know where to find results.
 *
 * Fields are written to 0.orig/<region>/; the mesh step copies them to 0/
 * after splitMeshRegions, so splitting can never overwrite them.
 */
import { dictionary, foamFile, num, type FoamDict } from "../foam/dict.ts";
import type { Condition, FluidMaterial, SimulationSpec, SolidMaterial } from "../../spec/schema.ts";
import { meshPlan, UnsupportedError, type MeshPlan, type RegionPlan } from "./blockmesh.ts";
import { patchCondition, type PatchType } from "./patches.ts";
import { fluidProps, fluidThermo, solidThermo } from "./materials.ts";
import { bodyAxis, isAnisotropic, principalAxes } from "../../spec/anisotropy.ts";
import type { InletTurbulence } from "../regime.ts";
import { assertBodyHeatSources, surfacePowerEvidence } from "../surface-power.ts";
import { applySteadyChtEnthalpyProfile, STEADY_CHT_ENTHALPY_DESCRIPTION, STEADY_CHT_ENTHALPY_PROFILE, type SteadyChtNumericalProfile } from "../steady-cht-profile.ts";

export interface BuildOptions {
	numericalProfile?: SteadyChtNumericalProfile;
	/** Solve the fluids with k-ω SST; `inlet` sizes the incoming turbulence (else from the spec, or defaults). */
	turbulence?: { inlet?: InletTurbulence };
	/** Retain double-precision OpenFOAM mesh coordinates in a strict STEP case. */
	strictMesh?: boolean;
}

/** Incoming turbulence: k from the intensity, ω from k and the length scale (Cμ = 0.09). */
function inletTurbulence(spec: SimulationSpec, given?: InletTurbulence) {
	const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")?.condition;
	const velocity = given?.velocity ?? (inlet?.kind === "inlet" && inlet.flow.kind === "velocity" ? inlet.flow.mPerS : 0.1);
	const lengthScale = given?.lengthScale ?? 0.005;
	const intensity = (inlet?.kind === "inlet" ? inlet.turbulenceIntensity : undefined) ?? 0.05;
	const k = Math.max(1e-10, 1.5 * (intensity * velocity) ** 2);
	const omega = Math.sqrt(k) / (0.09 ** 0.25 * lengthScale);
	return { velocity, lengthScale, intensity, k, omega };
}

export const P0 = 101325;
export const K = (c: number) => c + 273.15;

export interface Monitors {
	/** Solver residuals; `fields` limits them (radiating gases: the 36 intensities would make rows of uneven length). */
	residuals: Array<{ name: string; region: string; fields?: string[] }>;
	/** Area-averaged field on a patch. */
	patchAverage: Array<{ name: string; region: string; patch: string; field: "T" | "p" }>;
	/** Mass-flow-weighted temperature (<name>_T), kinetic energy (<name>_K) and mass flow (<name>_mdot) through a patch. */
	bulk: Array<{ name: string; region: string; patch: string }>;
	wallHeatFlux: Array<{ name: string; region: string; patches: string[] }>;
	/** Distance of the first cell from walls in wall units, per wall patch (turbulent fluids only). */
	yPlus?: Array<{ name: string; region: string }>;
	/** Net radiative flux integrated over a gas's interface with a solid (radiating cases). */
	radiation?: Array<{ name: string; region: string; patch: string; solid: string }>;
	/** Hottest and coldest face temperature on a heated patch (<name>_max, <name>_min). */
	patchExtremes?: Array<{ name: string; region: string; patch: string }>;
	minMax: Array<{ name: string; region: string; everyIteration?: boolean }>;
	volumeAverage: Array<{ name: string; region: string }>;
	volumeIntegral?: Array<{ name: string; region: string }>;
	/** Temperature at the spec's probes, in every region (a point outside a region reads "Not Found"). */
	probes?: Array<{ name: string; region: string; pointsM: Array<[number, number, number]> }>;
}

export interface CaseBuild {
	files: Record<string, string>;
	plan: MeshPlan;
	monitors: Monitors;
	maxIterations: number;
	/** Plain-language notes per file, shown in guided mode. */
	notes: Record<string, string[]>;
}

/** `plan` is required for CAD geometry, whose mesh plan comes from the geometry worker. */
export function buildCase(spec: SimulationSpec, plan: MeshPlan = meshPlan(spec), opts: BuildOptions = {}): CaseBuild {
	checkSupported(spec);
	assertFaceContacts(spec);
	const faceContacts = spec.interfaces.filter(i => i.resistance.kind === "faceContactResistance");
	for (const entry of faceContacts) {
		if (!plan.interfaces.some(([a, b]) => entry.between.includes(a) && entry.between.includes(b)) ||
			entry.between.some(id => !plan.regions.some(r => r.name === id && r.kind === "solid")))
			throw new UnsupportedError(`Face contact interface ${entry.between.join(" ↔ ")} is absent from the solid mesh plan.`);
	}
	if (opts.numericalProfile && (opts.numericalProfile !== STEADY_CHT_ENTHALPY_PROFILE || spec.physics.time.kind !== "steady" || !plan.regions.some(r => r.kind === "fluid"))) throw new UnsupportedError("The confirmed enthalpy profile requires steady CHT with a fluid region.");
	assertBodyHeatSources(spec);
	const surfaceLoads = surfacePowerEvidence(spec, plan);
	// Without the engine's regime check (scripts, tests), 'turbulent' in the spec still selects SST.
	const turbulence = opts.turbulence ?? (spec.physics.flowRegime === "turbulent" ? {} : undefined);
	const turb = turbulence ? inletTurbulence(spec, turbulence.inlet) : undefined;
	const files: Record<string, string> = {};
	const notes: Record<string, string[]> = {};
	if (surfaceLoads.length) {
		files["surface-power.json"] = JSON.stringify(surfaceLoads, null, 2) + "\n";
		notes["surface-power.json"] = surfaceLoads.map(load => `Surface '${load.boundaryId}' on ${load.region}/${load.patch}: ${load.powerW} W total. ` +
			(load.areaM2 === undefined ? "Area and flux await the resolved mesh; OpenFOAM distributes the total power over the actual patch area." : `Area ${load.areaM2} m² (${load.areaSource}), uniform flux ${load.fluxWPerM2} W/m².`));
	}
	const conditionOf = (patch: string) => patchCondition(spec, patch);

	const solids = plan.regions.filter((r) => r.kind === "solid");
	const fluids = plan.regions.filter((r) => r.kind === "fluid");
	const transient = spec.physics.time.kind === "transient";
	// Lid stack: parts that conduct far better than their surroundings shed heat, solved region by
	// region, at the interface conductance per iteration (0.004 K per iteration on a 1 W lid at
	// h = 10: tens of thousands of iterations). ESI's implicit coupling solves the solids' energy in
	// one matrix instead. It couples enthalpy, so it needs one specific heat on both sides of every
	// interface (with different ones it oscillated and diverged, or lost 30 % of the heat); in a
	// steady run a solid's specific heat has no effect, so the solids share one (the fluid's).
	// Transient: explicit coupling, since the implicit one needs the same Cp in every solid, and Cp matters in time.
	const implicit = spec.geometry.kind === "lidStack" && !transient;
	const fluidCp = fluids.length > 0 ? fluidProps(spec.materials[fluids[0].material] as FluidMaterial, spec.physics.initialTemperatureC).cp : 1000;
	// Thermal radiation through the gas regions (fvDOM): the parts and the walls exchange heat.
	const radiating = new Set(spec.physics.radiation === "fvDOM" ? fluids.filter((r) => fluidProps(spec.materials[r.material] as FluidMaterial).idealGas).map((r) => r.name) : []);
	if (implicit && fluids.length > 1) throw new UnsupportedError("Implicit coupling takes one fluid region.");

	if (plan.blockMeshDict) {
		files["system/blockMeshDict"] = plan.blockMeshDict;
		notes["system/blockMeshDict"] = [
			"Builds the mesh from blocks in millimetres (scale 0.001 converts to metres).",
			"Each block belongs to a cell zone named after its body; splitMeshRegions turns the zones into separate regions.",
		];
	}

	files["constant/regionProperties"] = dictionary("constant", "regionProperties", {
		regions: ["fluid", `(${fluids.map((r) => r.name).join(" ")})`, "solid", `(${solids.map((r) => r.name).join(" ")})`],
	});
	notes["constant/regionProperties"] = ["Lists which regions are fluids and which are solids."];

	for (const r of plan.regions) {
		const mat = spec.materials[r.material];
		const interfaces = interfacePatches(plan, r.name).map((p) => ({
			...p,
			layers: contactLayers(spec, r.name, p.neighbour),
			faceContact: faceContacts.some(i => i.between.includes(r.name) && i.between.includes(p.neighbour)),
			// Only between solids: there the conductance is high. Air–solid interfaces converge well
			// explicitly, and carry radiation, which the implicit coupling mishandles (it added the
			// radiative loss to the solid: runaway; or dropped it: 77 % more heat at the walls than in).
			implicit: implicit && r.kind === "solid" && plan.regions.find((x) => x.name === p.neighbour)?.kind === "solid",
			qr: radiating.has(r.name) ? ("own" as const) : radiating.has(p.neighbour) ? ("neighbour" as const) : undefined,
		}));

		if (r.kind === "solid") {
			const m = mat as SolidMaterial;
			const axis = bodyAxis(spec, r.name);
			const principal = principalAxes(m.conductivity, axis);
			files[`constant/${r.name}/thermophysicalProperties`] = dictionary(`constant/${r.name}`, "thermophysicalProperties", solidThermo(m, implicit ? fluidCp : undefined, axis));
			notes[`constant/${r.name}/thermophysicalProperties`] = [
				`Material of '${r.name}': ${m.name}.`,
				principal
					? `kappa (k1 k2 k3) are the principal conductivities in W/(m·K) along e1, e2 = e3 × e1 and e3 of coordinateSystem${m.conductivity.kind === "orthotropic" ? `: in plane ${m.conductivity.inPlaneWPerMK}, through plane ${m.conductivity.throughPlaneWPerMK} along e3 = (${principal.e3.map((x) => Number(x.toFixed(6))).join(" ")})${axis ? " (this body's own axis)" : ""}` : " (the tensor's principal axes)"}. Cp is the specific heat in J/(kg·K), rho the density in kg/m³.`
					: `kappa is the thermal conductivity in W/(m·K), Cp the specific heat in J/(kg·K), rho the density in kg/m³.`,
				...(implicit
					? [`Cp is set to ${num(fluidCp)} instead of ${m.specificHeatJPerKgK}: the parts are solved in one matrix that needs the same Cp on both sides of each interface. In a steady run a solid's Cp does not change the result.`]
					: []),
			];
			const sources = spec.heatSources.filter((h) => h.body === r.name);
			if (sources.length > 0) {
				files[`constant/${r.name}/fvOptions`] = dictionary(`constant/${r.name}`, "fvOptions", heatSourceOptions(sources));
				notes[`constant/${r.name}/fvOptions`] = [
					`Heat generated inside '${r.name}': ${sources.map((s) => `${s.powerW} W`).join(" + ")}, spread evenly over its volume.`,
				];
			}
		} else {
			const m = mat as FluidMaterial;
			files[`constant/${r.name}/thermophysicalProperties`] = dictionary(`constant/${r.name}`, "thermophysicalProperties", fluidThermo(m));
			files[`constant/${r.name}/turbulenceProperties`] = dictionary(
				`constant/${r.name}`,
				"turbulenceProperties",
				turb ? { simulationType: "RAS", RAS: { RASModel: "kOmegaSST", turbulence: "on", printCoeffs: "on" } } : { simulationType: "laminar" },
			);
			if (radiating.has(r.name)) {
				Object.assign(files, radiationFiles(spec, plan, r));
				notes[`constant/${r.name}/radiationProperties`] = [
					"Thermal radiation through the air (fvDOM, discrete ordinates): 64 directions, updated every 10 iterations.",
					"The air itself neither absorbs nor emits; the surfaces exchange heat by their temperatures and emissivities.",
				];
				notes[`constant/${r.name}/boundaryRadiationProperties`] = [
					"Emissivity of each surface the air touches: the parts' from their materials, the walls of the air region black (1).",
				];
			} else {
				files[`constant/${r.name}/radiationProperties`] = dictionary(`constant/${r.name}`, "radiationProperties", { radiation: "off", radiationModel: "none" });
			}
			notes[`constant/${r.name}/thermophysicalProperties`] = [
				m.temperatureDependent ? `Fluid '${r.name}': ${m.name}, properties evaluated at each cell temperature; data range ${m.temperatureDependent.temperatureRangeC.join("–")} °C, maximum fit error 1%.` : `Fluid '${r.name}': ${m.name}, constant transport and heat capacity.`,
				m.temperatureDependent ? "Density, Cp, viscosity and conductivity follow bounded temperature curves; sensible enthalpy integrates Cp. Temperatures outside the data range invalidate the result." : fluidProps(m).idealGas
					? "Density follows the ideal-gas law, so warm air rises if gravity is on."
					: "Density is constant (rhoConst); fine for liquids with small temperature changes.",
			];
			notes[`constant/${r.name}/turbulenceProperties`] = turb
				? [
						"The flow is turbulent: the k-ω SST model adds the mixing of turbulent eddies (eddy viscosity and eddy heat diffusion).",
						`Incoming turbulence: ${num(100 * turb.intensity)} % intensity at ${num(turb.velocity)} m/s, eddies of about ${num(turb.lengthScale * 1000)} mm.`,
						"Walls use wall functions valid at any distance of the first cell from the wall (Spalding; Jayatilleke for heat).",
					]
				: ["The flow is laminar: the Reynolds number is low enough that no turbulence model is needed."];
		}

		const unstructured = plan.mesher === "gmshToFoam";
		const grad = unstructured ? "leastSquares" : "Gauss linear";
		const schemes = r.kind === "solid" ? solidSchemes(grad, unstructured) : fluidSchemes(grad, unstructured, !!turb);
		if (transient) schemes.ddtSchemes = { default: "Euler" };
		if (radiating.has(r.name)) (schemes.divSchemes as FoamDict)["div(Ji,Ii_h)"] = "bounded Gauss linearUpwind grad(Ii_h)";
		files[`system/${r.name}/fvSchemes`] = dictionary(`system/${r.name}`, "fvSchemes", schemes);
		if (plan.mesher === "gmshToFoam") {
			notes[`system/${r.name}/fvSchemes`] = [
				"Least-squares gradients: on tetrahedra the default Gauss gradient is inaccurate next to insulated walls,",
				"which made a rod's conduction 5 % too strong in testing; least squares brought it to 0.1 %.",
			];
		}
		const steadySolution = r.kind === "solid" ? solidSolution(unstructured) : fluidSolution(unstructured, !!turb, mat as FluidMaterial);
		const solution = transient ? transientSolution(steadySolution) : steadySolution;
		if (opts.numericalProfile && r.kind === "fluid") {
			applySteadyChtEnthalpyProfile(solution, opts.numericalProfile);
			notes[`system/${r.name}/fvSolution`] = [`${opts.numericalProfile}: ${STEADY_CHT_ENTHALPY_DESCRIPTION}`];
		}
		if (radiating.has(r.name)) (solution.solvers as FoamDict)['"Ii.*"'] = { solver: "GAMG", smoother: "symGaussSeidel", tolerance: 1e-4, relTol: 0, maxIter: 5 };
		files[`system/${r.name}/fvSolution`] = dictionary(`system/${r.name}`, "fvSolution", solution);
		if (unstructured && r.kind === "fluid") {
			notes[`system/${r.name}/fvSchemes`].push(
				"Velocity and temperature use limited second-order upwinding, which converges on prisms and tetrahedra; where a port",
				"jet meets the pins it can leave a small local dip below the inlet temperature, which the checks report as a note.",
			);
		}

		const fields = r.kind === "solid" ? solidFields(spec, r, interfaces, conditionOf, plan.patchTypes) : fluidFields(spec, r, interfaces, conditionOf, plan.patchTypes, turb);
		for (const [name, content] of Object.entries(fields)) files[`0.orig/${r.name}/${name}`] = content;
		if (radiating.has(r.name)) {
			// Radiation intensity: grey diffuse walls (emissivity from boundaryRadiationProperties).
			files[`0.orig/${r.name}/IDefault`] = volScalar(r.name, "IDefault", "[1 0 -3 0 0 0 0]", "uniform 0", { '".*"': { type: "greyDiffusiveRadiation", value: "uniform 0" } });
		}
		notes[`0.orig/${r.name}/T`] = temperatureNotes(r, interfaces, conditionOf);
	}

	// The solver reads gravity from the top level; mesh utilities read the top-level schemes.
	files["constant/g"] = foamFile({ cls: "uniformDimensionedVectorField", location: "constant", object: "g" }, {
		dimensions: "[0 1 -2 0 0 0 0]",
		value: gravity(spec),
	});
	files["system/fvSchemes"] = dictionary("system", "fvSchemes", solidSchemes());
	files["system/fvSolution"] = dictionary("system", "fvSolution", transient ? { PIMPLE: { nOuterCorrectors: 1 } } : {});

	const monitors = monitorsFor(spec, plan, !!turb, radiating);
	const maxIterations = iterationLimit(plan.cells, fluids.length > 0);
	const strictStep = opts.strictMesh && spec.geometry.kind === "cad" && spec.geometry.format === "step";
	const time = spec.physics.time;
	const schedule = time.kind === "transient" ? {
		endTimeS: time.endTimeS,
		writeEveryS: transientWriteInterval(time),
		fluid: fluids.length > 0,
		maxStep: transientMaxStep(time, spec.heatSources),
	} : undefined;
	files["system/controlDict"] = dictionary("system", "controlDict", controlDict(monitors, maxIterations, strictStep ? 17 : 10, faceContacts.length > 0, schedule));
	notes["system/controlDict"] = schedule
		? [
				`Runs chtMultiRegionFoam from 0 to ${num(schedule.endTimeS)} s, writing the fields every ${num(schedule.writeEveryS)} s and at the end time.`,
				`The time step adjusts itself: at most ${num(schedule.maxStep)} s (1/200 of the run, the write interval, or a fifth of the shortest step of a power profile)${fluids.length ? ", and a Courant number of 0.8 in the flow" : ""}.`,
				"The functions section records temperatures and heat flows at every time step for the histories and the energy check.",
			]
		: [
				`Runs up to ${maxIterations} iterations; the app stops the solver earlier once results stop changing.`,
				"The functions section records residuals, temperatures and heat flows that the app uses to check the results.",
			];

	return { files, plan, monitors, maxIterations, notes };
}

// ---------------------------------------------------------------- radiation

/** fvDOM radiation in a gas region: settings, and the emissivity of every surface it touches. */
function radiationFiles(spec: SimulationSpec, plan: MeshPlan, r: RegionPlan): Record<string, string> {
	const props: FoamDict = {
		radiation: "on",
		radiationModel: "fvDOM",
		// 64 directions: with 36 (3 × 3 per octant) a black lid's net radiation came out 25 % below
		// εσA(T⁴ − T_w⁴); with 64 within 1 %.
		fvDOMCoeffs: { nPhi: 4, nTheta: 4, tolerance: 1e-3, maxIter: 5 },
		solverFreq: 10,
		absorptionEmissionModel: "none",
		scatterModel: "none",
		sootModel: "none",
		transmissivityModel: "none",
	};
	const surface = (e: number) => ({ type: "opaqueDiffusive", wallAbsorptionEmissionModel: { type: "constantAbsorption", absorptivity: num(e), emissivity: num(e) } });
	// Walls of the gas region (an enclosure, a duct): black. Interfaces: the part's emissivity.
	const boundary: FoamDict = { '".*"': surface(1) };
	for (const i of interfacePatches(plan, r.name)) {
		const material = plan.regions.find((x) => x.name === i.neighbour)?.material;
		const e = (spec.materials[material ?? ""] as SolidMaterial | undefined)?.emissivity;
		if (e === undefined) throw new UnsupportedError(`'${i.neighbour}' needs an emissivity for radiation.`);
		boundary[i.name] = surface(e);
	}
	return {
		[`constant/${r.name}/radiationProperties`]: dictionary(`constant/${r.name}`, "radiationProperties", props),
		[`constant/${r.name}/boundaryRadiationProperties`]: dictionary(`constant/${r.name}`, "boundaryRadiationProperties", boundary),
	};
}

// ---------------------------------------------------------------- support checks

export function checkSupported(spec: SimulationSpec) {
	if (spec.physics.time.kind === "transient" && spec.mechanics) throw new UnsupportedError("Transient runs with warpage and stress are not supported yet: run the heat transfer transient, or a steady warpage case.");
	if (spec.physics.time.kind === "transient" && spec.physics.radiation === "fvDOM") throw new UnsupportedError("Transient runs with radiation are not supported yet.");
	if (spec.physics.radiation === "P1") throw new UnsupportedError("P1 radiation is for absorbing gases; for air use fvDOM.");
	if (spec.scale === "microstructure") throw new UnsupportedError("Microstructure (RVE) studies are not supported by this engine version yet.");
}

// ---------------------------------------------------------------- boundary conditions

type ConditionOf = (patch: string) => Condition | undefined;

interface InterfacePatch {
	name: string;
	neighbour: string;
	/** Solved in one matrix with the neighbour (ESI's implicit coupling), see buildCase. */
	implicit?: boolean;
	/** Radiation reaches this interface: 'own' on the radiating gas's side, 'neighbour' on the solid's. */
	qr?: "own" | "neighbour";
	layers?: { thickness: number; kappa: number };
	faceContact?: boolean;
}

function interfacePatches(plan: MeshPlan, region: string): InterfacePatch[] {
	return plan.interfaces.flatMap(([a, b]) => {
		if (a === region) return [{ name: `${a}_to_${b}`, neighbour: b }];
		if (b === region) return [{ name: `${b}_to_${a}`, neighbour: a }];
		return [];
	});
}

/** A contact resistance becomes a thin virtual layer, written identically on both sides of the interface. */
function contactLayers(spec: SimulationSpec, a: string, b: string) {
	const itf = spec.interfaces.find((i) => (i.between[0] === a && i.between[1] === b) || (i.between[0] === b && i.between[1] === a));
	if (!itf) return undefined;
	switch (itf.resistance.kind) {
		case "perfectContact":
		case "faceContactResistance":
			return undefined;
		case "contactResistance":
			return { thickness: itf.resistance.m2KPerW, kappa: 1 };
		case "thinLayer":
			return { thickness: itf.resistance.thicknessUm * 1e-6, kappa: itf.resistance.conductivityWPerMK };
	}
}

const constraint = (type: PatchType): FoamDict | undefined =>
	type === "empty" ? { type: "empty" } : type === "symmetry" ? { type: "symmetry" } : undefined;

type KappaMethod = "solidThermo" | "fluidThermo" | "directionalSolidThermo";
/** directionalSolidThermo: n·K·n from the anisotropic solid's tensor (ESI's Anialpha field); solidThermo would take |kappa|. */
const kappaEntries = (kappaMethod: KappaMethod): FoamDict => (kappaMethod === "directionalSolidThermo" ? { kappaMethod, alphaAni: "Anialpha" } : { kappaMethod });

function coupledT(p: InterfacePatch, kappaMethod: KappaMethod): FoamDict {
	return {
		type: "compressible::turbulentTemperatureRadCoupledMixed",
		useImplicit: p.implicit ? "true" : undefined,
		Tnbr: "T",
		qr: p.qr === "own" ? "qr" : p.qr ? "none" : undefined,
		qrNbr: p.qr === "neighbour" ? "qr" : p.qr ? "none" : undefined,
		...kappaEntries(kappaMethod),
		thicknessLayers: p.layers ? [p.layers.thickness] : undefined,
		kappaLayers: p.layers ? [p.layers.kappa] : undefined,
		// Deliberately unreadable until actual split-mesh geometry is verified. Never assume ideal contact.
		thicknessLayer: p.faceContact ? "__unresolvedFaceContactResistance__" : undefined,
		kappaLayer: p.faceContact ? "uniform 1" : undefined,
		value: "$internalField",
	};
}

function wallT(c: Condition | undefined, kappaMethod: KappaMethod): FoamDict {
	if (!c) return { type: "zeroGradient" };
	switch (c.kind) {
		case "adiabatic":
			return { type: "zeroGradient" };
		case "fixedTemperature":
			return { type: "fixedValue", value: `uniform ${num(K(c.temperatureC))}` };
		case "heatFlux":
			return { type: "externalWallHeatFluxTemperature", mode: "flux", q: `uniform ${num(c.wPerM2)}`, ...kappaEntries(kappaMethod), value: "$internalField" };
		case "surfacePower":
			return { type: "externalWallHeatFluxTemperature", mode: "power", Q: `constant ${num(c.powerW)}`, ...kappaEntries(kappaMethod), value: "$internalField" };
		case "convective":
			return {
				type: "externalWallHeatFluxTemperature",
				mode: "coefficient",
				h: `uniform ${num(c.hWPerM2K)}`,
				Ta: `constant ${num(K(c.ambientTemperatureC))}`,
				...kappaEntries(kappaMethod),
				value: "$internalField",
			};
		default:
			throw new UnsupportedError(`'${c.kind}' cannot be applied to a wall.`);
	}
}

const volScalar = (region: string, object: string, dimensions: string, internal: string, boundaryField: FoamDict) =>
	foamFile({ cls: "volScalarField", location: `0/${region}`, object }, { dimensions, internalField: internal, boundaryField });

function solidFields(spec: SimulationSpec, r: RegionPlan, interfaces: InterfacePatch[], conditionOf: ConditionOf, types: Record<string, PatchType>) {
	const T: FoamDict = {};
	const p: FoamDict = {};
	const km: KappaMethod = isAnisotropic((spec.materials[r.material] as SolidMaterial).conductivity) ? "directionalSolidThermo" : "solidThermo";
	for (const patch of r.patches) {
		const c = constraint(types[patch]);
		T[patch] = c ?? wallT(conditionOf(patch), km);
		p[patch] = c ?? { type: "calculated", value: "$internalField" };
	}
	for (const i of interfaces) {
		T[i.name] = coupledT(i, km);
		p[i.name] = { type: "calculated", value: "$internalField" };
	}
	const T0 = `uniform ${num(K(spec.physics.initialTemperatureC))}`;
	return {
		T: volScalar(r.name, "T", "[0 0 0 1 0 0 0]", T0, T),
		p: volScalar(r.name, "p", "[1 -1 -2 0 0 0 0]", `uniform ${P0}`, p),
	};
}

function fluidFields(
	spec: SimulationSpec,
	r: RegionPlan,
	interfaces: InterfacePatch[],
	conditionOf: ConditionOf,
	types: Record<string, PatchType>,
	turb?: ReturnType<typeof inletTurbulence>,
) {
	const k: FoamDict = {};
	const omega: FoamDict = {};
	const nut: FoamDict = {};
	const alphat: FoamDict = {};
	// Walls (including coupled interfaces): wall functions valid at any y+.
	const turbWall = (patch: string) => {
		k[patch] = { type: "kqRWallFunction", value: "$internalField" };
		omega[patch] = { type: "omegaWallFunction", value: "$internalField" };
		nut[patch] = { type: "nutUSpaldingWallFunction", value: "uniform 0" };
		alphat[patch] = { type: "compressible::alphatJayatillekeWallFunction", Prt: 0.85, value: "uniform 0" };
	};
	const turbOpen = (patch: string, inlet: boolean) => {
		if (!turb) return;
		k[patch] = inlet
			? { type: "turbulentIntensityKineticEnergyInlet", intensity: num(turb.intensity), value: `uniform ${num(turb.k)}` }
			: { type: "inletOutlet", inletValue: `uniform ${num(turb.k)}`, value: `uniform ${num(turb.k)}` };
		omega[patch] = inlet
			? { type: "turbulentMixingLengthFrequencyInlet", mixingLength: num(turb.lengthScale), k: "k", value: `uniform ${num(turb.omega)}` }
			: { type: "inletOutlet", inletValue: `uniform ${num(turb.omega)}`, value: `uniform ${num(turb.omega)}` };
		nut[patch] = { type: "calculated", value: "uniform 0" };
		alphat[patch] = { type: "calculated", value: "uniform 0" };
	};
	const T: FoamDict = {};
	const U: FoamDict = {};
	const p: FoamDict = {};
	const p_rgh: FoamDict = {};
	const zero: FoamDict = {};
	const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")?.condition;
	const Tback = inlet?.kind === "inlet" ? K(inlet.temperatureC) : K(spec.physics.initialTemperatureC);
	const material = spec.materials[r.material] as FluidMaterial;

	for (const patch of r.patches) {
		const constrained = constraint(types[patch]);
		if (constrained) {
			T[patch] = U[patch] = p[patch] = p_rgh[patch] = zero[patch] = constrained;
			k[patch] = omega[patch] = nut[patch] = alphat[patch] = constrained;
			continue;
		}
		const c = conditionOf(patch);
		p[patch] = { type: "calculated", value: "$internalField" };
		zero[patch] = { type: "calculated", value: "uniform 0" };
		switch (c?.kind) {
			case "inlet": {
				T[patch] = { type: "fixedValue", value: `uniform ${num(K(c.temperatureC))}` };
				U[patch] = inletVelocity(c, fluidProps(material, c.temperatureC).rho);
				p_rgh[patch] = { type: "fixedFluxPressure", value: "$internalField" };
				turbOpen(patch, true);
				break;
			}
			case "outlet":
				T[patch] = { type: "inletOutlet", inletValue: `uniform ${num(Tback)}`, value: `uniform ${num(Tback)}` };
				U[patch] = { type: "inletOutlet", inletValue: "uniform (0 0 0)", value: "uniform (0 0 0)" };
				p_rgh[patch] = { type: "prghPressure", p: `uniform ${num(P0 + c.gaugePressurePa)}`, value: "$internalField" };
				turbOpen(patch, false);
				break;
			case "opening":
				T[patch] = { type: "inletOutlet", inletValue: `uniform ${num(K(c.ambientTemperatureC))}`, value: `uniform ${num(K(c.ambientTemperatureC))}` };
				U[patch] = { type: "pressureInletOutletVelocity", value: "uniform (0 0 0)" };
				p_rgh[patch] = { type: "prghTotalPressure", p0: `uniform ${P0}`, value: "$internalField" };
				turbOpen(patch, false);
				break;
			default:
				T[patch] = wallT(c, "fluidThermo");
				U[patch] = { type: "noSlip" };
				p_rgh[patch] = { type: "fixedFluxPressure", value: "$internalField" };
				turbWall(patch);
		}
	}
	for (const i of interfaces) {
		T[i.name] = coupledT(i, "fluidThermo");
		U[i.name] = { type: "noSlip" };
		p[i.name] = { type: "calculated", value: "$internalField" };
		p_rgh[i.name] = { type: "fixedFluxPressure", value: "$internalField" };
		zero[i.name] = { type: "calculated", value: "uniform 0" };
		turbWall(i.name);
	}

	const T0 = `uniform ${num(K(spec.physics.initialTemperatureC))}`;
	return {
		T: volScalar(r.name, "T", "[0 0 0 1 0 0 0]", T0, T),
		U: foamFile({ cls: "volVectorField", location: `0/${r.name}`, object: "U" }, {
			dimensions: "[0 1 -1 0 0 0 0]",
			internalField: initialVelocity(spec),
			boundaryField: U,
		}),
		p: volScalar(r.name, "p", "[1 -1 -2 0 0 0 0]", `uniform ${P0}`, p),
		p_rgh: volScalar(r.name, "p_rgh", "[1 -1 -2 0 0 0 0]", `uniform ${P0}`, p_rgh),
		alphat: volScalar(r.name, "alphat", "[1 -1 -1 0 0 0 0]", "uniform 0", turb ? alphat : zero),
		nut: volScalar(r.name, "nut", "[0 2 -1 0 0 0 0]", "uniform 0", turb ? nut : zero),
		...(turb
			? {
					k: volScalar(r.name, "k", "[0 2 -2 0 0 0 0]", `uniform ${num(turb.k)}`, k),
					omega: volScalar(r.name, "omega", "[0 0 -1 0 0 0 0]", `uniform ${num(turb.omega)}`, omega),
				}
			: {}),
	};
}

/**
 * Start a channel's flow at the inlet velocity: from rest, a 30 m/s inflow tore the temperature
 * field apart within 5 iterations. CAD cavities start from rest (their speeds are far lower).
 */
function initialVelocity(spec: SimulationSpec): string {
	const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")?.condition;
	if (spec.geometry.kind === "plateInChannel" && inlet?.kind === "inlet" && inlet.flow.kind === "velocity") return `uniform (${num(inlet.flow.mPerS)} 0 0)`;
	return "uniform (0 0 0)";
}

function inletVelocity(c: Extract<Condition, { kind: "inlet" }>, rho: number): FoamDict {
	switch (c.flow.kind) {
		case "velocity":
			// Negative refValue means flow into the domain, normal to the patch.
			return { type: "surfaceNormalFixedValue", refValue: `uniform ${num(-c.flow.mPerS)}`, value: "uniform (0 0 0)" };
		case "volumetric":
			return { type: "flowRateInletVelocity", volumetricFlowRate: num(c.flow.litersPerMin / 60000), value: "uniform (0 0 0)" };
		case "mass":
			return { type: "flowRateInletVelocity", massFlowRate: num(c.flow.kgPerS), rhoInlet: num(rho), value: "uniform (0 0 0)" };
	}
}

function heatSourceOptions(sources: SimulationSpec["heatSources"]): FoamDict {
	const out: FoamDict = {};
	for (const s of sources) {
		// A power profile (transient runs) as a Function1 table of watts over seconds: linear between
		// points, held constant beyond the last (outOfBounds clamp).
		const explicit = s.profile?.length
			? { type: "table", values: `(${[...s.profile].sort((a, b) => a.timeS - b.timeS).map((p) => `(${num(p.timeS)} ${num(s.powerW * p.factor)})`).join(" ")})`, outOfBounds: "clamp", interpolationScheme: "linear" }
			: num(s.powerW);
		out[s.id] = {
			type: "scalarSemiImplicitSource",
			selectionMode: "all",
			volumeMode: "absolute",
			sources: { h: { explicit, implicit: 0 } },
		};
	}
	return out;
}

function gravity(spec: SimulationSpec): string {
	if (spec.physics.gravity.kind === "off") return "(0 0 0)";
	const d = spec.physics.gravity.directionDown;
	const len = Math.hypot(...d);
	return `(${d.map((x) => num((9.81 * x) / len)).join(" ")})`;
}

function temperatureNotes(r: RegionPlan, interfaces: InterfacePatch[], conditionOf: ConditionOf): string[] {
	const lines = [`Temperatures are in kelvin (°C + 273.15). One entry per face of '${r.name}':`];
	for (const patch of r.patches) {
		const c = conditionOf(patch);
		lines.push(`${patch}: ${c ? describe(c) : "insulated (no condition set)"}`);
	}
	for (const i of interfaces) {
		lines.push(`${i.name}: coupled to '${i.neighbour}'; ${i.faceContact ? "face contact resistance requires complete, source-bound mesh verification before solving" : `heat flows across with matching temperature${i.layers ? " plus the contact resistance" : ""}`}.`);
	}
	return lines;
}

function describe(c: Condition): string {
	switch (c.kind) {
		case "inlet":
			return `inflow at ${c.temperatureC} °C`;
		case "outlet":
			return "outflow at fixed pressure";
		case "opening":
			return `open to ambient at ${c.ambientTemperatureC} °C`;
		case "adiabatic":
			return "insulated";
		case "fixedTemperature":
			return `held at ${c.temperatureC} °C`;
		case "heatFlux":
			return `heated with ${c.wPerM2} W/m²`;
		case "surfacePower":
			return `heated with ${c.powerW} W total, uniformly distributed over the selected patch's actual area`;
		case "convective":
			return `cooled by h = ${c.hWPerM2K} W/(m²·K) to ${c.ambientTemperatureC} °C`;
		case "symmetry":
			return "symmetry plane";
	}
}

// ---------------------------------------------------------------- numerics

/**
 * Full non-orthogonal correction also on tetrahedra: limiting it (0.75) kept the curved rod from
 * converging (temperatures jitter ±0.002 K as the limiter switches) and moved its error from
 * −0.11 % to +0.23 %. A runaway tetrahedron seen once under a pin-fin floor came from too steep a
 * size gradation there, fixed in the mesher (worker.py transition_thickness).
 */
function solidSchemes(grad = "Gauss linear", _unstructured = false): FoamDict {
	return {
		ddtSchemes: { default: "steadyState" },
		gradSchemes: { default: grad },
		divSchemes: { default: "none" },
		laplacianSchemes: { default: "Gauss linear corrected" },
		interpolationSchemes: { default: "linear" },
		snGradSchemes: { default: "corrected" },
	};
}

/** `unstructured`: prisms/tetrahedra from gmsh, where cell-limited gradients keep advection bounded. */
function fluidSchemes(grad = "Gauss linear", unstructured = false, turbulent = false): FoamDict {
	const schemes: FoamDict = {
		ddtSchemes: { default: "steadyState" },
		gradSchemes: unstructured ? { default: grad, "grad(U)": `cellLimited ${grad} 1`, "grad(h)": `cellLimited ${grad} 1` } : { default: grad },
		divSchemes: {
			default: "none",
			"div(phi,U)": "bounded Gauss linearUpwind grad(U)",
			"div(phi,K)": "bounded Gauss linear",
			// Bounded TVD on hexahedra: no temperature over/undershoot where heating starts abruptly. On
			// unstructured meshes linearUpwind with the cell-limited gradient: limitedLinear and van Leer
			// stalled there (van Leer with an 8 % energy imbalance); linearUpwind converges, leaving at
			// most a local undershoot where a port jet meets the pins (reported as a note).
			// Checked again on a closed U channel (2026-11-22): limitedLinear 12 % energy imbalance,
			// linearUpwind 0.05 % with a local undershoot in the bend.
			"div(phi,h)": unstructured ? "bounded Gauss linearUpwind grad(h)" : "bounded Gauss limitedLinear 1",
			"div(phi,Ekp)": "bounded Gauss linear",
			"div(((rho*nuEff)*dev2(T(grad(U)))))": "Gauss linear",
		},
		laplacianSchemes: { default: "Gauss linear corrected" },
		interpolationSchemes: { default: "linear" },
		snGradSchemes: { default: "corrected" },
	};
	if (turbulent) {
		// k and ω: first order, the usual robust choice; their accuracy matters little for the mean flow.
		Object.assign(schemes.divSchemes as FoamDict, { "div(phi,k)": "bounded Gauss upwind", "div(phi,omega)": "bounded Gauss upwind" });
		// SST needs the distance to the nearest wall.
		schemes.wallDist = { method: "meshWave" };
	}
	return schemes;
}

/** `unstructured`: tetrahedra in the solid; one non-orthogonal corrector lowers the residual plateau 5×. */
function solidSolution(unstructured = false): FoamDict {
	return {
		solvers: { '"(h|hFinal)"': { solver: "PCG", preconditioner: "DIC", tolerance: 1e-12, relTol: 0.01 } },
		SIMPLE: { nNonOrthogonalCorrectors: unstructured ? 1 : 0 },
		relaxationFactors: { equations: { h: 1 } },
	};
}

/**
 * `unstructured`: p_rgh 0.3 (was 0.7): the flow residuals of a port jet at Re ≈ 2400 stalled at
 * 4.5e-3 on prisms, and fell below 1e-4 in 500 iterations with 0.3. U stays 0.5 (0.7 was less
 * robust on a finer mesh). The box-grid cases keep the values they were validated with.
 */
function fluidSolution(unstructured = false, turbulent = false, material?: FluidMaterial): FoamDict {
	const rho = material ? fluidDensityBounds(material) : [0.2, 2000];
	return {
		solvers: {
			p_rgh: { solver: "GAMG", smoother: "GaussSeidel", tolerance: 1e-9, relTol: 0.01 },
			[turbulent ? '"(U|h|k|omega)"' : '"(U|h)"']: { solver: "PBiCGStab", preconditioner: "DILU", tolerance: 1e-10, relTol: 0.05 },
		},
		SIMPLE: { momentumPredictor: "yes", nNonOrthogonalCorrectors: 0, pRefCell: 0, pRefValue: P0, rhoMin: rho[0], rhoMax: rho[1] },
		relaxationFactors: {
			fields: { rho: 1, p_rgh: unstructured ? 0.3 : 0.7 },
			equations: turbulent ? { U: 0.5, h: 0.9, k: 0.7, omega: 0.7 } : { U: 0.5, h: 0.9 },
		},
	};
}

// ---------------------------------------------------------------- monitors

function monitorsFor(spec: SimulationSpec, plan: MeshPlan, turbulent: boolean, radiating: Set<string> = new Set()): Monitors {
	const m: Monitors = { residuals: [], patchAverage: [], bulk: [], wallHeatFlux: [], patchExtremes: [], minMax: [], volumeAverage: [], yPlus: [], radiation: [] };
	for (const r of plan.regions) {
		// Net radiation onto each surface the gas touches (W, integrated over the patch).
		if (radiating.has(r.name)) for (const i of interfacePatches(plan, r.name)) m.radiation!.push({ name: `qr_${r.name}_${i.name}`, region: r.name, patch: i.name, solid: i.neighbour });
		if (turbulent && r.kind === "fluid") m.yPlus!.push({ name: `yPlus_${r.name}`, region: r.name });
		m.residuals.push({ name: `residuals_${r.name}`, region: r.name, fields: radiating.has(r.name) ? ["U", "p_rgh", "h", ...(turbulent ? ["k", "omega"] : [])] : undefined });
		m.minMax.push({ name: `minMax_${r.name}`, region: r.name, ...(r.kind === "fluid" && (spec.materials[r.material] as FluidMaterial).temperatureDependent ? { everyIteration: true } : {}) });
		const transient = spec.physics.time.kind === "transient";
		if (r.kind === "solid" || transient) m.volumeAverage.push({ name: `Tavg_${r.name}`, region: r.name });
		// Transient: ∫T dV too, for the region's volume in the stored-heat balance (transient.ts).
		if (transient) (m.volumeIntegral ??= []).push({ name: `Tint_${r.name}`, region: r.name });
		if (spec.outputs.probes.length) (m.probes ??= []).push({ name: `probes_${r.name}`, region: r.name, pointsM: spec.outputs.probes.map((p) => p.pointMm.map((x) => x * 1e-3) as [number, number, number]) });
		const walls = [...r.patches.filter((p) => plan.patchTypes[p] === "wall"), ...interfacePatches(plan, r.name).map((i) => i.name)];
		if (walls.length > 0) m.wallHeatFlux.push({ name: `heatFlux_${r.name}`, region: r.name, patches: walls });
		for (const patch of [...r.patches, ...interfacePatches(plan, r.name).map((i) => i.name)]) {
			if (plan.patchTypes[patch] === "empty") continue;
			m.patchAverage.push({ name: `T_${r.name}_${patch}`, region: r.name, patch, field: "T" });
			const c = patchCondition(spec, patch);
			if (r.kind === "solid" && (c?.kind === "surfacePower" || (c?.kind === "heatFlux" && c.wPerM2 > 0))) m.patchExtremes!.push({ name: `Tsurf_${r.name}_${patch}`, region: r.name, patch });
			if (r.kind === "fluid" && (c?.kind === "inlet" || c?.kind === "outlet" || c?.kind === "opening")) {
				m.patchAverage.push({ name: `p_${r.name}_${patch}`, region: r.name, patch, field: "p" });
				m.bulk.push({ name: `bulk_${r.name}_${patch}`, region: r.name, patch });
			}
		}
	}
	return m;
}

/**
 * The iteration limit: 4000 with a fluid (3000 for solids only) up to 25 000 cells, then growing
 * with the square root of the cell count, at most six times as many. A steady conjugate case
 * needs more outer iterations on a finer mesh (heat crosses more cells per iteration); a graded
 * closed-channel plate of 131 000 cells had not settled after 4000 (2026-11-22). The app stops the
 * solver as soon as results stop changing, so the limit only matters for slow cases.
 */
export function iterationLimit(cells: number, fluid: boolean): number {
	const base = fluid ? 4000 : 3000;
	const factor = Math.min(6, Math.max(1, Math.sqrt((cells || 0) / 25_000)));
	return Math.round((base * factor) / 100) * 100;
}

/**
 * Largest time step of a transient run, s: 1/200 of the run, no longer than the write interval,
 * and a fifth of the shortest segment of any power profile (a 1 ms pulse edge is not stepped over).
 */
export function transientMaxStep(t: { endTimeS: number; writeEveryS: number }, sources: SimulationSpec["heatSources"] = []): number {
	let step = Math.min(transientWriteInterval(t), t.endTimeS / 200);
	for (const h of sources) {
		const times = (h.profile ?? []).map((p) => p.timeS).sort((a, b) => a - b);
		for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1] && times[i - 1] < t.endTimeS) step = Math.min(step, (times[i] - times[i - 1]) / 5);
	}
	return step;
}

/** Adjustable output times must land on the final time. Keep the requested maximum spacing. */
function transientWriteInterval({ endTimeS, writeEveryS }: { endTimeS: number; writeEveryS: number }): number {
	const count = endTimeS / writeEveryS;
	const nearest = Math.round(count);
	if (nearest >= 1 && Math.abs(count - nearest) <= 4 * Number.EPSILON * count) return writeEveryS;
	return endTimeS / Math.max(1, Math.ceil(count));
}

/**
 * A steady region's fvSolution made transient: PIMPLE instead of SIMPLE (one outer corrector, two
 * pressure correctors for a fluid), the final-corrector solvers, and no under-relaxation (each time
 * step is solved to its tolerance instead).
 */
function transientSolution(steady: FoamDict): FoamDict {
	const simple = steady.SIMPLE as FoamDict;
	const solvers = { ...(steady.solvers as FoamDict) };
	for (const [k, v] of Object.entries(solvers)) {
		if (k.includes("Final")) {
			solvers[k] = { ...(v as FoamDict), relTol: 0 };
			continue;
		}
		const name = k.replace(/^"\(?|\)?"$/g, "");
		solvers[k.startsWith('"') ? `"(${name})Final"` : `${k}Final`] = { ...(v as FoamDict), relTol: 0 };
	}
	const fluid = "momentumPredictor" in simple;
	// chtMultiRegionFoam solves the fluid's continuity for rho every step (diagonal: explicit).
	if (fluid) solvers['"(rho|rhoFinal)"'] = { solver: "diagonal" };
	return {
		solvers,
		PIMPLE: fluid ? { ...simple, nOuterCorrectors: 1, nCorrectors: 2 } : { ...simple },
		relaxationFactors: { equations: { '".*"': 1 } },
	};
}

function controlDict(m: Monitors, maxIterations: number, writePrecision: 10 | 17, faceContactRequiresZeroTime: boolean, transient?: { endTimeS: number; writeEveryS: number; fluid: boolean; maxStep: number }): FoamDict {
	const functions: FoamDict = {};
	const every = { writeControl: "timeStep", writeInterval: 10 };
	for (const r of m.residuals) {
		functions[r.name] = { type: "solverInfo", libs: ["utilityFunctionObjects"], region: r.region, fields: r.fields ?? [`".*"`], writeResidualFields: "no" };
	}
	for (const a of m.patchAverage) {
		functions[a.name] = {
			type: "surfaceFieldValue", libs: ["fieldFunctionObjects"], region: a.region, ...every,
			log: "false", writeFields: "false", regionType: "patch", name: a.patch, operation: "areaAverage", fields: [a.field],
		};
	}
	// |U|² for the kinetic-energy flux; computed every iteration, written only at the end.
	for (const region of new Set(m.bulk.map((b) => b.region))) {
		functions[`magSqrU_${region}`] = { type: "magSqr", libs: ["fieldFunctionObjects"], region, field: "U", result: "magSqrU", executeControl: "timeStep", executeInterval: 1, writeControl: "writeTime", log: "false" };
	}
	for (const b of m.bulk) {
		const base = { type: "surfaceFieldValue", libs: ["fieldFunctionObjects"], region: b.region, ...every, log: "false", writeFields: "false", regionType: "patch", name: b.patch };
		functions[`${b.name}_T`] = { ...base, operation: "weightedAverage", weightField: "phi", fields: ["T"] };
		functions[`${b.name}_hFlux`] = { ...base, operation: "weightedSum", weightField: "phi", fields: ["h"] };
		functions[`${b.name}_mdot`] = { ...base, operation: "sum", fields: ["phi"] };
		// The solver conserves enthalpy plus kinetic energy: fast air whose velocity profile changes
		// between inlet and outlet trades a visible part of a small heat input for kinetic energy.
		// |U|² comes from the magSqr function object below (the solver keeps no K field to sample).
		functions[`${b.name}_K`] = { ...base, operation: "weightedAverage", weightField: "phi", fields: ["magSqrU"] };
	}
	for (const y of m.yPlus ?? []) {
		functions[y.name] = { type: "yPlus", libs: ["fieldFunctionObjects"], region: y.region, executeControl: "timeStep", executeInterval: 10, writeControl: "writeTime", log: "false" };
	}
	for (const q of m.radiation ?? []) {
		functions[q.name] = {
			type: "surfaceFieldValue", libs: ["fieldFunctionObjects"], region: q.region, ...every,
			log: "false", writeFields: "false", regionType: "patch", name: q.patch, operation: "areaIntegrate", fields: ["qr"],
		};
	}
	for (const x of m.patchExtremes ?? []) {
		const base = { type: "surfaceFieldValue", libs: ["fieldFunctionObjects"], region: x.region, ...every, log: "false", writeFields: "false", regionType: "patch", name: x.patch, fields: ["T"] };
		functions[`${x.name}_max`] = { ...base, operation: "max" };
		functions[`${x.name}_min`] = { ...base, operation: "min" };
	}
	for (const w of m.wallHeatFlux) {
		// wallHeatFlux ignores writeFields and writes its volume field at every writeControl event,
		// which filled a case with a time folder every 10 iterations (tens of GB at 3 M cells).
		// Execute every 10 iterations (that writes the .dat rows) and write the field only at the end.
		functions[w.name] = {
			type: "wallHeatFlux", libs: ["fieldFunctionObjects"], region: w.region,
			executeControl: "timeStep", executeInterval: 10, writeControl: "writeTime",
			log: "false", patches: w.patches,
		};
	}
	for (const v of m.volumeAverage) {
		functions[v.name] = {
			type: "volFieldValue", libs: ["fieldFunctionObjects"], region: v.region, ...every,
			log: "false", writeFields: "false", regionType: "all", operation: "volAverage", fields: ["T"],
		};
	}
	for (const v of m.volumeIntegral ?? []) {
		functions[v.name] = {
			type: "volFieldValue", libs: ["fieldFunctionObjects"], region: v.region, ...every,
			log: "false", writeFields: "false", regionType: "all", operation: "volIntegrate", fields: ["T"],
		};
	}
	for (const x of m.minMax) {
		functions[x.name] = { type: "fieldMinMax", libs: ["fieldFunctionObjects"], region: x.region, ...every, ...(x.everyIteration ? { writeInterval: 1 } : {}), log: "false", mode: "magnitude", fields: ["T"] };
	}
	// Sensor points: written with the fields at the end, interpolated within the cell (cellPoint).
	for (const p of m.probes ?? []) {
		functions[p.name] = { type: "probes", libs: ["sampling"], region: p.region, fields: ["T"], probeLocations: p.pointsM, fixedLocations: "true", interpolationScheme: "cellPoint", writeControl: "writeTime", log: "false" };
	}
	// The engine stops a converged run by creating this file. Editing controlDict is not
	// reliable: OpenFOAM ignores changes made within fileModificationSkew (10 s) of the last one.
	functions.stop = { type: "abort", libs: ["utilityFunctionObjects"], file: '"$FOAM_CASE/STOP"', action: "writeNow" };
	if (transient) {
		// Histories at every time step (the steady run samples every 10 iterations).
		for (const f of Object.values(functions) as FoamDict[]) if (f.writeControl === "timeStep" && f.writeInterval === 10) f.writeInterval = 1;
		for (const f of Object.values(functions) as FoamDict[]) if (f.type === "wallHeatFlux") f.executeInterval = 1;
		const maxStep = transient.maxStep;
		return {
			application: "chtMultiRegionFoam",
			startFrom: "startTime",
			startTime: 0,
			stopAt: "endTime",
			endTime: transient.endTimeS,
			deltaT: maxStep / 20,
			adjustTimeStep: "yes",
			maxCo: 0.8,
			// Implicit Euler is stable at any diffusion number; the step is capped for accuracy by maxDeltaT.
			maxDi: 10000,
			maxDeltaT: maxStep,
			writeControl: "adjustable",
			writeInterval: transient.writeEveryS,
			purgeWrite: 0,
			writeFormat: "ascii",
			writePrecision,
			writeCompression: "off",
			timeFormat: "general",
			timePrecision: 8,
			runTimeModifiable: "true",
			functions,
		};
	}
	return {
		application: "chtMultiRegionSimpleFoam",
		startFrom: faceContactRequiresZeroTime ? "startTime" : "latestTime",
		startTime: 0,
		stopAt: "endTime",
		endTime: maxIterations,
		deltaT: 1,
		writeControl: "timeStep",
		writeInterval: maxIterations,
		purgeWrite: 0,
		writeFormat: "ascii",
		writePrecision,
		writeCompression: "off",
		timeFormat: "general",
		timePrecision: 8,
		runTimeModifiable: "true",
		functions,
	};
}
