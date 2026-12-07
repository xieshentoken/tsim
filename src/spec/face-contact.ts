import type { SimulationSpec } from "./schema.ts";

export type FaceContactResistance = Extract<SimulationSpec["interfaces"][number]["resistance"], { kind: "faceContactResistance" }>;

/** Cyclic order and orientation may differ between regions; vertex identity and polygon edges may not. */
export function contactFaceKey(vertices: number[][]): string {
	if (vertices.length < 3 || vertices.length > 64 || vertices.some(v => v.length !== 3 || v.some(x => !Number.isFinite(x))))
		throw new Error("A contact face needs 3–64 finite three-dimensional vertices in metres.");
	const points = vertices.map(v => v.map(x => Object.is(x, -0) ? 0 : x).join(","));
	if (new Set(points).size !== points.length) throw new Error("A contact face has repeated vertices.");
	const normal = [0, 0, 0];
	for (let i = 1; i < vertices.length - 1; i++) {
		const a = vertices[i].map((x, j) => x - vertices[0][j]);
		const b = vertices[i + 1].map((x, j) => x - vertices[0][j]);
		normal[0] += a[1] * b[2] - a[2] * b[1];
		normal[1] += a[2] * b[0] - a[0] * b[2];
		normal[2] += a[0] * b[1] - a[1] * b[0];
	}
	if (!(Math.hypot(...normal) > 0)) throw new Error("A contact face has no measurable area.");
	const rotations = (p: string[]) => p.map((_, i) => [...p.slice(i), ...p.slice(0, i)].join(";"));
	return [...rotations(points), ...rotations([...points].reverse())].sort()[0];
}

export function faceContactValues(resistance: FaceContactResistance): Map<string, number> {
	if (!/^[a-f0-9]{64}$/.test(resistance.sourceSha256) || !Array.isArray(resistance.faces) || !resistance.faces.length || resistance.faces.length > 2_000_000)
		throw new Error("Face contact resistance needs a STEP source identity and complete face coverage.");
	const values = new Map<string, number>();
	for (const face of resistance.faces) {
		if (!Number.isFinite(face.m2KPerW) || face.m2KPerW < 0) throw new Error("Face contact resistance must be finite and non-negative.");
		const key = contactFaceKey(face.verticesM);
		if (values.has(key)) throw new Error("Duplicate geometry in face contact resistance.");
		values.set(key, face.m2KPerW);
	}
	return values;
}

export function assertFaceContacts(spec: SimulationSpec, sourceSha256?: string) {
	for (const entry of spec.interfaces) {
		if (entry.resistance.kind !== "faceContactResistance") continue;
		if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || spec.mechanics)
			throw new Error("Face contact resistance requires a STEP thermal case without mechanics.");
		const [a, b] = entry.between;
		if (a === b || spec.interfaces.filter(i => i.between.includes(a) && i.between.includes(b)).length !== 1)
			throw new Error(`Face contact interface ${a} ↔ ${b} must have one unambiguous resistance definition.`);
		const geometry = spec.geometry;
		if (entry.between.some(id => !geometry.bodies.some(body => body.id === id && body.role === "solid")))
			throw new Error(`Face contact interface ${a} ↔ ${b} requires two solid bodies.`);
		faceContactValues(entry.resistance);
		if (sourceSha256 !== undefined && entry.resistance.sourceSha256 !== sourceSha256)
			throw new Error(`Face contact interface ${a} ↔ ${b} belongs to a different STEP source.`);
	}
}
