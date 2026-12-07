/**
 * Anisotropic conductivity: the tensor in the model's axes, its principal axes, and the
 * conductivity along z.
 *
 *   orthotropic  in-plane k in every direction normal to the through-plane axis, through-plane k
 *                along it (a sheet, a laminate, an aligned-filler pad: transversely isotropic). A
 *                CAD body may turn the axis (Body.throughPlaneAxis): one material, several sheets.
 *   tensor       a full symmetric 3×3 tensor (an RVE result), principal axes by Jacobi rotation.
 *
 * Solvers take principal values with an orientation: OpenFOAM's constAnIso transport in a
 * cartesian coordinate system (e1, e3), CalculiX *CONDUCTIVITY, TYPE=ORTHO with *ORIENTATION.
 * 1D references are exact only when z is a principal axis (no off-diagonal xz, yz terms): then
 * heat entering along z stays along z.
 */
import type { SimulationSpec, SolidMaterial } from "./schema.ts";
import { kNominal } from "./tables.ts";

export type V3 = [number, number, number];
type Conductivity = SolidMaterial["conductivity"];
type M3 = [V3, V3, V3];

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
	const l = Math.hypot(...a);
	if (!(l > 0)) throw new Error("A conductivity axis must not be the zero vector.");
	return [a[0] / l, a[1] / l, a[2] / l];
};

export const isAnisotropic = (c: Conductivity) => c.kind === "orthotropic" || c.kind === "tensor";

/** A unit vector normal to n: the model axis least aligned with n, made orthogonal. */
function normalTo(n: V3): V3 {
	const axes: V3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
	const a = axes.sort((p, q) => Math.abs(dot(p, n)) - Math.abs(dot(q, n)))[0];
	const d = dot(a, n);
	return norm([a[0] - d * n[0], a[1] - d * n[1], a[2] - d * n[2]]);
}

/** The body's own axis, if its entry turns the material's (CAD bodies only). */
export function bodyAxis(spec: SimulationSpec, bodyId: string): V3 | undefined {
	if (spec.geometry.kind !== "cad") return undefined;
	const a = spec.geometry.bodies.find((b) => b.id === bodyId)?.throughPlaneAxis;
	return a ? [a[0], a[1], a[2]] : undefined;
}

/** Principal conductivities k[i] along e1, e2 = e3 × e1, e3; undefined for isotropic kinds. */
export function principalAxes(c: Conductivity, axis?: V3): { k: V3; e1: V3; e3: V3 } | undefined {
	if (c.kind === "orthotropic") {
		const e3 = norm(axis ?? (c.throughPlaneAxis as V3));
		return { k: [c.inPlaneWPerMK, c.inPlaneWPerMK, c.throughPlaneWPerMK], e1: normalTo(e3), e3 };
	}
	if (c.kind === "tensor") {
		if (axis) throw new Error("A full conductivity tensor carries its own axes; a body axis cannot turn it.");
		const { values, vectors } = symmetricEigen(c.wPerMK as M3);
		if (values.some((v) => !(v > 0))) throw new Error(`The conductivity tensor is not positive definite (principal values ${values.map((v) => v.toPrecision(4)).join(", ")} W/(m·K)).`);
		const e1 = norm(vectors[0]);
		const e3 = norm(cross(e1, norm(vectors[1])));
		return { k: values, e1, e3 };
	}
	return undefined;
}

/** The conductivity tensor in the model's axes, W/(m·K); a k(T) table at 25 °C. */
export function conductivityTensor(c: Conductivity, axis?: V3): M3 {
	const p = principalAxes(c, axis);
	if (!p) {
		const k = kNominal(c);
		return [[k, 0, 0], [0, k, 0], [0, 0, k]];
	}
	const e2 = cross(p.e3, p.e1);
	const E = [p.e1, e2, p.e3];
	const K: M3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
	for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) K[i][j] = E.reduce((s, e, n) => s + p.k[n] * e[i] * e[j], 0);
	return K;
}

/**
 * Conductivity through a layer normal to z, and in its plane: kz = K_zz, kxy = √(K_xx·K_yy).
 * `zPrincipal`: z is a principal axis, so 1D conduction along z is exact with kz.
 */
export function zConductivity(c: Conductivity, axis?: V3): { kz: number; kxy: number; zPrincipal: boolean } {
	const K = conductivityTensor(c, axis);
	const scale = Math.max(...K.map((r, i) => r[i]));
	return { kz: K[2][2], kxy: Math.sqrt(K[0][0] * K[1][1]), zPrincipal: Math.abs(K[0][2]) <= 1e-9 * scale && Math.abs(K[1][2]) <= 1e-9 * scale };
}

/** The isotropic stand-in along z for 1D formulas (isotropic kinds unchanged). */
export function alongZ(c: Conductivity, axis?: V3): Conductivity {
	return isAnisotropic(c) ? { kind: "isotropic", wPerMK: zConductivity(c, axis).kz } : c;
}

/**
 * A plate that spreads heat, as an isotropic plate: z' = z·√(kxy/kz) turns
 * kxy(Txx + Tyy) + kz·Tzz = 0 into Laplace's equation, with every z-face flux carried by
 * √(kxy·kz). Exact for a transversely isotropic plate whose axis is z.
 */
export function equivalentPlate(c: Conductivity, thicknessM: number, axis?: V3): { k: number; thicknessM: number } {
	if (!isAnisotropic(c)) return { k: kNominal(c), thicknessM };
	const { kz, kxy } = zConductivity(c, axis);
	return { k: Math.sqrt(kxy * kz), thicknessM: thicknessM * Math.sqrt(kxy / kz) };
}

/** Eigenvalues (ascending) and unit eigenvectors of a symmetric 3×3 matrix by cyclic Jacobi rotations. */
export function symmetricEigen(m: M3): { values: V3; vectors: [V3, V3, V3] } {
	const a = m.map((r) => [...r]) as number[][];
	for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
		if (Math.abs(a[i][j] - a[j][i]) > 1e-9 * Math.max(1, Math.abs(a[i][j]))) throw new Error("The conductivity tensor must be symmetric.");
	}
	const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
	for (let sweep = 0; sweep < 50; sweep++) {
		const off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
		if (off < 1e-15 * (Math.abs(a[0][0]) + Math.abs(a[1][1]) + Math.abs(a[2][2]))) break;
		for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
			if (Math.abs(a[p][q]) < 1e-300) continue;
			const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
			const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
			const c = 1 / Math.sqrt(t * t + 1);
			const s = t * c;
			for (let k = 0; k < 3; k++) {
				const akp = a[k][p];
				const akq = a[k][q];
				a[k][p] = c * akp - s * akq;
				a[k][q] = s * akp + c * akq;
			}
			for (let k = 0; k < 3; k++) {
				const apk = a[p][k];
				const aqk = a[q][k];
				a[p][k] = c * apk - s * aqk;
				a[q][k] = s * apk + c * aqk;
			}
			for (let k = 0; k < 3; k++) {
				const vkp = v[k][p];
				const vkq = v[k][q];
				v[k][p] = c * vkp - s * vkq;
				v[k][q] = s * vkp + c * vkq;
			}
		}
	}
	const order = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j]);
	return { values: order.map((i) => a[i][i]) as V3, vectors: order.map((i) => [v[0][i], v[1][i], v[2][i]]) as [V3, V3, V3] };
}
