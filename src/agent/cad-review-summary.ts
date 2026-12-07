import type { CadRevision } from "../collaboration/cad.ts";
import type { SimulationSpec, SolidMaterial } from "../spec/schema.ts";

const faceAxis = { xMin: 0, xMax: 0, yMin: 1, yMax: 1, zMin: 2, zMax: 2 } as const;
const axes = ["X", "Y", "Z"] as const;
const geometryNumber = (value: number) => String(Number(value.toPrecision(12)));

function conductivityText(conductivity: SolidMaterial["conductivity"]): string {
	switch (conductivity.kind) {
		case "isotropic": return `${conductivity.wPerMK} W/(m·K)`;
		case "isotropicTable": return conductivity.wPerMK.map(point => `${point.value} W/(m·K) at ${point.temperatureC} °C`).join(", ");
		case "orthotropic": return `${conductivity.inPlaneWPerMK} in plane, ${conductivity.throughPlaneWPerMK} through plane along [${conductivity.throughPlaneAxis.join(", ")}] W/(m·K)`;
		case "tensor": return `tensor ${JSON.stringify(conductivity.wPerMK)} W/(m·K)`;
	}
}

/** Describe only the current CAD mapping and the saved inspection of that STEP. */
export function cadReviewSummary(spec: SimulationSpec, revision: CadRevision): string {
	const { geometry, mesh } = spec;
	if (geometry.kind !== "cad" || geometry.format !== "step" || geometry.file !== revision.file || geometry.units !== revision.units ||
		geometry.bodies.length !== revision.bodies.length || spec.physics.time.kind !== "steady") {
		throw new Error("The current CAD setup does not match its saved STEP inspection.");
	}
	const measurements = new Map(revision.bodies.map(body => [body.cadName, body]));
	const mapped = new Map<string, { cadName: string; measured: CadRevision["bodies"][number] }>();
	const materials = new Map<string, SolidMaterial>();
	const parts = geometry.bodies.map(body => {
		const measured = measurements.get(body.cadName);
		if (!measured || body.role !== "solid" || mapped.has(body.id)) {
			throw new Error("The current CAD body mapping does not match the saved STEP inspection.");
		}
		measurements.delete(body.cadName);
		mapped.set(body.id, { cadName: body.cadName, measured });
		const material = spec.materials[body.material];
		if (material?.kind !== "solid") throw new Error(`Select a solid material for ${body.cadName} before reviewing.`);
		materials.set(body.material, material);
		const dimensions = measured.maxMm.map((max, axis) => geometryNumber(max - measured.minMm[axis]));
		return `${body.cadName} (${body.id}) · ${dimensions.join(" × ")} mm (X × Y × Z) · ${material.name} (${body.material})`;
	});
	const bodyFor = (id: string) => {
		const body = mapped.get(id);
		if (!body) throw new Error("The current CAD setup refers to an unmapped solid.");
		return body;
	};
	const properties = [...materials].map(([id, material]) =>
		`${material.name} (${id}) · conductivity ${conductivityText(material.conductivity)} · density ${material.densityKgPerM3} kg/m³ · specific heat ${material.specificHeatJPerKgK} J/(kg·K)`,
	);
	const temperatures = spec.boundaries.map(({ where, condition }) => {
		if (where.kind !== "bodyFace" || condition.kind !== "fixedTemperature") {
			throw new Error("The CAD review requires a fixed temperature on an inspected solid face.");
		}
		const { cadName, measured } = bodyFor(where.body);
		const axis = faceAxis[where.side];
		const position = (where.side.endsWith("Max") ? measured.maxMm : measured.minMm)[axis];
		return `${cadName} (${where.body}) · ${where.side} (${axes[axis]} = ${geometryNumber(position)} mm) held at ${condition.temperatureC} °C`;
	});
	const power = spec.heatSources.map(({ body, powerW }) => `${bodyFor(body).cadName} (${body}) · ${powerW} W generated in the solid`);
	const contacts = spec.interfaces.map(({ between: [first, second], resistance }) => {
		if (resistance.kind !== "perfectContact") throw new Error("The CAD review supports perfect thermal contacts.");
		return `${bodyFor(first).cadName} (${first}) ↔ ${bodyFor(second).cadName} (${second}) · perfect thermal contact`;
	});
	const meshValues = [mesh.mesher, mesh.resolution, mesh.cellSizeMm === undefined ? undefined : `${mesh.cellSizeMm} mm cell size`,
		mesh.layers === undefined ? undefined : `${mesh.layers} layers`, `${mesh.maxCells} cell limit`, `${spec.execution?.cores ?? 1} solver cores`];
	return [
		"Steady heat conduction through the mapped STEP solids.", ...parts, ...properties,
		...temperatures, ...(power.length ? power : ["No heat generated in the solids."]), ...contacts,
		"Outer faces without a fixed temperature are insulated.",
		`Initial temperature ${spec.physics.initialTemperatureC} °C.`,
		`Mesh · ${meshValues.filter(Boolean).join(" · ")}`,
	].join("\n");
}
