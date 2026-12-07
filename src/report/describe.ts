/**
 * The setup in words and tables for the report: geometry, materials with their sources, loads,
 * boundaries, contacts, physics and assumptions. Also every input number as a citable value: field
 * names carry their units (temperatureC, powerW, litersPerMin), so the unit comes from the name.
 * Pure.
 */
import { bodiesOf } from "../spec/bodies.ts";
import { bodyAxis, principalAxes } from "../spec/anisotropy.ts";
import type { Condition, SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import { formatNumber, type ReportLanguage, type ReportRow, type ReportValue } from "./model.ts";
import { t } from "./i18n.ts";

const n = formatNumber;
type Selector = SimulationSpec["boundaries"][number]["where"];

function where(s: Selector, lang: ReportLanguage, spec?: SimulationSpec): string {
	switch (s.kind) {
		case "domainFace":
			return `${t(lang, "domainFace")} ${s.face}`;
		case "faceGroup": {
			const g = spec?.geometry.kind === "cad" ? spec.geometry.faceGroups?.find((x) => x.id === s.id) : undefined;
			return g ? `${t(lang, "faceGroup")} ${s.id}${g.description ? ` (${g.description})` : ""}` : s.id;
		}
		case "bodyExterior":
			return `${t(lang, "allOuterFaces")} ${s.body}`;
		case "port":
			return `${t(lang, "port")} ${s.id}`;
		case "bodyFace":
			return `${s.body} ${s.side}${s.description ? ` (${s.description})` : ""}`;
		case "cadPatch":
			return `${t(lang, "surfacePatch")} ${s.evidenceId.slice(0, 8)}`;
	}
}

export function conditionText(c: Condition, lang: ReportLanguage): string {
	switch (c.kind) {
		case "inlet": {
			const f = c.flow;
			const flow = f.kind === "velocity" ? `${n(f.mPerS)} m/s` : f.kind === "volumetric" ? `${n(f.litersPerMin)} L/min` : `${n(f.kgPerS)} kg/s`;
			return `${t(lang, "inlet")} ${n(c.temperatureC)} °C, ${flow}${c.turbulenceIntensity ? `, ${n(100 * c.turbulenceIntensity)} % ${t(lang, "turbulence")}` : ""}`;
		}
		case "outlet":
			return `${t(lang, "outlet")} ${n(c.gaugePressurePa)} Pa`;
		case "opening":
			return `${t(lang, "opening")} ${n(c.ambientTemperatureC)} °C`;
		case "adiabatic":
			return t(lang, "adiabatic");
		case "fixedTemperature":
			return `${t(lang, "fixedTemperature")} ${n(c.temperatureC)} °C`;
		case "heatFlux":
			return `${t(lang, "heatFlux")} ${n(c.wPerM2)} W/m²`;
		case "surfacePower":
			return `${t(lang, "surfacePower")} ${n(c.powerW)} W`;
		case "convective":
			return `h = ${n(c.hWPerM2K)} W/(m²·K), ${n(c.ambientTemperatureC)} °C`;
		case "symmetry":
			return t(lang, "symmetry");
		default:
			return (c as { kind: string }).kind;
	}
}

function conductivity(m: SolidMaterial): string {
	const k = m.conductivity;
	if (k.kind === "isotropic") return `${n(k.wPerMK)} W/(m·K)`;
	if (k.kind === "isotropicTable") return `${n(Math.min(...k.wPerMK.map((p) => p.value)))}–${n(Math.max(...k.wPerMK.map((p) => p.value)))} W/(m·K), k(T) ${k.wPerMK.length} pts`;
	if (k.kind === "orthotropic") return `${n(k.inPlaneWPerMK)} in plane / ${n(k.throughPlaneWPerMK)} through plane W/(m·K), through-plane axis (${k.throughPlaneAxis.map(n).join(", ")})`;
	const p = principalAxes(k);
	return p ? `tensor, principal ${p.k.map(n).join(" / ")} W/(m·K)` : "tensor";
}

function source(m: SimulationSpec["materials"][string], lang: ReportLanguage): string {
	const s = (m as { source?: { kind: string; libraryId?: string; method?: string; note?: string } }).source;
	if (!s) return m.kind === "fluid" ? `${t(lang, "preset")} ${(m as { preset: string }).preset}` : "";
	if (s.kind === "library") return `${t(lang, "typicalValues")} (${s.libraryId})`;
	if (s.kind === "measured") return [s.method, s.note].filter(Boolean).join("; ");
	return s.kind;
}

export function describeSetup(spec: SimulationSpec, lang: ReportLanguage) {
	const g = spec.geometry;
	const geometry: string[] = [];
	if (g.kind === "cad") geometry.push(`STEP ${g.file} (${g.units}); ${t(lang, "bodyEntries")}: ${g.bodies.map((b) => `${b.id} = ${b.cadName}${b.role === "ignore" ? " (ignored)" : ""}`).join(", ")}`);
	if (g.kind === "layeredStack") geometry.push(`${t(lang, "layerStack")} ${n(g.footprintMm.x)} × ${n(g.footprintMm.y)} mm: ${g.layers.map((l) => `${l.id} ${n(l.thicknessMm)} mm`).join(", ")}`);
	if (g.kind === "plateInChannel") geometry.push(`${t(lang, "plateInChannel")} ${n(g.plate.lengthMm)} × ${n(g.plate.thicknessMm)} mm, ${t(lang, "channel")} ${n(g.channelHeightMm)} mm`);
	if (g.kind === "lidStack") geometry.push(`${t(lang, "lidStack")}: die ${n(g.die.xMm)} × ${n(g.die.yMm)} × ${n(g.die.thicknessMm)} mm, TIM ${n(g.tim.gapMm * 1000)} µm, ${t(lang, "cover")} ${n(g.lid.xMm)} × ${n(g.lid.yMm)} × ${n(g.lid.thicknessMm)} mm${g.lid.insert ? `, ${t(lang, "insert")} ${n(g.lid.insert.xMm)} × ${n(g.lid.insert.yMm)} mm` : ""}`);
	const fd = spec.fluidDomain;
	if (fd?.kind === "coverPlate") geometry.push(`${t(lang, "coverPlate")}: ${fd.ports.map((p) => `${p.id} Ø${n(p.diameterMm)} mm (${n(p.xMm)}, ${n(p.yMm)}) mm`).join("; ")}`);
	if (fd?.kind === "enclosure") geometry.push(`${t(lang, "enclosure")} (${fd.material})`);

	const bodies = bodiesOf(g);
	const materials: ReportRow[] = bodies.map((b) => {
		const m = spec.materials[b.material];
		if (!m) return { label: b.id, cells: [b.role, b.material, "", "", "", ""] };
		if (m.kind === "fluid") return { label: b.id, cells: [b.role, m.name, "", "", "", source(m, lang)] };
		const mech = m.mechanical ? `E ${n(m.mechanical.youngsModulusGPa)} GPa, ν ${n(m.mechanical.poissonRatio)}, CTE ${n(m.mechanical.ctePpmPerK)} ppm/K` : "";
		const axis = bodyAxis(spec, b.id);
		const k = conductivity(m) + (axis ? `; this part's axis (${axis.map(n).join(", ")})` : "");
		return { label: b.id, cells: [b.role, m.name, k, `${n(m.densityKgPerM3)} kg/m³, ${n(m.specificHeatJPerKgK)} J/(kg·K)`, mech, source(m, lang)] };
	});
	if (fd && fd.kind !== "fromCad") {
		const m = spec.materials[fd.material];
		if (m) materials.push({ label: fd.material, cells: ["fluid", m.name, "", "", "", source(m, lang)] });
	}

	const loads: ReportRow[] = [
		...spec.heatSources.map((h) => ({ label: h.id, cells: [h.body, `${n(h.powerW)} W ${t(lang, "inVolume")}`] })),
		...spec.boundaries.filter((b) => b.condition.kind === "heatFlux" || b.condition.kind === "surfacePower").map((b) => ({ label: b.id, cells: [where(b.where, lang, spec), conditionText(b.condition, lang)] })),
	];
	// Heat loads have their own table above.
	const boundaries: ReportRow[] = spec.boundaries.filter((b) => b.condition.kind !== "heatFlux" && b.condition.kind !== "surfacePower").map((b) => ({ label: b.id, cells: [where(b.where, lang, spec), conditionText(b.condition, lang)] }));
	const interfaces: ReportRow[] = spec.interfaces.map((i) => {
		const r = i.resistance;
		const text = r.kind === "perfectContact" ? t(lang, "perfectContact") : r.kind === "contactResistance" ? `${n(r.m2KPerW)} m²·K/W` : r.kind === "faceContactResistance" ? `${r.faces.length} faces, m²·K/W (STEP ${r.sourceSha256})` : `${n(r.thicknessUm)} µm, ${n(r.conductivityWPerMK)} W/(m·K)`;
		return { label: i.between.join(" – "), cells: [text] };
	});
	const p = spec.physics;
	const physics: ReportRow[] = [
		{ label: t(lang, "time"), cells: [p.time.kind === "steady" ? t(lang, "steady") : `${t(lang, "transient")} ${n(p.time.endTimeS)} s`] },
		{ label: t(lang, "flow"), cells: [p.flowRegime] },
		{ label: t(lang, "gravity"), cells: [p.gravity.kind === "on" ? `[${p.gravity.directionDown.join(", ")}]` : t(lang, "off")] },
		{ label: t(lang, "radiation"), cells: [p.radiation] },
		...(spec.mechanics ? [{ label: t(lang, "mechanics"), cells: [`${t(lang, "stressFree")} ${n(spec.mechanics.referenceTemperatureC)} °C${spec.mechanics.plasticity ? `, ${t(lang, "plasticity")}` : ""}${spec.mechanics.cycle ? `, ${spec.mechanics.cycle.cycles} ${t(lang, "cycles")}` : ""}`] }] : []),
	];
	const assumptions: ReportRow[] = spec.assumptions.map((a) => ({ label: a.path, cells: [a.source, a.rationale] }));
	return { geometry, materials, loads, boundaries, interfaces, physics, assumptions };
}

/** Field-name suffix → unit; longest first. */
const SUFFIX: Array<[RegExp, string]> = [
	[/HWPerM2K$|WPerM2K$/i, "W/(m²·K)"], [/M2KPerW$/, "m²·K/W"], [/WPerMK$/, "W/(m·K)"], [/WPerM2$/, "W/m²"], [/JPerKgK$/, "J/(kg·K)"],
	[/KgPerM3$/, "kg/m³"], [/KgPerS$/, "kg/s"], [/LitersPerMin$/, "L/min"], [/MPerS$/, "m/s"], [/PpmPerK$/, "ppm/K"], [/PaS$/, "Pa·s"],
	[/GPa$/, "GPa"], [/MPa$/, "MPa"], [/Pa$/, "Pa"], [/Mm$/, "mm"], [/Um$/, "µm"], [/Minutes$/, "min"], [/DeltaTK$/, "K"], [/C$/, "°C"], [/W$/, "W"],
];

/** The unit a spec field name carries (temperatureC → °C, wPerM2 → W/m²), or undefined. */
export function unitOfField(field: string): string | undefined {
	const name = field[0].toUpperCase() + field.slice(1);
	return SUFFIX.find(([re]) => re.test(name))?.[1];
}

/** Every number in the spec whose field name carries a unit, as a citable input value. */
export function inputValues(spec: SimulationSpec): ReportValue[] {
	const out: ReportValue[] = [];
	const walk = (node: unknown, path: string[], label: string[]) => {
		if (Array.isArray(node)) return node.forEach((x, i) => walk(x, [...path, String(i)], [...label, (x as { id?: string })?.id ?? String(i)]));
		if (!node || typeof node !== "object") return;
		for (const [k, v] of Object.entries(node)) {
			if (k === "assumptions" || k === "runtime" || k === "schemaVersion") continue;
			if (typeof v === "number") {
				// Some names are the unit alone (wPerM2, wPerMK): unitOfField capitalises the first letter.
				const unit = unitOfField(k);
				if (unit) out.push({ key: `input.${[...path, k].join(".")}`, label: [...label, k].join(" "), value: v, unit, group: "input" });
			} else walk(v, [...path, k], [...label, k]);
		}
	};
	walk(spec, [], []);
	return out;
}
