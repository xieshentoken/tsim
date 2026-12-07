/**
 * Typical properties of common electronics-packaging materials near room temperature, so the
 * assistant can propose sourced defaults (marked 'default' in the spec) instead of inventing
 * them. Real parts vary: grade, porosity, anisotropy, temperature. The user's values win.
 */
import type { SolidMaterial } from "./schema.ts";

export interface LibraryEntry {
	id: string;
	names: string[];
	material: SolidMaterial;
	note: string;
}

const entry = (id: string, names: string[], name: string, k: number, rho: number, cp: number, E: number, nu: number, cte: number, note: string, yieldMPa?: number): LibraryEntry => ({
	id,
	names,
	note,
	material: {
		kind: "solid",
		name,
		densityKgPerM3: rho,
		specificHeatJPerKgK: cp,
		conductivity: { kind: "isotropic", wPerMK: k },
		mechanical: { youngsModulusGPa: E, poissonRatio: nu, ctePpmPerK: cte, ...(yieldMPa ? { yieldStrengthMPa: yieldMPa } : {}) },
		source: { kind: "library", libraryId: id },
	},
});

export const LIBRARY: LibraryEntry[] = [
	entry("silicon", ["silicon", "si", "die", "wafer", "chip"], "Silicon", 148, 2330, 705, 130, 0.28, 2.6, "Isotropic average; single-crystal E is 130–169 GPa depending on direction. k falls to ~100 W/mK at 125 °C."),
	entry("copper", ["copper", "cu", "c110", "c101"], "Copper (C110)", 390, 8940, 385, 117, 0.34, 17.0, "Annealed copper (yield 70 MPa); half-hard lids yield near 250 MPa. Oxygen-free C101 is k ≈ 400.", 70),
	entry("stainless304", ["stainless", "stainless steel", "ss304", "304", "sus304"], "Stainless steel 304", 16.2, 8000, 500, 193, 0.29, 17.3, "Annealed.", 215),
	entry("aluminium6063", ["aluminium", "aluminum", "al", "6063"], "Aluminium 6063-T5", 209, 2700, 900, 69, 0.33, 23.4, "", 145),
	entry("cuDiamond", ["copper-diamond", "cu-diamond", "diamond composite", "cudiamond"], "Copper–diamond composite (~50 vol% diamond)", 750, 5900, 500, 300, 0.25, 6.5, "Wide range by diamond fraction and interface: k 500–900 W/mK, CTE 5–8 ppm/K, E 200–400 GPa. Ask the supplier."),
	entry("cvdDiamond", ["cvd diamond", "diamond"], "CVD diamond (thermal grade)", 1800, 3520, 520, 1050, 0.1, 1.0, "Thermal grades 1000–2000 W/mK."),
	entry("alSiC", ["alsic", "al-sic"], "AlSiC (63 % SiC)", 190, 3010, 740, 188, 0.24, 8.0, ""),
	entry("copperTungsten", ["cuw", "copper-tungsten", "w-cu"], "Copper–tungsten (10 % Cu)", 190, 17000, 160, 330, 0.29, 6.5, ""),
	entry("thermalGrease", ["thermal grease", "grease", "paste", "tim"], "Thermal grease", 10, 2500, 1000, 0.001, 0.45, 200, "Conductivity varies 1–12 W/mK; the user's value wins. A grease does not carry load: it is modelled as a very soft bonded solid (E 1 MPa) so the die and cover barely constrain each other through it."),
	entry("indium", ["indium", "in", "solder tim"], "Indium (solder TIM)", 82, 7310, 233, 11, 0.45, 32.1, "Soft metal; creeps at room temperature (elastic model only).", 2),
	entry("sac305", ["sac305", "solder"], "SAC305 solder", 58, 7380, 220, 51, 0.36, 21.7, "Solders creep at room temperature (homologous temperature above 0.6).", 35),
	entry("alumina", ["alumina", "al2o3"], "Alumina (96 %)", 24, 3720, 880, 300, 0.21, 6.8, ""),
	entry("organicSubstrate", ["substrate", "bt", "organic substrate", "package substrate", "laminate"], "Organic package substrate (BT laminate with Cu layers, effective)", 1.5, 1900, 1100, 26, 0.3, 15, "Effective isotropic values for a build-up substrate; real ones are anisotropic (in-plane k 20–60 W/mK with copper planes, ~0.5 through the thickness)."),
	entry("underfill", ["underfill", "bumps", "interconnect", "c4"], "Bumps + underfill (effective layer)", 0.8, 2500, 900, 8, 0.33, 30, "One effective layer for solder bumps embedded in underfill; with dense copper pillars k rises to 2–5 W/mK."),
	entry("lidAdhesive", ["adhesive", "lid adhesive", "silicone adhesive", "sealant"], "Silicone lid adhesive", 1.0, 1500, 1200, 0.01, 0.45, 250, "Soft silicone (E ~10 MPa); epoxy lid adhesives are stiffer (E 2–5 GPa, CTE 40–60)."),
	entry("fr4", ["fr4", "pcb"], "FR-4 (in plane)", 0.3, 1850, 1100, 22, 0.15, 16, "Anisotropic: through-thickness CTE ~60 ppm/K, k ~0.3 W/mK through the board."),
];

/**
 * Typical emissivity of the usual surface (radiation only). The finish decides: these are bare,
 * as-machined surfaces; plated, oxidised, anodised or painted ones differ a lot.
 */
const EMISSIVITY: Record<string, [number, string]> = {
	silicon: [0.6, "bare silicon, back side"],
	copper: [0.05, "bare copper; oxidised 0.6–0.8, nickel-plated 0.1"],
	stainless304: [0.3, "as rolled; polished 0.1"],
	aluminium6063: [0.1, "bare; anodised 0.8"],
	cuDiamond: [0.1, "usually nickel/gold plated"],
	alSiC: [0.4, "bare; nickel-plated 0.1"],
	copperTungsten: [0.1, "usually nickel plated"],
	thermalGrease: [0.9, ""],
	indium: [0.1, ""],
	sac305: [0.1, ""],
	alumina: [0.8, ""],
	organicSubstrate: [0.9, "solder mask"],
	underfill: [0.9, ""],
	lidAdhesive: [0.9, ""],
	fr4: [0.9, "with solder mask"],
};
/**
 * Linear hardening after yield (tangent modulus, GPa) for the metals with a yield strength: a rough
 * straight line from yield to the tensile strength over a few % strain. Real curves are not straight.
 */
const TANGENT: Record<string, number> = { copper: 1.0, stainless304: 2.0, aluminium6063: 0.7, indium: 0.01, sac305: 1.0 };
/**
 * Creep for solders (Norton with Arrhenius): a Norton fit, near 10–30 MPa and 25–125 °C, of the
 * Garofalo law Schubert et al. (2003) give for SnAgCu; order of magnitude only, replace with the
 * user's solder data.
 */
const CREEP: Record<string, { aPerMPaNPerS: number; n: number; activationEnergyKJPerMol: number }> = {
	sac305: { aPerMPaNPerS: 1.3e-5, n: 6.4, activationEnergyKJPerMol: 54 },
};
for (const e of LIBRARY) {
	const c = CREEP[e.id];
	if (c && e.material.mechanical) {
		e.material.mechanical.creep = { law: "norton", ...c };
		e.note = [e.note, "Creep: Norton A 1.3e-5 MPa⁻⁶·⁴/s, n 6.4, Q 54 kJ/mol (order of magnitude)."].filter(Boolean).join(" ");
	}
}
for (const e of LIBRARY) {
	const t = TANGENT[e.id];
	if (t !== undefined && e.material.mechanical) e.material.mechanical.tangentModulusGPa = t;
}
for (const e of LIBRARY) {
	const x = EMISSIVITY[e.id];
	if (!x) continue;
	e.material.emissivity = x[0];
	e.note = [e.note, `Emissivity ${x[0]}${x[1] ? ` (${x[1]})` : ""}.`].filter(Boolean).join(" ");
}

/** Entries whose names match the query (case-insensitive, word or id). */
export function lookupMaterial(query: string): LibraryEntry[] {
	const q = query.trim().toLowerCase();
	if (!q) return LIBRARY;
	return LIBRARY.filter((e) => e.id.toLowerCase() === q || e.names.some((n) => n === q || n.includes(q) || q.includes(n)));
}
