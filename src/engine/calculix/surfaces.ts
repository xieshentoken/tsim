/**
 * CalculiX results → surfaces for the 3D viewer: every outer face of the hexahedral mesh,
 * grouped by part and face name, each quadratic face as six triangles through its corner and
 * mid-side nodes. Points carry temperature, displacement and von Mises stress (nodal values
 * averaged over the elements at a node, so stresses blur across a material boundary: the
 * metrics use integration points instead).
 */
import type { SurfaceBundle, SurfacePatch } from "../surfaces.ts";
import type { CcxRun } from "./analysis.ts";
import { faceNodes } from "./deck.ts";
import { vonMises } from "./results.ts";

export function ccxSurfaces(r: CcxRun): SurfaceBundle {
	const groups = new Map<string, { part: string; group: string; faces: Array<{ elem: number; face: 1 | 2 | 3 | 4 | 5 | 6 }> }>();
	for (const x of r.mesh.exterior) {
		const part = r.mesh.parts[r.mesh.elementPart[x.elem - 1]];
		const key = `${part}\u0000${x.group}`;
		if (!groups.has(key)) groups.set(key, { part, group: x.group, faces: [] });
		groups.get(key)!.faces.push({ elem: x.elem, face: x.face });
	}
	const hasU = !!r.frd.displacement;
	const hasS = !!r.frd.stress;
	const patches: SurfacePatch[] = [];
	let lo = Infinity;
	let hi = -Infinity;
	for (const { part, group, faces } of groups.values()) {
		const local = new Map<number, number>();
		const pos: number[] = [];
		const tris: number[] = [];
		const T: number[] = [];
		const um: number[] = [];
		const uz: number[] = [];
		const vm: number[] = [];
		const disp: number[] = [];
		const vertex = (n: number) => {
			let v = local.get(n);
			if (v !== undefined) return v;
			v = local.size;
			local.set(n, v);
			const k = r.frd.index.get(n)!;
			pos.push(r.mesh.nodes[3 * (n - 1)], r.mesh.nodes[3 * (n - 1) + 1], r.mesh.nodes[3 * (n - 1) + 2]);
			const t = r.frd.temperature![k];
			T.push(t);
			lo = Math.min(lo, t);
			hi = Math.max(hi, t);
			if (hasU) {
				const [ux, uy, uzv] = [0, 1, 2].map((c) => r.frd.displacement![3 * k + c]);
				disp.push(ux * 1000, uy * 1000, uzv * 1000);
				um.push(Math.hypot(ux, uy, uzv) * 1e6);
				uz.push(uzv * 1e6);
			}
			if (hasS) {
				const s = r.frd.stress!.subarray(6 * k, 6 * k + 6);
				// frd order: sxx syy szz sxy syz szx → vonMises takes sxx syy szz sxy sxz syz.
				vm.push(vonMises([s[0], s[1], s[2], s[3], s[5], s[4]]) / 1e6);
			}
			return v;
		};
		for (const { elem, face } of faces) {
			const [c1, c2, c3, c4, m12, m23, m34, m41] = faceNodes(r.mesh, elem, face).map(vertex);
			tris.push(c1, m12, m41, m12, c2, m23, m23, c3, m34, m34, c4, m41, m12, m23, m34, m12, m34, m41);
		}
		const fields: Record<string, Float32Array> = {};
		if (hasU) {
			fields.displacementUm = Float32Array.from(um);
			fields.uzUm = Float32Array.from(uz);
		}
		if (hasS) fields.vonMisesMPa = Float32Array.from(vm);
		patches.push({
			region: part,
			regionKind: "solid",
			patch: group,
			role: "boundary",
			positionsMm: Float32Array.from(pos),
			triangles: Uint32Array.from(tris),
			temperatureC: Float32Array.from(T),
			fields,
			displacementMm: hasU ? Float32Array.from(disp) : undefined,
		});
	}
	return {
		time: "steady",
		twoD: false,
		patches,
		rangeC: [lo, hi],
		fields: [
			...(hasU ? [{ id: "displacementUm", label: "Displacement", unit: "µm" }, { id: "uzUm", label: "Vertical displacement", unit: "µm" }] : []),
			...(hasS ? [{ id: "vonMisesMPa", label: "von Mises stress", unit: "MPa" }] : []),
		],
	};
}
