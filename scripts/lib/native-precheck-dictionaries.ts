/** Independent OpenCFD v2512 readback; directives stay disabled and no dictionary is edited. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { shellQuote, type RuntimeAdapter } from "../../src/engine/runtime.ts";

export async function nativePrecheckDictionaries(options: {
	runtime: RuntimeAdapter; fixtures: Record<string, string>; solid: string; snapshot(folder: string): unknown;
}) {
	const { runtime, fixtures, solid, snapshot } = options;
	const before = Object.fromEntries(Object.entries(fixtures).map(([name, folder]) => [name, snapshot(folder)]));
	const probes: Array<{ fixture: string; file: string; entry: string; expected?: string; code: number; output: string }> = [];
	async function probe(fixture: string, file: string, entry: string, expected?: string) {
		const result = await runtime.run(`foamDictionary -disableFunctionEntries ${shellQuote(file)} -entry ${shellQuote(entry)} -value`, {
			cwd: fixtures[fixture], signal: AbortSignal.timeout(30_000),
		});
		probes.push({ fixture, file, entry, expected, ...result });
		if (expected === undefined) {
			assert.notEqual(result.code, 0, "Missing native startup field must fail native readback");
			assert.match(result.output, /FOAM FATAL|Cannot read|cannot find|does not exist/i);
		} else {
			assert.equal(result.code, 0, result.output);
			assert.equal(result.output.split(/\r?\n/).map(line => line.trim()).filter(line => line && line !== "Not expanding variables or dictionary directives").join("\n"), expected);
		}
	}
	const meta = JSON.parse(readFileSync(join(fixtures.pristine, ".thermal/case.json"), "utf8"));
	for (const region of meta.plan.regions as Array<{ name: string; kind: string }>) {
		for (const field of region.kind === "fluid" ? ["T", "U", "p", "p_rgh", "alphat", "nut"] : ["T", "p"]) {
			await probe("pristine", `0/${region.name}/${field}`, "FoamFile.object", field);
		}
	}
	await probe("missing-temperature", `0/${solid}/T`, "FoamFile.object");
	await probe("wrong-temperature-patch", `0/${solid}/T`, `boundaryField.${solid}_to_coolant_typo.type`, "compressible::turbulentTemperatureRadCoupledMixed");
	await probe("wrong-coupled-neighbour", `constant/${solid}/polyMesh/boundary`, `entry0.${solid}_to_coolant.samplePatch`, `coolant_to_${solid}_typo`);
	for (const region of ["", ...meta.plan.regions.map((region: { name: string }) => region.name)]) {
		await probe("mpi-decomposition-mismatch", join("system", region, "decomposeParDict"), "numberOfSubdomains", "2");
	}
	for (const [name, folder] of Object.entries(fixtures)) assert.deepEqual(snapshot(folder), before[name], "Native dictionary readback must not alter the Case");
	return { directiveExpansion: false, readOnly: true, probes };
}
