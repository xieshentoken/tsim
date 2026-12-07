/**
 * Offline checks for transient runs (phase 4): the solver settings (chtMultiRegionFoam, Euler,
 * PIMPLE, final solvers, adjustable steps capped by the run, the write interval and power
 * profiles), power profiles as Function1 tables, profile maths, the energy integral and peaks.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCase, transientMaxStep } from "../../src/engine/templates/case.ts";
import { heatFlowSeries, integrateSeries, peakTemperatures, profileFactor, profileIntegral, transientEnergyBalance } from "../../src/engine/transient.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";
import { validateSpec } from "../../src/spec/validate.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;
const close = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

const pulse = [{ timeS: 0, factor: 1 }, { timeS: 0.05, factor: 1 }, { timeS: 0.051, factor: 0 }];

export function transientChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("transient: chtMultiRegionFoam with Euler, PIMPLE and final solvers, adjustable steps capped by the run, the write interval and the shortest profile segment", () => {
		const spec = tutorial("01-tim-stack");
		spec.physics.time = { kind: "transient", endTimeS: 0.3, writeEveryS: 0.05 };
		spec.heatSources = [{ id: "pulse", body: "chip", powerW: 100, profile: pulse }];
		assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
		const { files } = buildCase(spec);
		const c = files["system/controlDict"];
		assert.match(c, /application\s+chtMultiRegionFoam;[\s\S]*endTime\s+0\.3;[\s\S]*adjustTimeStep\s+yes;[\s\S]*maxDeltaT\s+0\.0002;[\s\S]*writeControl\s+adjustable;[\s\S]*writeInterval\s+0\.05;/);
		close(transientMaxStep(spec.physics.time as never, spec.heatSources), 0.001 / 5, 1e-15);
		assert.equal(transientMaxStep({ endTimeS: 100, writeEveryS: 10 }), 0.5);
		assert.match(files["system/chip/fvSchemes"], /ddtSchemes\s*\{\s*default\s+Euler;/);
		const sol = files["system/chip/fvSolution"];
		assert.match(sol, /PIMPLE\s*\{/);
		assert.doesNotMatch(sol, /SIMPLE\s*\{/);
		assert.match(sol, /"\(h\|hFinal\)"\s*\{[^}]*relTol\s+0;/);
		assert.match(files["system/fvSolution"], /PIMPLE\s*\{\s*nOuterCorrectors\s+1;/);
		assert.match(files["constant/chip/fvOptions"], /explicit\s*\{\s*type\s+table;\s*values\s+\(\(0 100\) \(0\.05 100\) \(0\.051 0\)\);\s*outOfBounds\s+clamp;/);
		assert.match(c, /Tint_chip[\s\S]*?operation\s+volIntegrate;/);
		assert.match(c, /heatFlux_chip[\s\S]*?executeInterval\s+1;/);
		// A steady run keeps its solver; a profile needs a transient run.
		const steady = tutorial("01-tim-stack");
		assert.match(buildCase(steady).files["system/controlDict"], /chtMultiRegionSimpleFoam/);
		steady.heatSources = [{ id: "p", body: "chip", powerW: 1, profile: pulse }];
		assert.ok(validateSpec(steady).some((i) => i.path === "/heatSources/0/profile" && /needs a transient run/.test(i.message)));
		const back = { ...spec, heatSources: [{ id: "p", body: "chip", powerW: 1, profile: [{ timeS: 1, factor: 1 }, { timeS: 0.5, factor: 0 }] }] } as SimulationSpec;
		assert.ok(validateSpec(back).some((i) => /must increase/.test(i.message)));
	});

	check("transient: field writes include a final output when the requested interval does not divide the run", () => {
		const spec = tutorial("01-tim-stack");
		spec.physics.time = { kind: "transient", endTimeS: 0.011, writeEveryS: 0.005 };
		const { files } = buildCase(spec);
		const interval = Number(files["system/controlDict"].match(/writeInterval\s+([\d.e+-]+);/)?.[1]);
		assert.ok(interval <= 0.005);
		close(3 * interval, 0.011, 1e-10);
	});

	check("transient: power profiles (linear between points, held beyond) and their exact integral; trapezoidal integration of histories", () => {
		assert.equal(profileFactor(pulse, 0.02), 1);
		close(profileFactor(pulse, 0.0505), 0.5, 1e-12);
		assert.equal(profileFactor(pulse, 1), 0);
		assert.equal(profileFactor(undefined, 5), 1);
		close(profileIntegral(pulse, 0.3), 0.05 + 0.0005, 1e-15);
		close(profileIntegral(pulse, 0.02), 0.02, 1e-15);
		close(profileIntegral(undefined, 2), 2, 0);
		close(integrateSeries([[0.1, 10], [0.2, 10], [0.3, 20]]), 10 * 0.1 + 10 * 0.1 + 15 * 0.1, 1e-12);
		close(integrateSeries([[0.1, 10]], 0.5), 5, 1e-12);
		const flows = heatFlowSeries({ columns: [], header: {}, rows: [["0.1", "a", "0", "0", "2"], ["0.1", "b", "0", "0", "-1"], ["0.2", "a", "0", "0", "4"]] });
		assert.deepEqual([...flows.entries()], [["a", [[0.1, 2], [0.2, 4]]], ["b", [[0.1, -1]]]]);
	});

	check("transient: the energy balance over the run (in − out = stored, volume from ∫T dV over the average T) and the peak per part with its time", () => {
		const dir = mkdtempSync(join(tmpdir(), "transient-"));
		try {
			const dat = (region: string, name: string, header: string, rows: string[]) => {
				mkdirSync(join(dir, "postProcessing", region, name, "0"), { recursive: true });
				writeFileSync(join(dir, "postProcessing", region, name, "0", name.startsWith("heatFlux") ? "wallHeatFlux.dat" : name.startsWith("minMax") ? "fieldMinMax.dat" : "volFieldValue.dat"), `# ${header}\n${rows.join("\n")}\n`);
			};
			// A 1 cm³ copper block (ρcp 3.4419e6 J/m³K) heated by 10 W for 1 s, losing 2 W through 'top': stored 8 J.
			const rhoCp = 8940 * 385;
			const V = 1e-6;
			const rise = 8 / (rhoCp * V);
			dat("block", "Tavg_block", "Time\tvolAverage(T)", ["0.5\t300", `1\t${298.15 + rise}`]);
			dat("block", "Tint_block", "Time\tvolIntegrate(T)", ["0.5\t3e-4", `1\t${(298.15 + rise) * V}`]);
			dat("block", "heatFlux_block", "Time\tpatch\tmin\tmax\tintegral", ["0.5\ttop\t0\t0\t-2", "1\ttop\t0\t0\t-2"]);
			dat("block", "minMax_block", "Time\tfield\tmin\tlocation(min)\tprocessor\tmax\tlocation(max)\tprocessor", ["0.5\tT\t298\t(0 0 0)\t0\t310\t(0 0 0)\t0", "1\tT\t299\t(0 0 0)\t0\t305\t(0 0 0)\t0"]);
			const spec = { physics: { time: { kind: "transient", endTimeS: 1, writeEveryS: 0.5 }, initialTemperatureC: 25 }, materials: { cu: { kind: "solid", densityKgPerM3: 8940, specificHeatJPerKgK: 385 } }, heatSources: [{ id: "h", body: "block", powerW: 10 }] } as unknown as SimulationSpec;
			const meta = { spec, plan: { regions: [{ name: "block", kind: "solid" as const, material: "cu", patches: ["top"] }] }, monitors: { bulk: [] } };
			const e = transientEnergyBalance(dir, meta)!;
			close(e.inJ, 10, 1e-9);
			close(e.outJ, 2, 1e-9);
			close(e.storedJ, 8, 1e-6);
			assert.ok(e.imbalancePercent < 1e-4, String(e.imbalancePercent));
			assert.deepEqual(peakTemperatures(dir, meta).map((p) => [p.region, Number(p.peakC.toFixed(2)), p.atS]), [["block", 36.85, 0.5]]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
