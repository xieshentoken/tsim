/**
 * Offline checks for anisotropic conductivity (phase 2, part 2): the tensor maths, the OpenFOAM
 * dictionaries (constAnIso in a rotated coordinate system, directionalSolidThermo on every patch of
 * an anisotropic region), the CalculiX ANISO card, validation, the walls check and the hand
 * estimate. Solver runs are in the bench (tim-orthotropic, tim-orthotropic-calculix).
 */
import assert from "node:assert/strict";
import { buildDeck } from "../../src/engine/calculix/deck.ts";
import { hexMeshFor } from "../../src/engine/calculix/mesh.ts";
import { anisotropicWallCheck } from "../../src/engine/analysis.ts";
import { quickEstimate, type QuickEstimate } from "../../src/engine/quick.ts";
import { buildCase } from "../../src/engine/templates/case.ts";
import { conductivityTensor, equivalentPlate, principalAxes, symmetricEigen, zConductivity, type V3 } from "../../src/spec/anisotropy.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";
import { validateSpec } from "../../src/spec/validate.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

const close = (a: number, b: number, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} vs ${b}`);
const ortho = (inPlaneWPerMK: number, throughPlaneWPerMK: number, throughPlaneAxis: V3) => ({ kind: "orthotropic" as const, inPlaneWPerMK, throughPlaneWPerMK, throughPlaneAxis });

export function anisotropyChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("anisotropy: tensor from an orthotropic axis, principal axes of a rotated tensor, k along z and the equivalent plate", () => {
		const t = (30 * Math.PI) / 180;
		const K = conductivityTensor(ortho(40, 4.2, [Math.sin(t), 0, Math.cos(t) * 2 / 2]));
		close(K[2][2], 4.2 * Math.cos(t) ** 2 + 40 * Math.sin(t) ** 2);
		close(K[0][2], (4.2 - 40) * Math.sin(t) * Math.cos(t));
		close(K[1][1], 40);
		assert.equal(zConductivity(ortho(40, 4.2, [Math.sin(t), 0, Math.cos(t)])).zPrincipal, false);
		const x = zConductivity(ortho(40, 4.2, [0, -3, 0]));
		assert.deepEqual([x.kz, x.zPrincipal], [40, true]);
		close(x.kxy, Math.sqrt(40 * 4.2));
		// A rotated diagonal tensor: the Jacobi decomposition recovers values and axes.
		const { values, vectors } = symmetricEigen(K);
		assert.deepEqual(values.map((v) => Number(v.toFixed(9))), [4.2, 40, 40]);
		close(Math.abs(vectors[0][0]), Math.sin(t));
		const p = principalAxes({ kind: "tensor", wPerMK: K })!;
		const back = conductivityTensor({ kind: "tensor", wPerMK: K });
		for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) close(back[i][j], K[i][j], 1e-9);
		close(Math.hypot(...p.e1), 1);
		assert.throws(() => principalAxes({ kind: "tensor", wPerMK: [[1, 2, 0], [2, 1, 0], [0, 0, 1]] }), /not positive definite/);
		assert.throws(() => principalAxes({ kind: "tensor", wPerMK: [[1, 0.5, 0], [0, 1, 0], [0, 0, 1]] }), /symmetric/);
		const plate = equivalentPlate(ortho(1500, 10, [0, 0, 1]), 0.002);
		close(plate.k, Math.sqrt(1500 * 10));
		close(plate.thicknessM, 0.002 * Math.sqrt(150));
	});

	check("anisotropy, OpenFOAM: constAnIso in the body's coordinate system, directionalSolidThermo on every patch of that region only", () => {
		const spec = tutorial("01-tim-stack");
		(spec.materials.bnTim as { conductivity: unknown }).conductivity = ortho(40, 4.2, [1, 0, 0]);
		const { files } = buildCase(spec);
		const thermo = files["constant/tim/thermophysicalProperties"];
		assert.match(thermo, /transport\s+constAnIso;/);
		assert.match(thermo, /coordinateSystem\s*\{\s*type\s+cartesian;\s*origin\s+\(0 0 0\);\s*rotation\s*\{\s*type\s+axes;\s*e1\s+\(0 1 0\);\s*e3\s+\(1 0 0\);/);
		assert.match(thermo, /kappa\s+\(40 40 4\.2\);/);
		const T = files["0.orig/tim/T"] ?? files["0/tim/T"];
		const patches = T.match(/kappaMethod\s+\w+;/g) ?? [];
		assert.ok(patches.length >= 2 && patches.every((p) => /directionalSolidThermo/.test(p)), patches.join(" "));
		assert.equal((T.match(/alphaAni\s+Anialpha;/g) ?? []).length, patches.length);
		assert.doesNotMatch(files["0.orig/chip/T"] ?? files["0/chip/T"], /directional/);
		assert.match(files["constant/chip/thermophysicalProperties"], /transport\s+constIso;/);
	});

	check("anisotropy, CalculiX: *CONDUCTIVITY, TYPE=ANISO with the tensor in the model's axes", () => {
		const spec = tutorial("03-lid-warpage");
		const tim = spec.geometry.kind === "lidStack" ? spec.geometry.tim.material : "";
		(spec.materials[tim] as { conductivity: unknown }).conductivity = ortho(30, 3, [1, 0, 0]);
		const deck = buildDeck(spec, hexMeshFor(spec));
		assert.match(deck.inp, /\*CONDUCTIVITY, TYPE=ANISO\n3\.0*,30\.0*,30\.0*,0\.0*,0\.0*,0\.0*\n/);
	});

	check("anisotropy, validation: zero axis, bad tensor, body axis on a non-orthotropic material", () => {
		const spec = tutorial("01-tim-stack");
		(spec.materials.bnTim as { conductivity: unknown }).conductivity = ortho(40, 4.2, [0, 0, 0]);
		assert.ok(validateSpec(spec).some((i) => i.level === "error" && i.path === "/materials/bnTim/conductivity" && /zero vector/.test(i.message)));
		(spec.materials.bnTim as { conductivity: unknown }).conductivity = { kind: "tensor", wPerMK: [[1, 0, 0], [0, -1, 0], [0, 0, 1]] };
		assert.ok(validateSpec(spec).some((i) => i.level === "error" && /positive definite/.test(i.message)));
		const cad = {
			...tutorial("01-tim-stack"),
			geometry: { kind: "cad", file: "cad/x.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "a", cadName: "A", role: "solid", material: "copper", throughPlaneAxis: [0, 0, 1] }] },
		} as unknown as SimulationSpec;
		assert.ok(validateSpec(cad).some((i) => i.path === "/geometry/bodies/0/throughPlaneAxis" && /turns an orthotropic material/.test(i.message)));
	});

	check("anisotropy, walls check: pass for axis-aligned boxes, a note for a tilted axis or a CAD body", () => {
		const regions = [{ name: "tim", kind: "solid" as const, material: "bnTim" }, { name: "chip", kind: "solid" as const, material: "silicon" }];
		const spec = tutorial("01-tim-stack");
		assert.equal(anisotropicWallCheck(spec, regions), undefined);
		(spec.materials.bnTim as { conductivity: unknown }).conductivity = ortho(40, 4.2, [0, 1, 0]);
		assert.equal(anisotropicWallCheck(spec, regions)!.status, "pass");
		(spec.materials.bnTim as { conductivity: unknown }).conductivity = ortho(40, 4.2, [0.5, 0, 0.866]);
		const tilted = anisotropicWallCheck(spec, regions)!;
		assert.equal(tilted.status, "warning");
		assert.match(tilted.detail, /tilted.*CalculiX/s);
		const cad = { ...spec, geometry: { kind: "cad", file: "x.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "tim", cadName: "T", role: "solid", material: "bnTim", throughPlaneAxis: [0, 0, 1] }] } } as unknown as SimulationSpec;
		const c = anisotropicWallCheck(cad, regions)!;
		assert.equal(c.status, "warning");
		assert.match(c.detail, /axis 0, 0, 1/);
	});

	check("anisotropy, hand estimate: exact with the axis along the stack or across it, approximate (wider band, a note) when tilted", () => {
		const run = (c: unknown) => {
			const spec = tutorial("01-tim-stack");
			(spec.materials.bnTim as { conductivity: unknown }).conductivity = c;
			return quickEstimate(spec) as QuickEstimate;
		};
		const exact = (kt: number) => 40 + 250_000 * (2e-3 / 388 + 5e-6 + 0.2e-3 / kt + 5e-6 + 0.5e-3 / 148);
		close(run(ortho(40, 4.2, [0, 0, 1])).values[0].value, exact(4.2), 1e-9);
		close(run(ortho(40, 4.2, [1, 0, 0])).values[0].value, exact(40), 1e-9);
		const tilted = run(ortho(40, 4.2, [0.5, 0, Math.sqrt(3) / 2]));
		close(tilted.values[0].value, exact(4.2 * 0.75 + 40 * 0.25), 1e-9);
		assert.match(tilted.notes.join(" "), /tilted/);
	});
}
