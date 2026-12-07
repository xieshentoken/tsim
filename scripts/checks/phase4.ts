/**
 * Offline checks for phase 4: calibration against sensors (the planner on a model that responds
 * linearly, the consistent range, residuals by sensor name) and the RVE (two-phase bounds, the
 * interior-gradient conductivity on an exact field, the direction set-up, the saved material).
 */
import assert from "node:assert/strict";
import { calibrationResult, nextCalibrationPoint, rmsOf, sensorResiduals, type CalibrationPoint } from "../../src/engine/calibrate.ts";
import { rveDirectionSpec, rveInteriorConductivity, rveMaterial, rvePlanes, rveScatter, twoPhaseBounds, type RveInfo } from "../../src/engine/rve.ts";
import type { SimulationSpec, SolidMaterial } from "../../src/spec/schema.ts";
import { inputRange, uncertaintyResult, uncertaintyText, uncertaintyVariants } from "../../src/engine/uncertainty.ts";
import { uncertaintySection } from "../../src/report/collect.ts";
import { meshStudyKey } from "../../src/engine/mesh-study.ts";
import type { Study } from "../../src/engine/study.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Check = (name: string, fn: () => void | Promise<void>) => void;
const close = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

export function phase4Checks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("calibration: bounds, middle, then the parabola's minimum; exact for a linear response; stops at an evaluated point or the budget", () => {
		// Two sensors that respond linearly to x (as temperatures to a series contact resistance), truth at x = 2e-5.
		const truth = 2e-5;
		const rms = (x: number) => Math.sqrt(((250_000 * (x - truth)) ** 2 + (125_000 * (x - truth)) ** 2) / 2);
		const pts: CalibrationPoint[] = [];
		const reasons: string[] = [];
		for (let i = 0; i < 8; i++) {
			const next = nextCalibrationPoint(pts, 1e-6, 1e-4, 6);
			reasons.push(next.reason);
			if (next.x === undefined) break;
			pts.push({ x: next.x, rms: rms(next.x) });
		}
		assert.deepEqual(pts.slice(0, 3).map((p) => p.x), [1e-6, 1e-4, 1e-5]); // geometric middle: the bounds span a factor of 100
		close(pts[3].x, truth, 1e-12);
		assert.match(reasons.at(-1)!, /Converged/);
		assert.ok(pts.length <= 5, String(pts.length));
		const r = calibrationResult(pts, [0.05, 0.05]);
		close(r.estimate!, truth, 1e-12);
		// The range where the RMS stays within the sensors' uncertainty: |x − truth| ≤ 0.05/√((250k² + 125k²)/2).
		const half = 0.05 / Math.sqrt((250_000 ** 2 + 125_000 ** 2) / 2);
		close(r.consistent![0], truth - half, 1e-10);
		close(r.consistent![1], truth + half, 1e-10);
		// The best fit at a bound: reported, not extrapolated.
		const edge = nextCalibrationPoint([{ x: 1, rms: 1 }, { x: 3, rms: 2 }, { x: 2, rms: 1.5 }], 1, 3, 6);
		assert.match(edge.reason, /lower bound/);
		assert.equal(edge.x, undefined);
		assert.match(nextCalibrationPoint(pts.slice(0, 3), 1e-6, 1e-4, 3).reason, /budget/);
	});

	check("calibration: residuals by sensor name from probeTemperature metrics; sensors without a measurement are left out", () => {
		const probes = [{ name: "TC1", pointMm: [0, 0, 0] as [number, number, number], measuredC: 50, uncertaintyK: 0.5 }, { name: "TC10", pointMm: [1, 0, 0] as [number, number, number], measuredC: 60 }, { name: "free", pointMm: [2, 0, 0] as [number, number, number] }];
		const metrics = [
			{ metric: "probeTemperature", value: 50.4, unit: "°C", where: "TC1 at (0, 0, 0) mm in chip" },
			{ metric: "probeTemperature", value: 59.0, unit: "°C", where: "TC10 at (1, 0, 0) mm in chip" },
			{ metric: "probeTemperature", value: 70, unit: "°C", where: "free at (2, 0, 0) mm in chip" },
		];
		const r = sensorResiduals(metrics, probes);
		assert.deepEqual(r.map((x) => [x.name, Number(x.residualK.toFixed(6))]), [["TC1", 0.4], ["TC10", -1]]);
		close(rmsOf(r), Math.sqrt((0.16 + 1) / 2), 1e-12);
	});

	check("RVE: Wiener and Hashin–Shtrikman bounds (the lower one is Maxwell–Garnett for a better-conducting filler); equal phases collapse", () => {
		const b = twoPhaseBounds(1, 10, 0.3);
		close(b.maxwell, (10 + 2 + 0.6 * 9) / (10 + 2 - 0.3 * 9), 1e-12);
		close(b.hsLower, b.maxwell, 1e-12);
		assert.ok(b.series < b.hsLower && b.hsLower < b.hsUpper && b.hsUpper < b.parallel);
		close(b.parallel, 0.7 + 3, 1e-12);
		close(b.series, 1 / (0.7 + 0.03), 1e-12);
		const same = twoPhaseBounds(2, 2, 0.4);
		for (const v of Object.values(same)) close(v, 2, 1e-12);
		// A worse-conducting filler (pores): the bounds swap roles, Maxwell–Garnett becomes the upper one.
		const pores = twoPhaseBounds(10, 0.03, 0.2);
		close(pores.hsUpper, pores.maxwell, 1e-9);
	});

	check("RVE: interior planes, k from the interior gradient on an exact linear field, the direction set-up and the saved material", () => {
		const planes = rvePlanes("y", 2, 4);
		assert.equal(planes.length, 32);
		assert.deepEqual(planes[0].pointMm, [0.25, 0.5, 0.25]);
		assert.ok(planes.every((p) => p.pointMm[1] === 0.5 || p.pointMm[1] === 1.5));
		// T = 25 + 3 °C/mm · y in a 2 mm cube of k = 0.4: Q = k·A·dT/dx = 0.4 · 4e-6 · 3000 = 4.8e-3 W.
		const readings = planes.map((p) => ({ name: p.name, valueC: 25 + 3 * p.pointMm[1] }));
		const r = rveInteriorConductivity(4.8e-3, 2, readings);
		close(r.kWPerMK, 0.4, 1e-12);
		close(r.deltaTK, 3, 1e-12);
		const base = { ...tutorial("01-tim-stack"), physics: { ...tutorial("01-tim-stack").physics, initialTemperatureC: 25 } } as SimulationSpec;
		const z = rveDirectionSpec(base, "z", 2, { zMax: true, zMin: false });
		assert.deepEqual(z.boundaries.map((b) => [b.id, (b.where as { body: string; side: string }).body, (b.where as { side: string }).side, (b.condition as { temperatureC: number }).temperatureC]), [["hot", "matrix", "zMax", 27], ["cold", "matrix", "zMin", 25], ["hotFiller", "filler", "zMax", 27]]);
		const solid = (k: number, rho: number, cp: number) => ({ kind: "solid", name: "x", densityKgPerM3: rho, specificHeatJPerKgK: cp, conductivity: { kind: "isotropic", wPerMK: k }, source: { kind: "measured", method: "t" } }) as SolidMaterial;
		const info = { volumeFraction: 0.2, results: [{ axis: "x", runId: "r@1", heatW: 1, kWPerMK: 0.35 }, { axis: "y", runId: "r@2", heatW: 1, kWPerMK: 0.39 }, { axis: "z", runId: "r@3", heatW: 1, kWPerMK: 0.37 }] } as unknown as RveInfo;
		const m = rveMaterial(info, solid(0.2, 1200, 1100), solid(30, 3950, 880), "Filled epoxy", "r@1");
		assert.deepEqual([m.conductivity, m.densityKgPerM3, m.source], [{ kind: "isotropic", wPerMK: 0.37 }, 1750, { kind: "rveResult", runId: "r@1" }]);
		close(m.specificHeatJPerKgK, (0.8 * 1200 * 1100 + 0.2 * 3950 * 880) / 1750, 0.05); // stored to 5 significant figures
		close(rveScatter(info), 0.04 / 0.37, 1e-12);
	});

	check("uncertainty: ranges, variants, contributions and their root sum of squares with the mesh error; asymmetry flagged; refused below zero; the report section", () => {
		assert.deepEqual(inputRange(4.2, { label: "k", path: "/k", percent: 10, reason: "r" }), { low: 4.2 - 0.42, high: 4.2 + 0.42 });
		assert.deepEqual(inputRange(10, { label: "h", path: "/h", plusMinus: 2, reason: "r" }), { low: 8, high: 12 });
		assert.throws(() => inputRange(1e-6, { label: "R", path: "/r", plusMinus: 2e-6, reason: "r" }), /not positive/);
		const inputs = [
			{ label: "k", path: "/k", percent: 10, reason: "r", value: 4.2, low: 3.78, high: 4.62 },
			{ label: "R", path: "/r", percent: 50, reason: "r", value: 5e-6, low: 2.5e-6, high: 7.5e-6 },
		];
		const spec = tutorial("01-tim-stack");
		const info = { inputs, baseSpecHash: meshStudyKey(spec), meshErrors: { avgSurfaceC: 0.3 } };
		assert.deepEqual(uncertaintyVariants(info).map((v) => v.label), ["baseline", "k low", "k high", "R low", "R high"]);
		const v = (label: string, avg: number) => ({ label, changes: [], state: "converged", verified: true, summary: { avgSurfaceC: avg } });
		const study = { id: "study-unc00001", title: "u", createdAt: "2026-11-23T00:00:00Z", state: "finished", uncertainty: info, variants: [v("baseline", 56.5), v("k low", 57.9), v("k high", 55.5), v("R low", 55.9), v("R high", 57.1)] } as unknown as Study;
		const q = uncertaintyResult(study)[0];
		assert.deepEqual(q.contributions.map((c) => [c.input, Number(c.u.toFixed(6))]), [["k", 1.2], ["R", 0.6]]);
		close(q.combined, Math.sqrt(1.2 ** 2 + 0.6 ** 2 + 0.3 ** 2), 1e-12);
		close(q.contributions[0].asymmetry, (55.5 - 56.5 - (56.5 - 57.9)) / 2.4, 1e-12); // (y+ − y0) − (y0 − y−), over the full swing
		assert.match(uncertaintyText(study).join(" "), /56\.5 °C ± 1\.37 K \(k ±1\.2 K, R ±0\.6 K, mesh ±0\.3 K\)/);
		const dir = mkdtempSync(join(tmpdir(), "unc-"));
		try {
			mkdirSync(join(dir, ".thermal", "studies"), { recursive: true });
			writeFileSync(join(dir, ".thermal", "studies", `${study.id}.json`), JSON.stringify(study));
			const sec = uncertaintySection(dir, spec, "en")!;
			assert.equal(sec.section.studyId, "study-unc00001");
			assert.ok(sec.values.some((x) => x.key === "uncertainty.avgSurfaceC.combined" && x.unit === "K" && Math.abs(x.value - 1.37) < 0.01));
			assert.ok(sec.values.some((x) => x.key === "uncertainty.avgSurfaceC.mesh"));
			assert.equal(uncertaintySection(dir, { ...spec, title: "renamed" }, "en")?.section.studyId, "study-unc00001"); // the title is not part of the setup's identity
			assert.equal(uncertaintySection(dir, { ...spec, mesh: { ...spec.mesh, resolution: "fine" } }, "en"), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
