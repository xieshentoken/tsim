/**
 * Spec validation in two layers:
 *   1. schema   - types, ranges, required fields (TypeBox)
 *   2. semantic - cross-references and physics consistency a schema can't express
 *
 * Both produce plain-language messages; the agent relays them to the user.
 */
import { goalProblem } from "../engine/goals.ts";
import { Value } from "typebox/value";
import { SimulationSpec, type FluidMaterial } from "./schema.ts";
import { bodiesOf, faceGroupsOf } from "./bodies.ts";
import { kPolynomial } from "./tables.ts";
import { isAnisotropic, principalAxes } from "./anisotropy.ts";
import { fluidMaterialIssues } from "./fluid-properties.ts";
import { assertFaceContacts } from "./face-contact.ts";

export interface SpecIssue {
	level: "error" | "warning";
	path: string;
	message: string;
}

export function validateSpec(spec: unknown): SpecIssue[] {
	// Unknown source selectors used to pass TypeBox and silently become whole-body heating.
	// Explain the migration explicitly instead of reporting only "additional properties".
	const sources = (spec as { heatSources?: unknown } | null)?.heatSources;
	if (Array.isArray(sources)) {
		const unsupported = sources.flatMap((source, i) => source && typeof source === "object"
			? Object.keys(source).filter(key => !["id", "body", "powerW", "profile"].includes(key)).map(key => ({
				level: "error" as const, path: `/heatSources/${i}/${key}`,
				message: `Heat-source field '${key}' is unsupported. heatSources powerW is total heat generated throughout a solid body. For surface heating use a boundary with where and condition { kind: 'surfacePower', powerW }, or heatFlux in W/m².`,
			})) : []);
		if (unsupported.length > 0) return unsupported;
	}
	if (!Value.Check(SimulationSpec, spec)) {
		return Value.Errors(SimulationSpec, spec).map((e) => ({
			level: "error" as const,
			path: e.instancePath || "/",
			message: e.message,
		}));
	}
	return semanticIssues(spec);
}

function semanticIssues(spec: SimulationSpec): SpecIssue[] {
	const issues: SpecIssue[] = [];
	try { assertFaceContacts(spec); }
	catch (error) { issues.push({ level: "error", path: "/interfaces", message: error instanceof Error ? error.message : String(error) }); }
	const error = (path: string, message: string) => issues.push({ level: "error", path, message });
	const warn = (path: string, message: string) => issues.push({ level: "warning", path, message });

	const g = spec.geometry;
	const bodies = bodiesOf(g);
	const bodyIds = new Set(bodies.map((b) => b.id));
	const solidIds = bodies.filter((b) => b.role === "solid").map((b) => b.id);
	const hasFluid = spec.fluidDomain !== undefined || bodies.some((b) => b.role === "fluid");

	if (bodyIds.size !== bodies.length) error("/geometry", "Two bodies or layers share the same id.");
	for (const b of bodies) {
		const m = spec.materials[b.material];
		if (!m) error("/geometry", `'${b.id}' uses unknown material '${b.material}'.`);
		else if (b.role !== m.kind) error("/geometry", `'${b.id}' is a ${b.role} but material '${b.material}' is a ${m.kind}.`);
	}

	if (g.kind === "cad" && g.format === "stl" && !g.unitsConfirmedByUser) {
		error("/geometry/unitsConfirmedByUser", "STL files have no units. Ask the user to confirm the length unit.");
	}
	// A lid stack may sit in an enclosure of air (natural convection or forced air) that the app builds.
	const lidInAir = g.kind === "lidStack" && spec.fluidDomain?.kind === "enclosure";
	if (g.kind !== "cad" && spec.fluidDomain && !lidInAir) {
		error("/fluidDomain", g.kind === "lidStack" ? "A lid stack takes an 'enclosure' fluid domain (the air around it) or none." : "Parametric shapes define their own fluid region; remove fluidDomain.");
	}
	const fd = spec.fluidDomain;
	if (fd && fd.kind !== "fromCad") {
		const m = spec.materials[fd.material];
		if (!m) error("/fluidDomain/material", `Unknown material '${fd.material}'.`);
		else if (m.kind !== "fluid") error("/fluidDomain/material", `The coolant region needs a fluid material; '${fd.material}' is a solid.`);
		if (bodyIds.has(fd.material)) error("/fluidDomain/material", `The fluid region is named after its material '${fd.material}', which is also a body id; rename one of them.`);
	}
	if (spec.exteriorAir) {
		const air = spec.exteriorAir;
		if (g.kind !== "cad" || fd?.kind !== "internalChannels") error("/exteriorAir", "Exterior air requires closed CAD internalChannels; an assumed coverPlate has no physical lid or walls separating the fluids.");
		const material = spec.materials[air.material];
		if (!material || material.kind !== "fluid" || material.preset !== "air") error("/exteriorAir/material", "Exterior air needs a fluid material with preset 'air'.");
		if (bodyIds.has(air.material) || (fd && "material" in fd && fd.material === air.material)) error("/exteriorAir/material", "Exterior air needs a unique region name distinct from solids and coolant.");
		if (["rectilinear", "extruded", "extrudedHex"].includes(spec.mesh.mesher)) error("/mesh/mesher", "Multiple fluid regions require the Gmsh tetrahedral mesher.");
	}
	if (fd?.kind === "internalChannels") {
		if (g.kind !== "cad") error("/fluidDomain", "Internal channels belong to a STEP model.");
		else if (!g.bodies.some((b) => b.id === fd.hostBody && b.role === "solid")) error("/fluidDomain/hostBody", `'${fd.hostBody}' is not a solid body of this model.`);
		fd.ports.forEach((p, i) => {
			if (!(Math.hypot(...p.normal) > 0)) error(`/fluidDomain/ports/${i}/normal`, "The port's normal must not be the zero vector.");
		});
		if (spec.mesh.mesher === "rectilinear" || spec.mesh.mesher === "extruded" || spec.mesh.mesher === "extrudedHex") error("/mesh/mesher", "Internal channels are meshed with tetrahedra: use mesher 'auto' or 'gmsh'.");
	}
	const ports: Array<{ id: string }> = fd?.kind === "coverPlate" || fd?.kind === "internalChannels" ? fd.ports : [];
	if (fd?.kind === "internalChannels") {
		const ids = fd.ports.map((p) => p.id);
		fd.ports.forEach((p, i) => {
			if (ids.indexOf(p.id) !== i) error(`/fluidDomain/ports/${i}/id`, `Two ports are called '${p.id}'.`);
			const selected = spec.boundaries.filter((b) => b.where.kind === "port" && b.where.id === p.id);
			if (selected.length === 0) error(`/fluidDomain/ports/${i}`, `Port '${p.id}' has no condition; add a boundary { where: { kind: 'port', id: '${p.id}' } } with an inlet or outlet.`);
			if (selected.length > 1) error(`/fluidDomain/ports/${i}`, `Port '${p.id}' is selected by ${selected.length} boundaries; use one.`);
		});
	}
	if (fd?.kind === "coverPlate") {
		const ports = fd.ports;
		const portIds = ports.map((p) => p.id);
		portIds.forEach((id, i) => {
			if (portIds.indexOf(id) !== i) error(`/fluidDomain/ports/${i}/id`, `Two ports are called '${id}'.`);
		});
		const o = fd.outline;
		if (o.kind === "rectangle" && (o.xMaxMm <= o.xMinMm || o.yMaxMm <= o.yMinMm)) error("/fluidDomain/outline", "The cavity rectangle needs xMax > xMin and yMax > yMin.");
		if (o.kind === "rectangle") {
			ports.forEach((p, i) => {
				const r = p.diameterMm / 2;
				if (p.xMm - r < o.xMinMm || p.xMm + r > o.xMaxMm || p.yMm - r < o.yMinMm || p.yMm + r > o.yMaxMm) {
					error(`/fluidDomain/ports/${i}`, `Port '${p.id}' does not fit inside the cavity outline.`);
				}
			});
		}
		ports.forEach((p, i) => {
			ports.slice(i + 1).forEach((q) => {
				if (Math.hypot(p.xMm - q.xMm, p.yMm - q.yMm) < (p.diameterMm + q.diameterMm) / 2) error(`/fluidDomain/ports/${i}`, `Ports '${p.id}' and '${q.id}' overlap.`);
			});
			const selected = spec.boundaries.filter((b) => b.where.kind === "port" && b.where.id === p.id);
			if (selected.length === 0) error(`/fluidDomain/ports/${i}`, `Port '${p.id}' has no condition; add a boundary { where: { kind: 'port', id: '${p.id}' } } with an inlet or outlet.`);
			if (selected.length > 1) error(`/fluidDomain/ports/${i}`, `Port '${p.id}' is selected by ${selected.length} boundaries; use one.`);
		});
	}
	if ((spec.mesh.mesher === "extruded" || spec.mesh.mesher === "extrudedHex") && fd?.kind !== "coverPlate") error("/mesh/mesher", "The extruded mesher builds the coolant layer of a coverPlate fluid domain; use it with fluidDomain kind 'coverPlate'.");
	if (spec.mesh.layers !== undefined && fd?.kind !== "coverPlate") warn("/mesh/layers", "Layers only apply to the extruded mesher (coverPlate); ignored.");

	spec.heatSources.forEach((h, i) => {
		if (!solidIds.includes(h.body)) error(`/heatSources/${i}/body`, `Heat source '${h.id}' must sit in a solid body; '${h.body}' is not one.`);
	});

	spec.interfaces.forEach((itf, i) => {
		for (const id of itf.between) {
			if (!solidIds.includes(id)) error(`/interfaces/${i}`, `Interface resistance applies between solids only; '${id}' is not a solid body.`);
		}
	});

	// In an enclosure every outer face of the lid stack touches the air; conditions go on the enclosure's faces.
	const named = lidInAir ? undefined : faceGroupsOf(g);
	const ids = spec.boundaries.map((b) => b.id);
	ids.forEach((id, i) => {
		if (ids.indexOf(id) !== i) error(`/boundaries/${i}/id`, `Two boundaries are called '${id}'; ids name the mesh patches and must be unique.`);
		if (id === "exterior") error(`/boundaries/${i}/id`, "'exterior' is reserved for faces no boundary claims; choose another id.");
	});
	spec.boundaries.forEach((bc, i) => {
		const where = bc.where;
		if (where.kind === "cadPatch" && (g.kind !== "cad" || g.format !== "step" || bc.condition.kind !== "surfacePower")) {
			error(`/boundaries/${i}/where`, "A CAD patch preview selects a STEP solid surface for a surfacePower boundary.");
		}
		if (where.kind === "cadPatch" && spec.mesh.mesher === "rectilinear") {
			error(`/boundaries/${i}/where`, "A local CAD surface patch requires the tetrahedral or cover-plate prism mesher.");
		}
		if (bc.condition.kind === "surfacePower") {
			if (((where.kind === "bodyFace" || where.kind === "bodyExterior") && !solidIds.includes(where.body)) || where.kind === "domainFace" || where.kind === "port") {
				error(`/boundaries/${i}/where`, "Surface power must select an exposed solid face, not a fluid domain face or port.");
			}
			if (g.kind === "plateInChannel" && where.kind === "faceGroup" && where.id !== "plateBottom") error(`/boundaries/${i}/where`, "Surface power on this shape must select plateBottom.");
			if (g.kind === "layeredStack" && g.layers.length > 1 && where.kind === "faceGroup" && where.id === "sides") error(`/boundaries/${i}/where`, "Surface power on layered-stack sides spans several regions. Select top or bottom, or explicitly allocate power to separate surfaces.");
		}
		if ((where.kind === "bodyExterior" || where.kind === "bodyFace") && !bodyIds.has(where.body)) error(`/boundaries/${i}/where`, `Unknown body '${where.body}'.`);
		if (g.kind === "cad" && where.kind === "faceGroup") {
			if (!g.faceGroups?.some((x) => x.id === where.id)) error(`/boundaries/${i}/where`, `Face group '${where.id}' is not defined: pick the faces in the viewer or save them with save_face_group, which adds it to /geometry/faceGroups.`);
			else if (fd?.kind === "coverPlate") error(`/boundaries/${i}/where`, "Face groups are not available with the cover-plate (extruded) mesher yet; select the base's faces with bodyFace.");
			else if (spec.mesh.mesher === "rectilinear") error(`/boundaries/${i}/where`, "The box-grid mesher cannot follow picked faces; use mesher 'auto' or 'gmsh'.");
		}
		if (named) {
			if (where.kind !== "faceGroup") error(`/boundaries/${i}/where`, `Use a named face for this shape: ${named.join(", ")}.`);
			else if (!named.includes(where.id)) error(`/boundaries/${i}/where`, `'${where.id}' is not a face of this shape. Faces: ${named.join(", ")}.`);
		} else if (where.kind === "domainFace" && fd?.kind !== "enclosure" && fd?.kind !== "coverPlate" && !spec.exteriorAir && spec.scale === "device") {
			error(`/boundaries/${i}/where`, "Domain faces (xMin, ...) exist only when the app builds an enclosure or a cover-plate cavity.");
		}
		if (where.kind === "domainFace" && fd?.kind === "coverPlate" && where.face === "zMin") {
			error(`/boundaries/${i}/where`, "The cavity's zMin face is the base's top surface, which is coupled to the coolant; it takes no condition. zMax is the cover.");
		}
		if (where.kind === "port") {
			if (fd?.kind !== "coverPlate" && fd?.kind !== "internalChannels") error(`/boundaries/${i}/where`, "Port selectors need a coverPlate or internalChannels fluid domain.");
			else if (!ports.some((p) => p.id === where.id)) error(`/boundaries/${i}/where`, `No port '${where.id}'. Ports: ${ports.map((p) => p.id).join(", ")}.`);
			if (!["inlet", "outlet", "adiabatic"].includes(bc.condition.kind)) error(`/boundaries/${i}/condition`, "A port is an inlet or an outlet (or 'adiabatic' to close it).");
		}
	});
	if (named) {
		const used = new Set(spec.boundaries.flatMap((b) => (b.where.kind === "faceGroup" ? [b.where.id] : [])));
		const unset = named.filter((f) => !used.has(f));
		if (unset.length > 0) warn("/boundaries", `No condition on: ${unset.join(", ")}. These are treated as insulated walls.`);
	}
	if (lidInAir) {
		spec.boundaries.forEach((b, i) => {
			if (b.where.kind !== "domainFace") error(`/boundaries/${i}/where`, "In an enclosure the lid stack's faces all touch the air; put conditions on the enclosure's faces (domainFace xMin … zMax).");
		});
		const sides = spec.boundaries.flatMap((b) => (b.where.kind === "domainFace" ? [b.where.face] : []));
		sides.forEach((s, i) => sides.indexOf(s) !== i && error("/boundaries", `Two boundaries claim the enclosure face ${s}.`));
		const unset = ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"].filter((s) => !sides.includes(s as (typeof sides)[number]));
		if (unset.length > 0) warn("/boundaries", `No condition on the enclosure faces ${unset.join(", ")}; they are insulated walls.`);
	}

	const kinds = spec.boundaries.map((b) => b.condition.kind);
	if (hasFluid) {
		const forced = kinds.includes("inlet");
		// Natural convection: open to the surroundings, or a closed enclosure whose walls are held at
		// ambient (like the JEDEC still-air box).
		const closedBox = fd?.kind === "enclosure" && spec.boundaries.some((b) => b.where.kind === "domainFace" && (b.condition.kind === "fixedTemperature" || b.condition.kind === "convective"));
		const natural = kinds.includes("opening") || closedBox;
		if (forced && !kinds.includes("outlet")) error("/boundaries", "There is an inlet but no outlet.");
		if (!forced && !natural) error("/boundaries", "The fluid needs an inlet + outlet (forced flow), an opening, or enclosure walls held at ambient temperature (natural convection).");
		if (!forced && natural && spec.physics.gravity.kind === "off") error("/physics/gravity", "Natural convection needs gravity switched on.");
	}

	if (spec.heatSources.length === 0 && !kinds.some((k) => k === "heatFlux" || k === "surfacePower" || k === "fixedTemperature") && !spec.rve) {
		error("/heatSources", "Nothing heats or cools the model: add a heat source, a heat flux or a fixed temperature.");
	}
	const heatIn = spec.heatSources.length > 0 || spec.boundaries.some((b) => b.condition.kind === "surfacePower" || (b.condition.kind === "heatFlux" && b.condition.wPerM2 > 0));
	const heatOut = kinds.some((k) => k === "fixedTemperature" || k === "convective" || k === "outlet" || k === "opening");
	if (heatIn && !heatOut && spec.physics.time.kind === "steady") {
		error("/boundaries", "Heat goes in but has no way out, so a steady temperature never exists. Add a fixed temperature, convective cooling or a fluid outlet.");
	}

	if (spec.scale === "microstructure") {
		if (!spec.rve) error("/rve", "Microstructure studies need RVE load directions.");
		if (spec.mesh.maxCells > 5_000_000) warn("/mesh/maxCells", "Over 5 M cells is likely too much for a 32 GB Mac; consider cropping the RVE.");
	} else if (spec.rve) {
		error("/rve", "RVE settings only apply to microstructure-scale studies.");
	}

	// Validate the same material contract used by the library and deterministic generator.
	const inletC = spec.boundaries.flatMap(b => b.condition.kind === "inlet" ? [b.condition.temperatureC] : []);
	for (const [id, m] of Object.entries(spec.materials)) {
		if (m.kind !== "fluid") continue;
		for (const issue of fluidMaterialIssues(m)) issues.push({ level: issue.level, path: `/materials/${id}/${issue.field.replaceAll(".", "/")}`, message: issue.message });
		if (m.temperatureDependent) {
			const [lo, hi] = m.temperatureDependent.temperatureRangeC;
			const outside = [spec.physics.initialTemperatureC, ...inletC].find(t => t < lo || t > hi);
			if (outside !== undefined) error(`/materials/${id}/temperatureDependent/temperatureRangeC`, `Initial/inlet temperature ${outside} °C is outside '${m.name}' data range ${lo}–${hi} °C.`);
			warn(`/materials/${id}`, `Temperature-dependent liquid properties are valid only over ${lo}–${hi} °C. The run stops and results fail verification if sampled fluid temperatures leave this interval.`);
		} else if (m.preset !== "air" && m.preset !== "custom") {
			const far = inletC.find(t => Math.abs(t - 25) > 10);
			if (far !== undefined) warn(`/materials/${id}`, `'${m.name}' uses constant property values at 25 °C, but the inlet is at ${far} °C. Use a custom fluid with temperature-dependent data for this operating range.`);
		}
	}

	if (spec.mechanics) {
		if (g.kind === "plateInChannel") error("/mechanics", "Warpage and stress need a 3D shape: a lid stack, a layer stack or CAD parts.");
		if ((hasFluid || g.kind === "cad") && spec.mechanics.temperatures === "calculix") {
			error("/mechanics/temperatures", g.kind === "cad" ? "For CAD parts OpenFOAM computes the temperatures (CalculiX uses its mesh); use 'openfoam' (or leave it out)." : "With a fluid region OpenFOAM computes the temperatures; use 'openfoam' (or leave it out).");
		}
		if (g.kind === "cad" && spec.mesh.mesher === "extrudedHex") error("/mesh/mesher", "Warpage of CAD parts needs tetrahedra or prisms in the solids; the hexahedral extrusion has pyramids, which CalculiX has no element for.");
		const creeping = bodies.filter((b) => {
			const m = spec.materials[b.material];
			return m?.kind === "solid" && !!m.mechanical?.creep;
		});
		if (creeping.length > 0 && !spec.mechanics.cycle) warn("/mechanics/cycle", `'${creeping[0].material}' has creep data, which needs time to act: without mechanics.cycle (room temperature, cycles, ramp and dwell minutes) it is ignored and the part stays ${spec.mechanics.plasticity ? "elastic–plastic" : "elastic"}.`);
		const c = spec.mechanics.cycle;
		if (c && c.roomTemperatureC > spec.physics.initialTemperatureC + 200) warn("/mechanics/cycle/roomTemperatureC", "The power-off temperature looks high; it is the temperature the parts return to between cycles.");
		if (spec.mechanics.plasticity && !bodies.some((b) => {
			const m = spec.materials[b.material];
			return m?.kind === "solid" && m.mechanical?.yieldStrengthMPa !== undefined;
		})) warn("/mechanics/plasticity", "No material has a yield strength, so everything stays elastic.");
		for (const b of bodies) {
			const m = spec.materials[b.material];
			if (m?.kind === "solid" && !m.mechanical) {
				error(`/materials/${b.material}/mechanical`, `'${m.name}' needs mechanical properties (Young's modulus, Poisson's ratio, CTE) for warpage and stress; lookup_material has typical values.`);
			}
		}
	}
	if (spec.mechanics || g.kind === "lidStack") {
		spec.interfaces.forEach((itf, i) => {
			if (itf.resistance.kind !== "perfectContact") error(`/interfaces/${i}`, "Contact resistances between solids are not available with warpage/stress (CalculiX) yet; model the layer as a part (e.g. the TIM in a lid stack).");
		});
	}
	if (g.kind === "lidStack") {
		if (g.lid.xMm < g.die.xMm || g.lid.yMm < g.die.yMm) error("/geometry/lid", "The cover must be at least as large as the die.");
		const ins = g.lid.insert;
		if (ins && (ins.xMm > g.lid.xMm || ins.yMm > g.lid.yMm)) error("/geometry/lid/insert", "The insert must fit inside the cover.");
		if (ins && (ins.xMm === g.lid.xMm || ins.yMm === g.lid.yMm)) warn("/geometry/lid/insert", "The insert spans the whole cover in one direction; the cover is then two materials side by side.");
		if (g.tim.gapMm < 0.001) error("/geometry/tim/gapMm", "A gap below 1 µm cannot be meshed sensibly.");
		// Package (phase 3d).
		const sub = g.substrate;
		if (g.interconnect && !sub) error("/geometry/interconnect", "The interconnect (bumps and underfill) sits between the die and a substrate; add the substrate.");
		if (sub && (sub.xMm < g.die.xMm || sub.yMm < g.die.yMm)) error("/geometry/substrate", "The substrate must be at least as large as the die.");
		const foot = g.lid.foot;
		if (foot) {
			if (!sub || !g.adhesive) error("/geometry/lid/foot", "A lid foot stands on the substrate through an adhesive: add both (substrate, adhesive).");
			if (sub && (sub.xMm < g.lid.xMm || sub.yMm < g.lid.yMm)) error("/geometry/substrate", "With a lid foot the substrate must be at least as large as the cover.");
			if (g.lid.xMm - 2 * foot.widthMm <= g.die.xMm || g.lid.yMm - 2 * foot.widthMm <= g.die.yMm) error("/geometry/lid/foot/widthMm", "The foot would touch the die: the cover minus twice the foot width must be larger than the die.");
			const height = (g.interconnect?.thicknessMm ?? 0) + g.die.thicknessMm + g.tim.gapMm - (g.adhesive?.thicknessMm ?? 0);
			if (height <= 0) error("/geometry/adhesive/thicknessMm", "The adhesive is thicker than the space under the cover (interconnect + die + gap): the foot would have no height.");
		} else if (g.adhesive) error("/geometry/adhesive", "The adhesive bonds a lid foot to the substrate; add lid.foot or remove the adhesive.");
		if (spec.fluidDomain && foot) warn("/geometry/lid/foot", "The cavity inside the lid foot is an insulated void (sealed air conducts little); the air outside is computed.");
		if (!spec.heatSources.some((h) => h.body === g.die.id) && !spec.boundaries.some((b) => b.condition.kind === "heatFlux" || b.condition.kind === "surfacePower")) {
			warn("/heatSources", `No heat source in the die '${g.die.id}'; add { body: '${g.die.id}', powerW } for the chip's power.`);
		}
	}

	if (g.kind === "cad") {
		const ids = (g.faceGroups ?? []).map((x) => x.id);
		ids.forEach((id, i) => {
			if (ids.indexOf(id) !== i) error(`/geometry/faceGroups/${i}/id`, `Face group '${id}' is defined twice.`);
		});
	}

	// Mesh grading: boundary layers and refinement zones act in tetrahedral (and, for boundary
	// layers, extruded) meshes; the box grid and the parametric block meshes are uniform per block.
	const tetCapable = g.kind === "cad" && spec.mesh.mesher !== "rectilinear";
	if (spec.mesh.junctionRepairs && (!spec.mesh.cadBoundaryRefinement || g.kind !== "cad" || g.format !== "step" || spec.mesh.mesher !== "gmsh")) error("/mesh/junctionRepairs", "Verified junction grafts require source-bound CAD boundary remeshing and explicit material acceptance tolerances.");
	if (spec.mesh.cadBoundaryRefinement) {
		const path = "/mesh/cadBoundaryRefinement";
		if (g.kind !== "cad" || g.format !== "step" || spec.mesh.mesher !== "gmsh") error(path, "CAD boundary remeshing requires a STEP model with mesher 'gmsh'.");
		if (spec.mesh.cadBoundaryRefinement.partitionMethod === "source-shells" && fd?.kind !== "enclosure") error(`${path}/partitionMethod`, "Source-shell partition requires a plain enclosing fluid domain.");
		const known = new Set([...bodyIds, ...(fd && fd.kind !== "fromCad" ? [fd.material] : []), ...(spec.exteriorAir ? [spec.exteriorAir.material] : [])]);
		if (spec.mesh.cadBoundaryRefinement.repairNativeSolids && spec.mesh.cadBoundaryRefinement.partitionMethod !== "source-shells") error(`${path}/repairNativeSolids`, "Native solid repair requires source-shell partition.");
		const protectedRegions = new Set<string>();
		for (const protection of spec.mesh.cadBoundaryRefinement.sourceFaceProtections ?? []) {
			if (!spec.mesh.cadBoundaryRefinement.repairNativeSolids || !bodyIds.has(protection.region) || protectedRegions.has(protection.region))
				error(`${path}/sourceFaceProtections`, "Preserving original faces requires native solid repair and one entry per selected solid region.");
			protectedRegions.add(protection.region);
		}
		const witnessLabels = new Set<string>();
		for (const [i, witness] of (spec.mesh.cadBoundaryRefinement.partitionWitnesses ?? []).entries()) {
			if (spec.mesh.cadBoundaryRefinement.partitionMethod !== "source-shells") error(`${path}/partitionWitnesses`, "Native partition witnesses require the source-shell partition method.");
			if (witnessLabels.has(witness.label) || new Set(witness.sourceRegions).size !== witness.sourceRegions.length || witness.sourceRegions.some(region => !bodyIds.has(region)) || !known.has(witness.expectedRegion) || (witness.sourceRegions.length > 0 && !witness.sourceRegions.includes(witness.expectedRegion))) error(`${path}/partitionWitnesses/${i}`, "Select a unique witness label and existing source regions; an overlap owner must be one of those regions.");
			witnessLabels.add(witness.label);
		}
		for (const [i, scope] of spec.mesh.cadBoundaryRefinement.scopes.entries()) {
			if (scope.regions[0] === scope.regions[1] || scope.regions.some(region => !known.has(region))) error(`${path}/scopes/${i}/regions`, "Select two distinct existing material regions.");
			if (scope.min.some((value, axis) => value >= scope.max[axis])) error(`${path}/scopes/${i}`, "Local CAD remesh bounds require min < max along each axis.");
		}
	}
	(spec.mesh.refinementZones ?? []).forEach((z, i) => {
		if (z.minMm.some((v, k) => v >= z.maxMm[k])) error(`/mesh/refinementZones/${i}`, `Zone '${z.id}' needs min < max in x, y and z.`);
		if (!tetCapable) warn(`/mesh/refinementZones/${i}`, "Refinement zones act only in tetrahedral meshes of STEP models; this mesh ignores them.");
		else if (fd?.kind === "coverPlate" && (spec.mesh.mesher === "extruded" || spec.mesh.mesher === "auto")) warn(`/mesh/refinementZones/${i}`, "The extruded cover-plate mesher ignores refinement zones; use the tetrahedral mesher (mesher 'gmsh') to refine a box.");
	});
	if (spec.mesh.boundaryLayers && !(g.kind === "cad" && spec.mesh.mesher !== "rectilinear" && fd && fd.kind !== "fromCad")) warn("/mesh/boundaryLayers", "Boundary-layer grading needs a coolant or air region the app meshes with tetrahedra or extruded layers; this mesh ignores it.");

	// Power profiles act over time: transient runs only, at non-negative, increasing times.
	spec.heatSources.forEach((h, i) => {
		if (!h.profile) return;
		if (spec.physics.time.kind !== "transient") error(`/heatSources/${i}/profile`, "A power profile needs a transient run (physics.time kind 'transient'); a steady run uses powerW.");
		const t = h.profile.map((p) => p.timeS);
		if (t.some((x, k) => k > 0 && x <= t[k - 1])) error(`/heatSources/${i}/profile`, "Profile times must increase from point to point.");
	});
	if (spec.physics.time.kind === "transient") {
		const tt = spec.physics.time;
		if (tt.writeEveryS > tt.endTimeS) error("/physics/time/writeEveryS", "The write interval is longer than the run.");
		if (tt.endTimeS / Math.min(tt.writeEveryS, tt.endTimeS / 200) > 200_000) warn("/physics/time/endTimeS", "Over 200 000 time steps: a long run on this computer; a longer write interval allows larger steps.");
	}

	// Anisotropic conductivity: a usable axis or tensor, and body axes only on orthotropic materials.
	for (const [id, m] of Object.entries(spec.materials)) {
		if (m.kind !== "solid" || !isAnisotropic(m.conductivity)) continue;
		try {
			principalAxes(m.conductivity);
		} catch (e) {
			error(`/materials/${id}/conductivity`, (e as Error).message);
		}
	}
	if (g.kind === "cad") {
		g.bodies.forEach((b, i) => {
			if (!b.throughPlaneAxis) return;
			const m = spec.materials[b.material];
			if (m?.kind !== "solid" || m.conductivity.kind !== "orthotropic") error(`/geometry/bodies/${i}/throughPlaneAxis`, `A body axis turns an orthotropic material; '${b.material}' is ${m?.kind === "solid" ? `${m.conductivity.kind}` : "not a solid"}.`);
			else if (!(Math.hypot(...b.throughPlaneAxis) > 0)) error(`/geometry/bodies/${i}/throughPlaneAxis`, "The axis must not be the zero vector.");
		});
	}

	// Temperature tables (phase 3b).
	for (const [id, m] of Object.entries(spec.materials)) {
		if (m.kind !== "solid") continue;
		const tables: Array<[string, number[]]> = [];
		if (m.conductivity.kind === "isotropicTable") {
			tables.push([`/materials/${id}/conductivity/wPerMK`, m.conductivity.wPerMK.map((p) => p.temperatureC)]);
			if (m.conductivity.wPerMK.some((p) => p.value <= 0)) error(`/materials/${id}/conductivity/wPerMK`, "Conductivities must be positive.");
			// OpenFOAM takes k(T) as a polynomial: refuse tables it cannot follow before a run.
			if (hasFluid || g.kind === "cad" || g.kind === "plateInChannel" || spec.mechanics?.temperatures === "openfoam" || (!spec.mechanics && g.kind !== "lidStack")) {
				try {
					kPolynomial(m.name, m.conductivity.wPerMK);
				} catch (e) {
					error(`/materials/${id}/conductivity/wPerMK`, (e as Error).message);
				}
			}
		}
		const tt = m.mechanical?.temperatureTable;
		if (tt) {
			tables.push([`/materials/${id}/mechanical/temperatureTable`, tt.map((r) => r.temperatureC)]);
			const withYield = tt.filter((r) => r.yieldStrengthMPa !== undefined).length;
			if (withYield > 0 && withYield < tt.length) error(`/materials/${id}/mechanical/temperatureTable`, "Give a yield strength on every row of the temperature table or on none.");
		}
		for (const [path, temps] of tables) if (new Set(temps).size !== temps.length) error(path, "Two rows have the same temperature.");
	}

	if (spec.physics.radiation !== "none") {
		const gases = Object.values(spec.materials).filter((m) => m.kind === "fluid" && m.preset === "air");
		if (spec.physics.radiation === "P1") error("/physics/radiation", "P1 radiation is for absorbing gases (flames, hot gases); for air use 'fvDOM'.");
		else if (!hasFluid) error("/physics/radiation", "Radiation is modelled through a gas around the parts; there is no fluid region. With film coefficients, include radiation in h.");
		else if (gases.length === 0) error("/physics/radiation", "Radiation is modelled through air only; liquids absorb thermal radiation within a fraction of a millimetre.");
		for (const b of bodies) {
			const m = spec.materials[b.material];
			if (m?.kind === "solid" && m.emissivity === undefined) error(`/materials/${b.material}/emissivity`, `'${m.name}' needs a surface emissivity for radiation (it depends on the finish, e.g. polished copper 0.03, oxidised 0.7).`);
		}
	}

	if (spec.sweep) {
		spec.sweep.parameters.forEach((p, i) => {
			if (!Value.Pointer.Has(spec, p.path)) error(`/sweep/parameters/${i}/path`, `'${p.path}' does not point at a value in this spec.`);
		});
	}

	if (spec.goals) {
		const all = [spec.goals.objective.quantity, ...spec.goals.limits.map((l) => l.quantity)];
		for (const q of new Set(all)) {
			const problem = goalProblem(spec, q);
			if (problem) error("/goals", `${problem}.`);
		}
		spec.goals.limits.forEach((l, i) => {
			if (l.max === undefined && l.min === undefined) error(`/goals/limits/${i}`, "A limit needs max or min.");
			if (l.max !== undefined && l.min !== undefined && l.min > l.max) error(`/goals/limits/${i}`, "min is above max.");
		});
		if (spec.goals.limits.some((l) => l.quantity === spec.goals!.objective.quantity)) warn("/goals", "The objective is also limited; that is fine (e.g. minimise Tj but stay under 105 °C), just make sure it is meant.");
	}
	return issues;
}
