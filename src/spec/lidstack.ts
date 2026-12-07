/**
 * The lid stack's layout, shared by CalculiX's and OpenFOAM's meshers so both build the same
 * parts with the same face names: grid planes through every edge, the part filling a point, and
 * the name of an outer face from the part it bounds and the point just outside it.
 *
 * z: substrate [zSub, zSubTop], interconnect [zSubTop, 0] in the die's footprint, die [0, zDie],
 * TIM [zDie, zTim], cover plate [zTim, zTop]; the foot (part of the cover) is a ring of the cover's
 * outline, width w, from the adhesive's top down to it; the adhesive under it on the substrate. All
 * centred on the die. Without a substrate zSub = zSubTop = 0.
 */
import type { LidStack } from "./schema.ts";

export interface LidLayout {
	xs: number[];
	ys: number[];
	zs: number[];
	zSub: number;
	zSubTop: number;
	zDie: number;
	zTim: number;
	zTop: number;
	/** Outline of the parts in plan: the larger of cover and substrate, mm. */
	outline: { x: number; y: number };
	parts: Array<[id: string, material: string]>;
	partAt(x: number, y: number, z: number): string | undefined;
	/** Inside the sealed void within a lid foot (no part there). */
	isCavity(x: number, y: number, z: number): boolean;
	/** Name of the face of `part` whose outward direction is `dir` and whose centre is `c`. */
	groupOf(part: string, dir: [number, number, number], c: [number, number, number]): string;
	/** Face names that can occur, for validation and the agent. */
	groups: string[];
}

export function lidLayout(g: LidStack): LidLayout {
	const ic = g.interconnect;
	const sub = g.substrate;
	const adh = g.adhesive;
	const foot = g.lid.foot;
	const ins = g.lid.insert;
	const zSubTop = ic ? -ic.thicknessMm : 0;
	const zSub = sub ? zSubTop - sub.thicknessMm : zSubTop;
	const zDie = g.die.thicknessMm;
	const zTim = zDie + g.tim.gapMm;
	const zTop = zTim + g.lid.thicknessMm;
	const zAdhTop = zSubTop + (adh?.thicknessMm ?? 0);
	const half = (v: number) => [-v / 2, v / 2];
	const inside = (x: number, y: number, w: number, d: number) => Math.abs(x) < w / 2 && Math.abs(y) < d / 2;
	const innerX = foot ? g.lid.xMm - 2 * foot.widthMm : 0;
	const innerY = foot ? g.lid.yMm - 2 * foot.widthMm : 0;
	const inRing = (x: number, y: number) => !!foot && inside(x, y, g.lid.xMm, g.lid.yMm) && !inside(x, y, innerX, innerY);

	const xs = [...half(g.lid.xMm), ...half(g.die.xMm), ...(ins ? half(ins.xMm) : []), ...(sub ? half(sub.xMm) : []), ...(foot ? half(innerX) : [])];
	const ys = [...half(g.lid.yMm), ...half(g.die.yMm), ...(ins ? half(ins.yMm) : []), ...(sub ? half(sub.yMm) : []), ...(foot ? half(innerY) : [])];
	const zs = [zSub, zSubTop, 0, zDie, zTim, zTop, ...(foot && adh ? [zAdhTop] : [])];

	const partAt = (x: number, y: number, z: number): string | undefined => {
		if (z < zSubTop) return sub && inside(x, y, sub.xMm, sub.yMm) ? sub.id : undefined;
		if (z < zTim) {
			if (inside(x, y, g.die.xMm, g.die.yMm)) return z < 0 ? ic?.id : z < zDie ? g.die.id : g.tim.id;
			if (inRing(x, y)) return adh && z < zAdhTop ? adh.id : g.lid.id;
			return undefined;
		}
		if (z < zTop && inside(x, y, g.lid.xMm, g.lid.yMm)) return ins && inside(x, y, ins.xMm, ins.yMm) ? ins.id : g.lid.id;
		return undefined;
	};
	// The sealed void inside the foot, between the substrate (or interconnect level) and the cover.
	const inCavity = (x: number, y: number, z: number) => !!foot && inside(x, y, innerX, innerY) && z > zSubTop && z < zTim && !inside(x, y, g.die.xMm, g.die.yMm);
	const eps = 1e-6;

	const groupOf = (part: string, dir: [number, number, number], c: [number, number, number]) => {
		if (inCavity(c[0] + eps * dir[0], c[1] + eps * dir[1], c[2] + eps * dir[2])) return "cavity";
		if (sub && part === sub.id) return dir[2] < 0 ? "substrateBottom" : dir[2] > 0 ? "substrateTop" : "substrateSides";
		if (ic && part === ic.id) return "interconnectSides";
		if (adh && part === adh.id) return "adhesiveSides";
		if (part === g.die.id) return dir[2] < 0 ? "dieBottom" : "dieSides";
		if (part === g.tim.id) return "timSides";
		return dir[2] > 0 ? "lidTop" : dir[2] < 0 ? "lidBottom" : "lidSides";
	};

	const groups = [
		"lidTop",
		"lidSides",
		...(foot ? ["cavity", "adhesiveSides"] : ["lidBottom", "dieSides", "timSides", ...(ic ? ["interconnectSides"] : [])]),
		...(sub ? ["substrateBottom", "substrateSides", "substrateTop"] : ["dieBottom"]),
	];
	const parts: Array<[string, string]> = [
		[g.die.id, g.die.material],
		[g.tim.id, g.tim.material],
		[g.lid.id, g.lid.material],
		...(ins ? [[ins.id, ins.material] as [string, string]] : []),
		...(sub ? [[sub.id, sub.material] as [string, string]] : []),
		...(ic ? [[ic.id, ic.material] as [string, string]] : []),
		...(adh && foot ? [[adh.id, adh.material] as [string, string]] : []),
	];
	return {
		xs,
		ys,
		zs,
		zSub,
		zSubTop,
		zDie,
		zTim,
		zTop,
		outline: { x: Math.max(g.lid.xMm, sub?.xMm ?? 0), y: Math.max(g.lid.yMm, sub?.yMm ?? 0) },
		parts,
		partAt,
		isCavity: inCavity,
		groupOf,
		groups,
	};
}
