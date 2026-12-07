/**
 * Offline checks for the mesh-independence study (phase 3): Richardson extrapolation and the GCI
 * against Celik et al. (2008)'s worked example, the special cases, level planning, the spec key
 * and refinement factor, studies that may vary only the refinement, and the report section and
 * Mesh resolution check from saved study files.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { meshStudyCheck } from "../../src/engine/analysis.ts";
import { analyzeMeshStudy, meshDims, meshStudyKey, meshStudyLevels, quantityError, referenceTemperatureC } from "../../src/engine/mesh-study.ts";
import { applyVariant, checkVariants, type Study } from "../../src/engine/study.ts";
import { meshFactor, refinedCellSizeMm } from "../../src/engine/templates/blockmesh.ts";
import { iterationLimit } from "../../src/engine/templates/case.ts";
import { meshStudySection } from "../../src/report/collect.ts";
import { estimatedTetPlan, extrudeJob, tetJob, wallAndZones, type CadBody } from "../../src/engine/cad/plan.ts";
import { validateSpec } from "../../src/spec/validate.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

const close = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

export function meshStudyChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("mesh study: Richardson extrapolation and GCI reproduce Celik et al. (2008)'s example (p 1.53, φext 6.1685, GCI 2.2 %)", () => {
		const q = quantityError("phi", "φ", "", [{ refinement: 1, cells: 18000, value: 6.063 }, { refinement: 1 / 1.5, cells: 8000, value: 5.972 }, { refinement: 0.5, cells: 4500, value: 5.863 }], 0, 2);
		assert.equal(q.convergence, "monotonic");
		close(q.order!, 1.53, 0.01);
		close(q.extrapolated!, 6.1685, 0.001);
		close(q.errorsPercent[0], 2.2, 0.03);
		close(q.errors[0], 1.25 * Math.abs(6.063 - q.extrapolated!), 1e-12);
	});

	check("mesh study: oscillatory, implausible order, unchanged, and finer meshes agreeing to the reported digits", () => {
		const L = (v: [number, number, number]) => [{ refinement: 1.5, cells: 3375, value: v[0] }, { refinement: 1, cells: 1000, value: v[1] }, { refinement: 1 / 1.5, cells: 296, value: v[2] }];
		const osc = quantityError("x", "x", "K", L([10.1, 10.0, 10.3]));
		assert.deepEqual([osc.convergence, osc.safetyFactor, osc.order], ["oscillatory", 3, undefined]);
		const fast = quantityError("x", "x", "K", L([10.0, 10.001, 10.9]));
		assert.equal(fast.convergence, "unreliable order");
		const same = quantityError("x", "x", "K", L([50.0, 50.0, 50.0]));
		assert.deepEqual([same.convergence, same.errors], ["unchanged", [0, 0, 0]]);
		const agree = quantityError("x", "x", "K/W", L([0.264, 0.264, 0.2643]));
		assert.equal(agree.convergence, "unreliable order");
		assert.ok(agree.errors[1] > 0 && agree.errors[1] < 0.001, String(agree.errors[1]));
		// Temperatures are judged against their rise above the reference.
		const t = quantityError("T", "T", "°C", L([41.165, 41.132, 41.079]), 40);
		close(t.errorsPercent[1], (100 * t.errors[1]) / 1.132, 1e-9);
		assert.throws(() => analyzeMeshStudy([{ refinement: 1, cells: 10, summary: {} }]), /three finished runs/);
		assert.throws(() => analyzeMeshStudy([1, 1, 2].map((r) => ({ refinement: r, cells: 100, summary: { maxTemperatureC: r } }))), /same number of cells/);
	});

	check("mesh study: levels around the setup's mesh, limited by maxCells, or shifted down; 2D counts with the square", () => {
		assert.deepEqual(meshStudyLevels(10_000, 1e6).levels.map((x) => Number(x.toFixed(4))), [0.6667, 1, 1.5]);
		const limited = meshStudyLevels(100_000, 300_000);
		close(limited.ratio, Math.cbrt(3), 1e-12);
		assert.match(limited.note, /limited by maxCells/);
		assert.deepEqual(meshStudyLevels(100_000, 110_000).levels.map((x) => Number(x.toFixed(4))), [0.4444, 0.6667, 1]);
		assert.deepEqual(meshStudyLevels(10_000, 25_000, 1.5, 2).levels.map((x) => Number(x.toFixed(4))), [0.6667, 1, 1.5]);
		assert.equal(meshDims(tutorial("02-heated-plate")), 2);
		assert.equal(meshDims(tutorial("01-tim-stack")), 3);
	});

	check("mesh study: the refinement factor sizes every mesher; studies vary only /mesh/refinement; the spec key ignores title and refinement", () => {
		assert.deepEqual([iterationLimit(6500, true), iterationLimit(6500, false), iterationLimit(131_015, true), iterationLimit(5e6, true)], [4000, 3000, 9200, 24000]);
		assert.equal(meshFactor({ resolution: "medium", refinement: 1.5 }), 1.5);
		assert.equal(meshFactor({ resolution: "coarse" }), 0.5);
		assert.equal(refinedCellSizeMm({ cellSizeMm: 3, refinement: 1.5 }), 2);
		const spec = tutorial("01-tim-stack");
		const finer = applyVariant(spec, { label: "f", changes: [{ path: "/mesh/refinement", value: 1.5 }] }, { meshStudy: true });
		assert.equal(finer.mesh.refinement, 1.5);
		assert.equal(meshStudyKey(finer), meshStudyKey(spec));
		assert.notEqual(meshStudyKey({ ...spec, mesh: { ...spec.mesh, resolution: "fine" } }), meshStudyKey(spec));
		assert.throws(() => applyVariant(spec, { label: "f", changes: [{ path: "/mesh/refinement", value: 1.5 }] }), /cannot change within a study/);
		assert.match(checkVariants(spec, [{ label: "k", changes: [{ path: "/materials/bnTim/conductivity/wPerMK", value: 3 }] }], { meshStudy: true }).join(" "), /cannot change/);
		assert.equal(referenceTemperatureC(spec), 40);
		assert.equal(referenceTemperatureC(tutorial("02-heated-plate")), 25);
	});

	check("mesh grading: boundary-layer cells next to the coolant's walls and refinement zones in the tetrahedral job, scaled by the study's refinement; estimates and warnings", () => {
		const base = tutorial("01-tim-stack");
		const spec = {
			...base,
			geometry: { kind: "cad", file: "cad/x.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "copper" }] },
			fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 5, xMax: 5, yMin: 5, yMax: 5, zMin: 5, zMax: 5 } },
			materials: { copper: base.materials.copper, air: { kind: "fluid", name: "Air", preset: "air" } },
			boundaries: [],
			interfaces: [],
			mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 5_000_000, boundaryLayers: true, refinementZones: [{ id: "hot", minMm: [0, 0, 0], maxMm: [10, 10, 5], cellSizeMm: 0.5, reason: "hot spot" }] },
			assumptions: [],
		} as unknown as SimulationSpec;
		const bodies: CadBody[] = [{ id: "plate", indices: [0], role: "solid", material: "copper", cad: { cadName: "P", minMm: [0, 0, 0], maxMm: [40, 30, 5], volumeMm3: 6000, thinnestMm: 5, boxShaped: true, surfaceMm2: 3100 } as never }];
		const enclosure = { box: { min: [-0.005, -0.005, -0.005] as [number, number, number], max: [0.045, 0.035, 0.01] as [number, number, number] }, region: "air" };
		const job = tetJob(spec, bodies, enclosure, "x.step", "m.msh");
		close(job.wallRefinement!.size, job.sizes.air / 3, 1e-15);
		close(job.wallRefinement!.thickness, 3 * job.sizes.air, 1e-15);
		assert.deepEqual(job.zones, [{ name: "hot", min: [0, 0, 0], max: [0.01, 0.01, 0.005], size: 0.0005 }]);
		const finer = wallAndZones({ ...spec, mesh: { ...spec.mesh, refinement: 2 } }, job.sizes, "air");
		close(finer.zones![0].size, 0.00025, 1e-15);
		assert.deepEqual(wallAndZones({ ...spec, mesh: { ...spec.mesh, boundaryLayers: false, refinementZones: undefined } }, job.sizes, "air"), {});
		const plain = estimatedTetPlan({ ...spec, mesh: { ...spec.mesh, boundaryLayers: false, refinementZones: undefined } }, bodies, enclosure).cells;
		const graded = estimatedTetPlan(spec, bodies, enclosure).cells;
		assert.ok(graded > plain + 10_000, `${plain} → ${graded}`); // 500 mm³ at 0.5 mm alone is ~34 000 tetrahedra
		const msgs = (sp: SimulationSpec) => validateSpec(sp).map((i) => `${i.level} ${i.message}`).join(" | ");
		assert.doesNotMatch(msgs(spec), /ignores/);
		assert.match(msgs({ ...spec, mesh: { ...spec.mesh, mesher: "rectilinear" } } as SimulationSpec), /warning Refinement zones act only in tetrahedral meshes/);
		assert.match(msgs(tutorial("01-tim-stack").mesh.boundaryLayers ? tutorial("01-tim-stack") : ({ ...tutorial("01-tim-stack"), mesh: { ...tutorial("01-tim-stack").mesh, boundaryLayers: true } } as SimulationSpec)), /warning Boundary-layer grading needs a coolant/);
		assert.match(msgs({ ...spec, mesh: { ...spec.mesh, refinementZones: [{ id: "bad", minMm: [1, 0, 0], maxMm: [0, 1, 1], cellSizeMm: 1, reason: "x" }] } } as SimulationSpec), /error Zone 'bad' needs min < max/);
	});

	check("mesh study: the report section and the Mesh resolution check come from a finished study of the same setup", () => {
		const dir = mkdtempSync(join(tmpdir(), "meshstudy-"));
		try {
			const spec = tutorial("02-heated-plate");
			const variant = (f: number, cells: number, avg: number) => ({ label: `x${f}`, changes: [{ path: "/mesh/refinement", value: f }], state: "converged", verified: true, cells, summary: { avgSurfaceC: avg, pressureDropPa: avg / 1000 } });
			const study = { id: "study-mesh0001", title: "Mesh study", createdAt: "2026-11-22T00:00:00Z", state: "finished", variants: [variant(1 / 1.5, 2689, 41.079), variant(1, 6100, 41.132), variant(1.5, 13725, 41.165)], meshStudy: { ratio: 1.5, levels: [1 / 1.5, 1, 1.5], referenceC: 25, note: "", baseSpecHash: meshStudyKey(spec), dims: 2 } } as unknown as Study;
			mkdirSync(join(dir, ".thermal", "studies"), { recursive: true });
			writeFileSync(join(dir, ".thermal", "studies", `${study.id}.json`), JSON.stringify(study));
			const section = meshStudySection(dir, spec, "en")!;
			assert.equal(section.section.studyId, "study-mesh0001");
			assert.equal(section.section.level, 1); // the setup's own mesh, the middle of three
			const err = section.values.find((v) => v.key === "mesh.avgSurfaceC.error")!;
			assert.deepEqual([err.unit, err.group], ["K", "mesh"]);
			assert.ok(section.values.some((v) => v.key === "mesh.avgSurfaceC.extrapolated" && Math.abs(v.value - 41.221) < 0.002));
			const finer = meshStudySection(dir, { ...spec, mesh: { ...spec.mesh, refinement: 1.5 } }, "en")!;
			assert.equal(finer.section.level, 0);
			assert.equal(meshStudySection(dir, { ...spec, mesh: { ...spec.mesh, resolution: "fine" } }, "en"), undefined);
			const caseDir = join(dir, "cases", "plate");
			const c = meshStudyCheck(caseDir, spec)!;
			assert.equal(c.status, "pass");
			assert.match(c.detail, /study-mesh0001.*2689 \/ 6100 \/ 13725|13725 \/ 6100 \/ 2689/);
			assert.equal(meshStudyCheck(caseDir, spec, 0.1)!.status, "warning");
			assert.equal(meshStudyCheck(join(tmpdir(), "x", "cases", "y"), spec), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
