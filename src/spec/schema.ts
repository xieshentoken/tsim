/**
 * Simulation spec: the single source of truth between the agent and the engine.
 *
 * The agent never writes OpenFOAM files. It fills in this spec (through the
 * update_spec tool), the user confirms it, and deterministic templates turn it
 * into an ESI OpenFOAM case.
 *
 * Units are part of every field name (temperatureC, powerW, ...) so neither a
 * model nor a person has to guess them. The engine converts to SI on output.
 */
import { Type, type Static } from "typebox";
import { FluidMaterial } from "./fluid-schema.ts";
import { CadPatchSelector } from "./cad-patch.ts";
export { FluidMaterial } from "./fluid-schema.ts";

const Id = Type.String({ pattern: "^[a-z][a-zA-Z0-9_]*$", description: "Short identifier, e.g. 'chip' or 'coldPlate'" });
const Positive = (description: string) => Type.Number({ exclusiveMinimum: 0, description });
const Vec3 = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);

// ---------------------------------------------------------------- geometry

export const LengthUnit = Type.Enum(["m", "mm", "um", "in"]);

export const Body = Type.Object({
	id: Id,
	cadName: Type.String({
		description: "Body name as it appears in the STEP/STL file. '*' matches any text, e.g. 'pin*' or '*' for all remaining bodies; each CAD body belongs to the first entry that matches it.",
	}),
	role: Type.Enum(["solid", "fluid", "ignore"], {
		description: "'ignore' drops the body, e.g. screws or labels",
	}),
	material: Id,
	throughPlaneAxis: Type.Optional(
		Type.Tuple([Type.Number(), Type.Number(), Type.Number()], {
			description: "Orthotropic materials only: this body's through-plane direction in the CAD frame, replacing the material's (one sheet material in several orientations)",
		}),
	),
});

export const CadGeometry = Type.Object({
	kind: Type.Literal("cad"),
	file: Type.String({ description: "Path inside the project folder" }),
	format: Type.Enum(["step", "stl"]),
	units: LengthUnit,
	unitsConfirmedByUser: Type.Boolean({
		description: "STL has no units. Never set true without asking the user.",
	}),
	bodies: Type.Array(Body, { minItems: 1 }),
	faceGroups: Type.Optional(
		Type.Array(
			Type.Object({
				id: Id,
				evidenceId: Type.String({ pattern: "^[0-9a-f-]{36}$" }),
				evidenceSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
				description: Type.Optional(Type.String({ maxLength: 400, description: "In the user's words, e.g. 'the sloped face of the heater block'" })),
			}),
			{ description: "Named faces of the STEP model, picked in the viewer or chosen with find_faces/save_face_group; select one with { kind: 'faceGroup', id }" },
		),
	),
});

/**
 * Parametric shapes need no CAD file. Their faces have fixed names
 * (see faceGroupsOf in bodies.ts) for use with the 'faceGroup' selector.
 */
export const LayeredStack = Type.Object({
	kind: Type.Literal("layeredStack"),
	footprintMm: Type.Object({ x: Positive("Width, mm"), y: Positive("Depth, mm") }),
	layers: Type.Array(
		Type.Object({ id: Id, material: Id, thicknessMm: Positive("Layer thickness, mm") }),
		{ minItems: 1, description: "Bottom to top, e.g. chip, TIM, spreader" },
	),
});

/** A heated plate flush with the floor of a channel, air or liquid flowing over it. 2D (one cell deep). */
export const PlateInChannel = Type.Object({
	kind: Type.Literal("plateInChannel"),
	plate: Type.Object({
		id: Id,
		material: Id,
		lengthMm: Positive("Plate length in the flow direction, mm"),
		thicknessMm: Positive("Plate thickness, mm"),
	}),
	fluid: Type.Object({ id: Id, material: Id }),
	widthMm: Positive("Depth of the 2D slice, mm. Heat sources in W are for this width."),
	channelHeightMm: Positive("Height of the flow region above the plate, mm"),
	upstreamMm: Type.Number({ minimum: 0, description: "Free-slip floor before the plate, mm" }),
	downstreamMm: Positive("Floor after the plate, mm"),
});

/**
 * A die under a heat-spreader cover (lid), the gap between them filled with a TIM. All parts
 * are centred on the die; the cover is larger than the die and may hold an insert of another
 * material directly above it, through the cover's full thickness. The die bottom is at z = 0.
 * Face names: dieBottom, dieSides, timSides, lidTop, lidSides, lidBottom (the cover's
 * underside outside the TIM). A package (phase 3d) adds a substrate under the die (optionally
 * through an interconnect layer: bumps and underfill) and a lid foot glued to the substrate with an
 * adhesive; then also substrateBottom, substrateTop, substrateSides, interconnectSides,
 * adhesiveSides, and 'cavity' for every face of the sealed void inside the foot. The die bottom
 * stays at z = 0. Face names in use: faceGroupsOf in bodies.ts. Alone it is solved with CalculiX, the air given as film
 * coefficients on these faces. With an 'enclosure' fluid domain OpenFOAM computes the air
 * (natural convection or forced air) and the enclosure's faces take the conditions (domainFace).
 */
export const LidStack = Type.Object({
	kind: Type.Literal("lidStack"),
	die: Type.Object({ id: Id, material: Id, xMm: Positive("Die width, mm"), yMm: Positive("Die depth, mm"), thicknessMm: Positive("Die thickness, mm") }),
	tim: Type.Object({ id: Id, material: Id, gapMm: Positive("Gap between die and cover, filled with the TIM: the nominal bond-line thickness (BLT), mm") }),
	lid: Type.Object({
		id: Id,
		material: Id,
		xMm: Positive("Cover width, mm (at least the die's)"),
		yMm: Positive("Cover depth, mm"),
		thicknessMm: Positive("Cover thickness, mm"),
		insert: Type.Optional(Type.Object({
			id: Id,
			material: Id,
			xMm: Positive("Insert width, mm (usually the die's)"),
			yMm: Positive("Insert depth, mm"),
		}, { description: "A region of another material in the cover, centred above the die, through its full thickness" })),
		foot: Type.Optional(Type.Object({
			widthMm: Positive("Width of the wall around the cover's edge that stands on the substrate, mm"),
		}, { description: "The cover's perimeter wall (lid foot) down to the substrate, glued with `adhesive`; it seals a cavity around the die (an insulated void)." })),
	}),
	substrate: Type.Optional(Type.Object({
		id: Id,
		material: Id,
		xMm: Positive("Substrate width, mm (at least the cover's when the cover has a foot)"),
		yMm: Positive("Substrate depth, mm"),
		thicknessMm: Positive("Substrate thickness, mm"),
	}, { description: "Package substrate under the die, centred; its bottom is the package's (JEDEC) warpage face" })),
	interconnect: Type.Optional(Type.Object({
		id: Id,
		material: Id,
		thicknessMm: Positive("Height of the bumps / underfill layer, mm"),
	}, { description: "Flip-chip bumps and underfill between die and substrate, as one effective layer in the die's footprint (give it effective properties)" })),
	adhesive: Type.Optional(Type.Object({
		id: Id,
		material: Id,
		thicknessMm: Positive("Adhesive (bond line) thickness under the lid foot, mm"),
	}, { description: "Glue between the lid foot and the substrate, in the foot's footprint" })),
});

export const Geometry = Type.Union([CadGeometry, LayeredStack, PlateInChannel, LidStack]);

/** Users usually model only the solid parts; the app builds the air/coolant region. */
export const ExteriorAir = Type.Object({
	material: Id,
	paddingMm: Type.Object({
		xMin: Positive("Air padding, mm"), xMax: Positive("Air padding, mm"),
		yMin: Positive("Air padding, mm"), yMax: Positive("Air padding, mm"),
		zMin: Positive("Air padding, mm"), zMax: Positive("Air padding, mm"),
	}),
}, { description: "Independent exterior air around an internalChannels cold plate; inlet/outlet access passages are excluded from air." });

export const FluidDomain = Type.Union([
	Type.Object({
		kind: Type.Literal("fromCad"),
		body: Id,
	}),
	Type.Object({
		kind: Type.Literal("enclosure"),
		material: Id,
		paddingMm: Type.Object({
			xMin: Type.Number({ minimum: 0 }), xMax: Type.Number({ minimum: 0 }),
			yMin: Type.Number({ minimum: 0 }), yMax: Type.Number({ minimum: 0 }),
			zMin: Type.Number({ minimum: 0 }), zMax: Type.Number({ minimum: 0 }),
		}),
	}),
	/**
	 * Closed channels inside a part (a drilled or brazed cold plate): the app fills the cavity that
	 * the ports open into with coolant. Each port is a round opening on the part's outer surface.
	 */
	Type.Object({
		kind: Type.Literal("internalChannels"),
		material: Id,
		description: Type.String({ description: "Which cavity is filled, e.g. 'channels inside coldPlate'" }),
		hostBody: Id,
		ports: Type.Array(
			Type.Object({
				id: Id,
				centerMm: Type.Tuple([Type.Number(), Type.Number(), Type.Number()], { description: "Centre of the opening on the outer surface, CAD frame, mm" }),
				normal: Type.Tuple([Type.Number(), Type.Number(), Type.Number()], { description: "Outward normal of the face the opening is in" }),
				diameterMm: Positive("Opening diameter, mm"),
			}),
			{ minItems: 2, description: "Openings of the channels (find_channel_ports lists them); select each with { kind: 'port', id } and give it an inlet or outlet" },
		),
	}),
	/**
	 * Pin-fin (or fin) cold plate without its cover in the file: a flat cover is assumed to lie
	 * on the pin tips, and the coolant fills the layer between the base's top face and the cover,
	 * inside the cavity outline. Ports are round openings in the cover. The region is named
	 * after `material`.
	 */
	Type.Object({
		kind: Type.Literal("coverPlate"),
		material: Id,
		outline: Type.Union([
			Type.Object({
				kind: Type.Literal("auto"),
				marginMm: Type.Number({ minimum: 0, description: "Open space (plenum) between the outermost pins and the cavity wall, mm" }),
			}),
			Type.Object({
				kind: Type.Literal("rectangle"),
				xMinMm: Type.Number(), xMaxMm: Type.Number(),
				yMinMm: Type.Number(), yMaxMm: Type.Number(),
			}),
		], { description: "The cavity in plan view, in the CAD file's coordinates" }),
		ports: Type.Array(
			Type.Object({
				id: Id,
				xMm: Type.Number({ description: "Port centre, CAD x coordinate, mm" }),
				yMm: Type.Number({ description: "Port centre, CAD y coordinate, mm" }),
				diameterMm: Positive("Port diameter, mm"),
			}),
			{ minItems: 2, description: "Openings in the cover; select each with { kind: 'port', id } and give it an inlet or outlet condition" },
		),
	}),
]);

// ---------------------------------------------------------------- materials

export const TemperatureTable = Type.Array(
	Type.Object({ temperatureC: Type.Number(), value: Type.Number() }),
	{ minItems: 2, description: "Piecewise-linear in temperature" },
);

export const Conductivity = Type.Union([
	Type.Object({ kind: Type.Literal("isotropic"), wPerMK: Positive("Thermal conductivity, W/(m·K)") }),
	Type.Object({
		kind: Type.Literal("isotropicTable"),
		wPerMK: TemperatureTable,
	}),
	Type.Object({
		kind: Type.Literal("orthotropic"),
		inPlaneWPerMK: Positive("In-plane conductivity, W/(m·K)"),
		throughPlaneWPerMK: Positive("Through-plane conductivity, W/(m·K)"),
		throughPlaneAxis: Vec3,
	}),
	Type.Object({
		kind: Type.Literal("tensor"),
		wPerMK: Type.Tuple([Vec3, Vec3, Vec3], { description: "Full 3x3 tensor, e.g. from an RVE study" }),
	}),
]);

const RecordedMaterialSource = Type.Union([
	Type.Object({ kind: Type.Literal("library"), libraryId: Type.String() }),
	Type.Object({
		kind: Type.Literal("measured"),
		method: Type.String({ description: "e.g. 'laser flash + DSC'" }),
		note: Type.Optional(Type.String()),
	}),
	Type.Object({ kind: Type.Literal("rveResult"), runId: Type.String() }),
]);

/** A reviewed local adoption retains the remote result as the source of thermal constants. */
export const MaterialSource = Type.Union([
	RecordedMaterialSource,
	Type.Object({
		kind: Type.Literal("collaboration"),
		resultId: Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" }),
		retainedSource: Type.Optional(RecordedMaterialSource),
	}),
]);

/** Linear elastic properties for warpage and stress (CalculiX). */
export const MechanicalProperties = Type.Object({
	youngsModulusGPa: Positive("Young's modulus, GPa"),
	poissonRatio: Type.Number({ minimum: 0, exclusiveMaximum: 0.5, description: "Poisson's ratio" }),
	ctePpmPerK: Type.Number({ description: "Coefficient of thermal expansion, ppm/K (10⁻⁶/K)" }),
	yieldStrengthMPa: Type.Optional(Positive("Yield strength, MPa; the elastic model warns when stresses exceed it, the elastic–plastic one (mechanics.plasticity) yields there (omit for brittle materials)")),
	tangentModulusGPa: Type.Optional(Type.Number({ minimum: 0, description: "Slope of the stress–strain curve after yield (linear hardening), GPa; 0 is perfectly plastic. Used with mechanics.plasticity." })),
	temperatureTable: Type.Optional(Type.Array(
		Type.Object({
			temperatureC: Type.Number(),
			youngsModulusGPa: Positive("Young's modulus at this temperature, GPa"),
			poissonRatio: Type.Optional(Type.Number({ minimum: 0, exclusiveMaximum: 0.5 })),
			ctePpmPerK: Type.Number({ description: "Instantaneous (tangent) CTE at this temperature, ppm/K; the app converts it to the mean CTE from the stress-free temperature that CalculiX takes" }),
			yieldStrengthMPa: Type.Optional(Positive("Yield strength at this temperature, MPa (give it on every row or none)")),
		}),
		{
			minItems: 2,
			description: "Temperature-dependent values, piecewise-linear between rows and constant beyond them; they replace the single values above in CalculiX (which still serve as the 25 °C summary). Polymers and solders soften strongly with temperature.",
		},
	)),
	creep: Type.Optional(Type.Object({
		law: Type.Literal("norton"),
		aPerMPaNPerS: Positive("A in ε̇ = A·σⁿ·exp(−Q/RT): creep rate in 1/s at 1 MPa (with the exponential), MPa⁻ⁿ·s⁻¹"),
		n: Positive("Stress exponent n"),
		activationEnergyKJPerMol: Type.Number({ minimum: 0, description: "Q, kJ/mol; 0 for no temperature dependence" }),
	}, { description: "Steady-state (Norton) creep with Arrhenius temperature dependence, for solders and soft metals; acts during the cycle's ramp and dwell times." })),
});

export const SolidMaterial = Type.Object({
	kind: Type.Literal("solid"),
	name: Type.String(),
	mechanical: Type.Optional(MechanicalProperties),
	emissivity: Type.Optional(Type.Number({
		minimum: 0,
		maximum: 1,
		description: "Surface emissivity for thermal radiation (physics.radiation 'fvDOM'). Set by the finish more than the material: polished copper 0.03, oxidised copper 0.6–0.8, nickel plating 0.1, anodised aluminium 0.8, black paint 0.95.",
	})),
	densityKgPerM3: Positive("Density, kg/m³"),
	specificHeatJPerKgK: Positive("Specific heat, J/(kg·K)"),
	conductivity: Conductivity,
	source: MaterialSource,
});


export const Material = Type.Union([SolidMaterial, FluidMaterial]);

// ---------------------------------------------------------------- boundaries

/** Where a condition applies. Face groups are picked by the user in the 3D viewer. */
export const Side = Type.Enum(["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"]);

export const Selector = Type.Union([
	Type.Object({
		kind: Type.Literal("domainFace"),
		face: Side,
	}),
	Type.Object({ kind: Type.Literal("faceGroup"), id: Id }),
	CadPatchSelector,
	Type.Object({ kind: Type.Literal("bodyExterior"), body: Id }),
	Type.Object({ kind: Type.Literal("port"), id: Id, description: Type.Optional(Type.String({ description: "A port of the coverPlate or internalChannels fluid domain" })) }),
	Type.Object({
		kind: Type.Literal("bodyFace"),
		body: Id,
		side: Side,
		description: Type.Optional(Type.String({
			description: "The body's flat outer faces at its extreme in this direction, e.g. zMin = 'the bottom of the chip'",
		})),
	}),
]);

export const Condition = Type.Union([
	Type.Object({
		kind: Type.Literal("inlet"),
		temperatureC: Type.Number(),
		turbulenceIntensity: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 0.5, description: "Turbulent flow only: velocity fluctuation as a fraction of the mean, default 0.05 (5 %)" })),
		flow: Type.Union([
			Type.Object({ kind: Type.Literal("velocity"), mPerS: Positive("Mean velocity, m/s") }),
			Type.Object({ kind: Type.Literal("volumetric"), litersPerMin: Positive("Flow rate, L/min") }),
			Type.Object({ kind: Type.Literal("mass"), kgPerS: Positive("Mass flow, kg/s") }),
		]),
	}),
	Type.Object({ kind: Type.Literal("outlet"), gaugePressurePa: Type.Number({ default: 0 }) }),
	Type.Object({
		kind: Type.Literal("opening"),
		ambientTemperatureC: Type.Number(),
		description: Type.Optional(Type.String({ description: "For natural convection: open boundary at ambient" })),
	}),
	Type.Object({ kind: Type.Literal("adiabatic") }),
	Type.Object({ kind: Type.Literal("fixedTemperature"), temperatureC: Type.Number() }),
	Type.Object({ kind: Type.Literal("heatFlux"), wPerM2: Type.Number() }),
	Type.Object({
		kind: Type.Literal("surfacePower"),
		powerW: Positive("Total power entering the selected solid surface, W; distributed uniformly over its resolved area"),
	}, { additionalProperties: false }),
	Type.Object({
		kind: Type.Literal("convective"),
		hWPerM2K: Positive("External heat transfer coefficient, W/(m²·K)"),
		ambientTemperatureC: Type.Number(),
	}),
	Type.Object({ kind: Type.Literal("symmetry") }),
]);

export const Boundary = Type.Object({ id: Id, where: Selector, condition: Condition });

export const HeatSource = Type.Object({
	id: Id,
	body: Id,
	powerW: Positive("Total heat generated in the body, W; use a surfacePower boundary for power applied to a surface"),
	profile: Type.Optional(Type.Array(
		Type.Object({ timeS: Type.Number({ minimum: 0 }), factor: Type.Number({ minimum: 0, description: "Multiplies powerW at this time" }) }),
		{ minItems: 2, maxItems: 500, description: "Transient runs only: the power over time as a factor of powerW, piecewise linear between points and constant beyond them, e.g. a 10 ms pulse [{0,1},{0.01,1},{0.0101,0}]" },
	)),
}, { additionalProperties: false });

/** Solid-fluid interfaces are always coupled. Solid-solid ones may add a resistance. */
export const Interface = Type.Object({
	between: Type.Tuple([Id, Id]),
	resistance: Type.Union([
		Type.Object({ kind: Type.Literal("perfectContact") }),
		Type.Object({ kind: Type.Literal("contactResistance"), m2KPerW: Positive("Area-specific contact resistance, m²·K/W") }),
		Type.Object({
			kind: Type.Literal("faceContactResistance"),
			sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$", description: "SHA-256 of the confirmed STEP source" }),
			faces: Type.Array(Type.Object({
				verticesM: Type.Array(Vec3, { minItems: 3, maxItems: 64, description: "Ordered vertices of one verified interface mesh face, in metres" }),
				m2KPerW: Type.Number({ minimum: 0, description: "Area-specific resistance on this face; explicit zero means ideal contact" }),
			}, { additionalProperties: false }), { minItems: 1, maxItems: 2_000_000 }),
		}, { additionalProperties: false }),
		Type.Object({
			kind: Type.Literal("thinLayer"),
			thicknessUm: Positive("Layer thickness, µm"),
			conductivityWPerMK: Positive("Layer conductivity, W/(m·K)"),
		}),
	]),
});

// ---------------------------------------------------------------- physics, mesh, outputs

export const Physics = Type.Object({
	time: Type.Union([
		Type.Object({ kind: Type.Literal("steady") }),
		Type.Object({ kind: Type.Literal("transient"), endTimeS: Positive("End time, s"), writeEveryS: Positive("Write interval, s") }),
	]),
	flowRegime: Type.Enum(["auto", "laminar", "turbulent"], {
		description: "'auto' picks from the Reynolds number and reports why; turbulent flow uses the k-ω SST model",
	}),
	gravity: Type.Union([
		Type.Object({ kind: Type.Literal("off") }),
		Type.Object({ kind: Type.Literal("on"), directionDown: Vec3 }),
	]),
	radiation: Type.Enum(["none", "P1", "fvDOM"], {
		description:
			"'fvDOM': thermal radiation between the parts and the walls through a transparent gas (air); every solid needs an emissivity, walls of the fluid region are black (emissivity 1). 'P1' is for absorbing gases and not available.",
	}),
	initialTemperatureC: Type.Number(),
});

export const Mesh = Type.Object({
	mesher: Type.Enum(["auto", "rectilinear", "gmsh", "extruded", "extrudedHex"], {
		description:
			"'auto': an exact hexahedral grid when every body is box-shaped, the extruded prism mesh for a coverPlate fluid domain, otherwise gmsh tetrahedra. 'extruded': coolant layer and pins as stacked prism layers (triangles in plan view), base as tetrahedra. 'extrudedHex': the same with mostly quadrilaterals in plan view, so mostly hexahedra and about half the cells.",
	}),
	resolution: Type.Enum(["coarse", "medium", "fine"]),
	maxCells: Type.Integer({ minimum: 1000, description: "Hard budget; the 32 GB Mac target is a few million" }),
	boundaryLayers: Type.Boolean({ description: "Finer cells next to the walls between coolant and parts: tetrahedra graded from a third of the coolant cell size at the wall; extruded layers clustered more strongly toward the floor and the cover" }),
	cellSizeMm: Type.Optional(Positive("Cell size in the coolant and next to it, mm; overrides resolution. Set by the user's mesh choice.")),
	layers: Type.Optional(Type.Integer({ minimum: 4, maximum: 60, description: "Extruded mesher: cell layers from the base to the cover" })),
	refinement: Type.Optional(Type.Number({ minimum: 0.25, maximum: 4, description: "Scales the number of cells across every length (1 = as chosen); set by a mesh-independence study, not by hand" })),
	junctionRepairs: Type.Optional(Type.Array(Type.Object({
		receiptFile: Type.String({ minLength: 1, maxLength: 1000, description: "Project-relative verified local junction receipt; assets are read from its sibling files" }),
		receiptSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	}), { minItems: 1, maxItems: 8 })),
	pairedReplacement: Type.Optional(Type.Object({
		receiptFile: Type.String({ minLength: 1, maxLength: 1000, description: "Project-relative independently verified paired native CAD revision" }),
		receiptSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	}, { additionalProperties: false })),
	cadBoundaryRefinement: Type.Optional(Type.Object({
		sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$", description: "Frozen STEP SHA-256 for this local CAD remesh" }),
		partitionMethod: Type.Optional(Type.Literal("source-shells", { description: "Construct the shared native partition once, preserving source surface supports; never re-fragment the imported result" })),
		repairNativeSolids: Type.Optional(Type.Boolean({description:"Reconstruct exact-invalid STEP solids on a private native copy before source-shell partition"})),
		sourceFaceProtections: Type.Optional(Type.Array(Type.Object({
			region: Id, originalBrepSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
			faces: Type.Array(Type.Integer({minimum:1}), {minItems:1, maxItems:10000, uniqueItems:true}),
		}), { minItems:1, maxItems:256, description:"Original native face numbers (one-based) whose supports and trims must survive source-solid repair" })),
		partitionWitnesses: Type.Optional(Type.Array(Type.Object({
			label: Type.String({ minLength: 1, maxLength: 100 }),
			point: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]),
			sourceRegions: Type.Array(Id, { maxItems: 2 }),
			expectedRegion: Id,
		}), { minItems: 1, maxItems: 256, description: "Source-bound exact material witnesses, SI metres; empty sourceRegions means a measured positive gap" })),
		scopes: Type.Array(Type.Object({
			regions: Type.Tuple([Id, Id]),
			min: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]),
			max: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]),
			size: Positive("Local shared CAD boundary cell size in metres"),
			thickness: Positive("Continuous local-to-background transition thickness in metres"),
		}), { minItems: 1, maxItems: 64 }),
		acceptance: Type.Object({
			volumeRelativeTolerance: Type.Number({ exclusiveMinimum: 0, maximum: 0.1 }),
			interfaceAreaRelativeTolerance: Type.Number({ exclusiveMinimum: 0, maximum: 0.1 }),
		}),
	}, { description: "Source-bound native tetrahedral boundary remesh; SI metres. Requires mesher gmsh and full strict acceptance." })),
	refinementZones: Type.Optional(
		Type.Array(
			Type.Object({
				id: Id,
				minMm: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]),
				maxMm: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]),
				cellSizeMm: Positive("Cell size inside the box, mm"),
				reason: Type.String({ maxLength: 300, description: "Why here, e.g. 'the hottest point of the last run', 'the inlet jet'" }),
			}),
			{ maxItems: 20, description: "Boxes (CAD frame) meshed finer: tetrahedral meshes only" },
		),
	),
});

/** How the solver runs on this computer. */
export const Execution = Type.Object({
	cores: Type.Integer({ minimum: 1, description: "Parallel solver processes; 1 runs serially" }),
});

export const Metric = Type.Enum([
	"maxTemperature",
	"averageTemperature",
	"thermalResistance",
	"heatTransferCoefficient",
	"nusseltNumber",
	"pressureDrop",
	"outletTemperature",
	"effectiveConductivity",
	"heatedSurfaceTemperature",
	"surfaceTemperatureSpread",
	"coolantTemperatureRise",
	"junctionToCaseResistance",
	"timResistance",
	"bondLineThickness",
	"warpage",
	"vonMisesStress",
	"interfaceStress",
	"residualWarpage",
	"residualStress",
	"plasticStrain",
	"probeTemperature",
	"peakTemperature",
]);

/**
 * A temperature sensor (thermocouple, RTD) or any point of interest, in the CAD file's coordinates.
 * With a measured value the run is compared with it: the report's measured-vs-simulated table and
 * the Sensors check.
 */
export const Probe = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 64, description: "Sensor label, e.g. 'TC3' or 'die centre'" }),
	pointMm: Vec3,
	measuredC: Type.Optional(Type.Number({ description: "Measured temperature at this point, °C (the statistic the test reports, e.g. steady-state mean)" })),
	uncertaintyK: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Measurement uncertainty, ± K (sensor accuracy plus placement)" })),
	note: Type.Optional(Type.String({ maxLength: 400, description: "Where the value comes from, e.g. 'test 2026-09-14, mean of last 10 min'" })),
});

export const Outputs = Type.Object({
	metrics: Type.Array(Metric, { minItems: 1 }),
	probes: Type.Array(Probe, { maxItems: 200 }),
});

/**
 * Warpage and stress: solids deform with temperature (CalculiX). Every solid then needs
 * `mechanical` properties. The assembly is stress-free at `referenceTemperatureC`. Lid stacks:
 * cover warpage; layer stacks: top warpage; CAD parts: flatness of the bottom face.
 */
export const Mechanics = Type.Object({
	referenceTemperatureC: Type.Number({ description: "Temperature at which the assembly is stress-free (e.g. room or assembly temperature), °C" }),
	temperatures: Type.Optional(Type.Enum(["calculix", "openfoam"], {
		description:
			"Which solver computes the temperatures the deformation follows. 'calculix' (default for solid-only lid and layer stacks): heat conduction with film coefficients, in one coupled step. 'openfoam' (always with a fluid region, e.g. air around a lid stack or coolant in a cold plate, and always for CAD parts): OpenFOAM solves the heat transfer, then the solid temperatures go to CalculiX for the stress step (CAD parts: on OpenFOAM's own solid mesh).",
	})),
	support: Type.Union([
		Type.Object({ kind: Type.Literal("free"), description: Type.Optional(Type.String({ description: "Held only against rigid-body motion; warps freely" })) }),
	]),
	plasticity: Type.Optional(Type.Boolean({
		description: "Elastic–plastic metals: parts whose material has a yield strength yield and harden (tangent modulus) instead of staying elastic. Needed to see permanent deformation and residual stress.",
	})),
	cycle: Type.Optional(Type.Object({
		roomTemperatureC: Type.Number({ description: "Temperature with the power off, °C" }),
		cycles: Type.Integer({ minimum: 1, maximum: 10, description: "Power-on / power-off cycles" }),
		rampMinutes: Type.Optional(Positive("Time to heat up or cool down, minutes (matters only with creep; default 10)")),
		hotDwellMinutes: Type.Optional(Positive("Time held at the operating temperatures, minutes (with creep; default 15)")),
		coldDwellMinutes: Type.Optional(Positive("Time held with the power off, minutes (with creep; default 15)")),
	}, {
		description: "Load history: from the stress-free state to room temperature, then operating and back to room `cycles` times. Reports the warpage and stress left at room temperature (permanent with plasticity) and the plastic strain per cycle.",
	})),
});

/** Microstructure scale: compute an effective conductivity tensor from an RVE. */
export const RveStudy = Type.Object({
	loadDirections: Type.Array(Type.Enum(["x", "y", "z"]), { minItems: 1, uniqueItems: true }),
	appliedDeltaTK: Positive("Temperature difference across the RVE, K"),
	exportAsMaterial: Type.Optional(Type.String({ description: "Save the result as a library material with this name" })),
});

export const Sweep = Type.Object({
	parameters: Type.Array(Type.Object({
		path: Type.String({ description: "JSON pointer into this spec, e.g. /materials/tim/conductivity/wPerMK" }),
		values: Type.Array(Type.Unknown(), { minItems: 2 }),
	}), { minItems: 1 }),
});

/** What a result is judged by: the study table's numbers, with units in their names. */
export const GoalQuantity = Type.Enum([
	"maxSurfaceC",
	"avgSurfaceC",
	"spreadK",
	"coolantRiseK",
	"pressureDropPa",
	"maxTemperatureC",
	"rJaKW",
	"rJcKW",
	"rTimKmm2W",
	"warpageUm",
	"maxVonMisesMPa",
	"residualWarpageUm",
	"plasticStrainPct",
], {
	description:
		"maxSurfaceC / avgSurfaceC: heated surface max / average (cold plates); spreadK: its spread; coolantRiseK; pressureDropPa between the ports; maxTemperatureC: hottest point (Tj of a lid stack); rJaKW, rJcKW: junction-to-ambient / -case; rTimKmm2W; warpageUm (peak-to-valley); maxVonMisesMPa (99th percentile); residualWarpageUm; plasticStrainPct",
});

/**
 * The user's targets: one objective and any number of limits, e.g. minimise maxSurfaceC with
 * pressureDropPa at most 20000. Every run and study row is judged against them; optimize uses them.
 */
export const Goals = Type.Object({
	objective: Type.Object({ quantity: GoalQuantity, sense: Type.Enum(["minimize", "maximize"]) }),
	limits: Type.Array(Type.Object({
		quantity: GoalQuantity,
		max: Type.Optional(Type.Number({ description: "At most this, in the quantity's unit" })),
		min: Type.Optional(Type.Number({ description: "At least this" })),
	})),
});

/** Every value the user did not state explicitly is recorded here and shown before running. */
export const Assumption = Type.Object({
	path: Type.String({ description: "JSON pointer of the assumed value" }),
	source: Type.Enum(["user", "default", "inferred"]),
	rationale: Type.String(),
});

// ---------------------------------------------------------------- the spec

export const SimulationSpec = Type.Object({
	schemaVersion: Type.Literal("0.1"),
	title: Type.String(),
	scale: Type.Enum(["device", "microstructure"]),
	runtime: Type.Object({ distribution: Type.Literal("esi"), version: Type.String({ pattern: "^v\\d{4}$" }) }),
	geometry: Geometry,
	fluidDomain: Type.Optional(FluidDomain),
	exteriorAir: Type.Optional(ExteriorAir),
	materials: Type.Record(Type.String(), Material),
	heatSources: Type.Array(HeatSource),
	boundaries: Type.Array(Boundary),
	interfaces: Type.Array(Interface),
	physics: Physics,
	mesh: Mesh,
	outputs: Outputs,
	rve: Type.Optional(RveStudy),
	execution: Type.Optional(Execution),
	mechanics: Type.Optional(Mechanics),
	sweep: Type.Optional(Sweep),
	goals: Type.Optional(Goals),
	assumptions: Type.Array(Assumption),
});

export type SimulationSpec = Static<typeof SimulationSpec>;
export type Material = Static<typeof Material>;
export type Condition = Static<typeof Condition>;
export type Assumption = Static<typeof Assumption>;
export type Geometry = Static<typeof Geometry>;
export type CadGeometry = Static<typeof CadGeometry>;
export type LayeredStack = Static<typeof LayeredStack>;
export type PlateInChannel = Static<typeof PlateInChannel>;
export type LidStack = Static<typeof LidStack>;
export type MechanicalProperties = Static<typeof MechanicalProperties>;
export type SolidMaterial = Static<typeof SolidMaterial>;
export type Boundary = Static<typeof Boundary>;
export type FluidDomain = Static<typeof FluidDomain>;
export type CoverPlate = Extract<FluidDomain, { kind: "coverPlate" }>;
export type Goals = Static<typeof Goals>;
export type Probe = Static<typeof Probe>;
export type GoalQuantity = Static<typeof GoalQuantity>;
