import type { SurfacePatch } from "../../engine/surfaces.ts";

/**
 * What results views show by default: solids' outer faces and the faces they
 * share with a fluid; not faces buried between two solids, and not the fluid
 * itself. A 2D case's section plane is always shown.
 */
export function defaultVisible(p: SurfacePatch, kindOf: (region: string) => "solid" | "fluid" | undefined): boolean {
	if (p.role === "section") return true;
	if (p.regionKind === "fluid") return false;
	return p.role === "boundary" || kindOf(p.neighbour!) === "fluid";
}

/** Explicit visibility overrides defaults. Shared faces are drawn once, preferring the fluid side. */
export function visibleSurface(p: SurfacePatch, kinds: Record<string,"solid"|"fluid">, hidden: Set<string>): boolean {
	if(hidden.has(p.region)) return false;
	if(p.role!=="interface" || !p.neighbour || hidden.has(p.neighbour))return true;
	if(p.regionKind==="solid" && kinds[p.neighbour]==="solid")return false;
	if(p.regionKind!==kinds[p.neighbour])return p.regionKind==="fluid";
	return p.region.localeCompare(p.neighbour)<0;
}
