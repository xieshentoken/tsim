/**
 * Temperature-dependent properties (phase 3b): piecewise-linear tables, the polynomial OpenFOAM
 * needs for k(T), and the exact 1D conduction rise through a layer whose k varies with
 * temperature (Kirchhoff transform: ∫ k dT = q·t), used by the verification checks.
 */
import type { SimulationSpec, SolidMaterial } from "./schema.ts";

type Conductivity = SolidMaterial["conductivity"];
export interface Point {
	temperatureC: number;
	value: number;
}

/** Piecewise-linear interpolation, held constant beyond the ends. */
export function interpolate(table: Point[], T: number): number {
	const t = [...table].sort((a, b) => a.temperatureC - b.temperatureC);
	if (T <= t[0].temperatureC) return t[0].value;
	for (let i = 1; i < t.length; i++) {
		if (T <= t[i].temperatureC) {
			const w = (T - t[i - 1].temperatureC) / (t[i].temperatureC - t[i - 1].temperatureC);
			return t[i - 1].value + w * (t[i].value - t[i - 1].value);
		}
	}
	return t.at(-1)!.value;
}

/** Conductivity at a temperature (°C), W/(m·K). */
export function kAt(c: Conductivity, T: number): number {
	if (c.kind === "isotropic") return c.wPerMK;
	if (c.kind === "isotropicTable") return interpolate(c.wPerMK, T);
	throw new Error(`${c.kind} conductivity has no single value.`);
}

/** A representative conductivity for messages: the value at 25 °C. */
export const kNominal = (c: Conductivity) => (c.kind === "isotropic" || c.kind === "isotropicTable" ? kAt(c, 25) : NaN);

/**
 * Temperature rise across a layer of thickness t (m) carrying flux q (W/m²) from its cold face at
 * Tcold (°C): the T where ∫_{Tcold}^{T} k dT = q·t, found by bisection (k > 0 makes it monotonic).
 */
export function conductionRise(c: Conductivity, thicknessM: number, flux: number, Tcold: number): number {
	const target = flux * thicknessM;
	if (c.kind === "isotropic") return target / c.wPerMK;
	const integral = (T: number) => {
		// Trapezoid on a fine grid: exact for piecewise-linear k up to the grid.
		const n = 400;
		let s = 0;
		for (let i = 0; i < n; i++) {
			const a = Tcold + ((T - Tcold) * i) / n;
			const b = Tcold + ((T - Tcold) * (i + 1)) / n;
			s += ((kAt(c, a) + kAt(c, b)) / 2) * (b - a);
		}
		return s;
	};
	let lo = 0;
	let hi = Math.max(1, (2 * target) / Math.max(1e-9, kAt(c, Tcold)));
	while (integral(Tcold + hi) < target) hi *= 2;
	for (let i = 0; i < 80; i++) {
		const mid = (lo + hi) / 2;
		if (integral(Tcold + mid) < target) lo = mid;
		else hi = mid;
	}
	return (lo + hi) / 2;
}

/** Least-squares polynomial of the given degree through (x, y); coefficients lowest power first. */
export function polyFit(x: number[], y: number[], degree: number): number[] {
	const n = degree + 1;
	// Normal equations, scaled around the mean x for conditioning, then expanded back.
	const x0 = x.reduce((a, b) => a + b, 0) / x.length;
	const A = Array.from({ length: n }, () => new Array(n).fill(0));
	const b = new Array(n).fill(0);
	x.forEach((xi, k) => {
		const u = xi - x0;
		for (let i = 0; i < n; i++) {
			b[i] += y[k] * u ** i;
			for (let j = 0; j < n; j++) A[i][j] += u ** (i + j);
		}
	});
	// Gaussian elimination with partial pivoting.
	for (let c = 0; c < n; c++) {
		let p = c;
		for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
		[A[c], A[p]] = [A[p], A[c]];
		[b[c], b[p]] = [b[p], b[c]];
		for (let r = c + 1; r < n; r++) {
			const f = A[r][c] / A[c][c];
			for (let j = c; j < n; j++) A[r][j] -= f * A[c][j];
			b[r] -= f * b[c];
		}
	}
	const a = new Array(n).fill(0);
	for (let r = n - 1; r >= 0; r--) {
		let s = b[r];
		for (let j = r + 1; j < n; j++) s -= A[r][j] * a[j];
		a[r] = s / A[r][r];
	}
	// Expand Σ a_i (x − x0)^i into powers of x.
	const out = new Array(n).fill(0);
	const binom = (m: number, k: number) => {
		let r = 1;
		for (let i = 1; i <= k; i++) r = (r * (m - i + 1)) / i;
		return r;
	};
	for (let i = 0; i < n; i++) for (let k = 0; k <= i; k++) out[k] += a[i] * binom(i, k) * (-x0) ** (i - k);
	return out;
}

/**
 * k(T) as the polynomial in kelvin that OpenFOAM's solid transport takes (8 coefficients): the
 * lowest degree (up to 3) that meets every table point within 1 %, or an error.
 */
export function kPolynomial(name: string, table: Point[]): number[] {
	const x = table.map((p) => p.temperatureC + 273.15);
	const y = table.map((p) => p.value);
	for (let d = 0; d <= Math.min(3, table.length - 1); d++) {
		const c = polyFit(x, y, d);
		const worst = Math.max(...x.map((xi, i) => Math.abs(c.reduce((s, ci, k) => s + ci * xi ** k, 0) / y[i] - 1)));
		if (worst <= 0.01) return [...c, ...new Array(8 - c.length).fill(0)];
	}
	throw new Error(`'${name}': its conductivity table is not smooth enough for a cubic in temperature (OpenFOAM's form) to meet every point within 1 %. Give fewer, smoother points.`);
}

/**
 * Mean (secant) expansion coefficient from T0 to T, from instantaneous values: what CalculiX takes,
 * with T0 its ZERO (the stress-free temperature).
 */
export function secantCte(instantaneous: Point[], T0: number, T: number): number {
	if (Math.abs(T - T0) < 1e-9) return interpolate(instantaneous, T0);
	const n = 200;
	let s = 0;
	for (let i = 0; i < n; i++) {
		const a = T0 + ((T - T0) * i) / n;
		const b = T0 + ((T - T0) * (i + 1)) / n;
		s += ((interpolate(instantaneous, a) + interpolate(instantaneous, b)) / 2) * (b - a);
	}
	return s / (T - T0);
}

/** Every solid material of the spec whose properties depend on temperature (for notes and checks). */
export const temperatureDependent = (spec: SimulationSpec) =>
	Object.entries(spec.materials).filter(([, m]) => m.kind === "solid" && (m.conductivity.kind === "isotropicTable" || !!m.mechanical?.temperatureTable)).map(([id]) => id);
