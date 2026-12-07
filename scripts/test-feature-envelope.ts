/** Registered tools, native CAD, patch imprint and strict mesh acceptance, with no solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { createThermalAgent } from "../src/agent/session.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import type { FeatureEnvelopeEvidence, SurfacePatchEvidence } from "../src/engine/cad/feature-envelope.ts";
import { Engines } from "../src/engine/engines.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { ensureHome, homeLayout, resolveHomeRoot } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";

const projectDir = mkdtempSync(join(tmpdir(), "thermal-feature-envelope-"));
const home = { ...homeLayout(join(projectDir, "home")), runtime: join(resolveHomeRoot({ repoRoot: resolve(import.meta.dirname, "..") }), "runtime") };
ensureHome(home);
const geometry = findGeometryWorker(home);
const runtime = findRuntime(home);
assert.ok(geometry && runtime, "The installed Gmsh, OCP and OpenFOAM runtimes are required.");
const cad = join(projectDir, "cad");
const hash = (file: string) => createHash("sha256").update(readFileSync(join(cad, file))).digest("hex");
const forbidden = () => { throw new Error("Unexpected approval, provider, or solver call."); };
const openfoam = new LocalEngine({ projectDir, geometry, calibrate: false, localModelBytes: async () => 0, runtime: {
	description: runtime.description, start: forbidden,
	run(command, opts) {
		assert.match(command, /^(gmshToFoam|splitMeshRegions|checkMesh|postProcess)\b/);
		return runtime.run(command, opts);
	},
} });
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
let agent: Awaited<ReturnType<typeof createThermalAgent>> | undefined;

async function tool(name: string, input: Record<string, unknown>) {
	const session = agent!.session;
	const runner = session.extensionRunner!;
	const definition = session.getToolDefinition(name)!;
	assert.ok(session.getActiveToolNames().includes(name));
	assert.ok(Value.Check(definition.parameters, input));
	const gate = await runner.emitToolCall({ type: "tool_call", toolCallId: name, toolName: name, input });
	assert.equal(gate?.block, undefined, gate?.reason ?? "Expected an enabled tool.");
	return (await definition.execute(name, input, undefined, undefined, runner.createToolContext(name, undefined))).details;
}

async function measure(file: string, marginMm = 2) {
	return await tool("measure_feature_envelope", { file: `cad/${file}`, marginMm }) as FeatureEnvelopeEvidence;
}

async function preview(e: FeatureEnvelopeEvidence) {
	return await tool("preview_surface_patch", { envelopeEvidenceId: e.evidenceId }) as SurfacePatchEvidence;
}

function spec(file: string, where: SurfacePatchEvidence["where"]): SimulationSpec {
	return {
		schemaVersion: "0.1", title: "Local cold-plate heating patch", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: [{ id: "base", cadName: "*", role: "solid", material: "aluminium" }] },
		fluidDomain: { kind: "coverPlate", material: "coolant", outline: { kind: "auto", marginMm: 2 },
			ports: [{ id: "in", xMm: 8.5, yMm: 12, diameterMm: 2 }, { id: "out", xMm: 31.5, yMm: 12, diameterMm: 2 }] },
		materials: {
			aluminium: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900,
				conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "al6063" } },
			coolant: { kind: "fluid", name: "Water", preset: "water" },
		},
		heatSources: [],
		boundaries: [
			{ id: "heater", where: where ?? { kind: "bodyFace", body: "base", side: "zMin" }, condition: { kind: "surfacePower", powerW: 32 } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.1 } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "extruded", resolution: "coarse", cellSizeMm: 0.65, layers: 6, maxCells: 2_000_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
	};
}

try {
	mkdirSync(cad);
	execFileSync("bash", ["-c", '. "$1"; exec "$GMSH_PYTHON" -I -B "$2" "$3"', "fixtures", geometry.envScript,
		join(import.meta.dirname, "dev/feature-envelope-fixtures.py"), cad], { stdio: "pipe" });
	agent = await createThermalAgent({ projectDir, engine, agentDir: join(projectDir, "agent"), skillsDir: join(import.meta.dirname, "../skills"),
		runtimeVersion: "v2512", sessionManager: SessionManager.inMemory(projectDir),
		ui: { reviewSpec: forbidden, chooseMesh: forbidden, showView: forbidden },
	});
	assert.deepEqual(agent.featureInterface, { version: 1, tools: ["measure_feature_envelope", "preview_surface_patch"] });
	const before = agent.state.hash();
	const original = hash("fused.step");
	const fused = await measure("fused.step");
	const separate = await measure("separate.step");
	for (const row of [fused, separate]) {
		assert.equal(row.pinCount, 6);
		assert.deepEqual(row.pinBoundsMm, { min: [9, 7], max: [31, 17] });
		assert.deepEqual(row.expandedBoundsMm, { min: [7, 5], max: [33, 19] });
		assert.equal(row.areaMm2, 364);
		assert.equal(row.witness.xMax.coordinateMm, 31);
	}
	assert.equal(fused.source.sha256, original);
	const patch = await preview(fused);
	assert.equal(patch.areaMm2, 364);
	assert.ok(patch.eligible && patch.where);
	const cutout = await preview(await measure("hole.step"));
	assert.ok(Math.abs(cutout.areaMm2 - (364 - Math.PI)) < 1e-6);
	assert.equal(cutout.eligible, false);
	assert.equal(cutout.where, undefined);
	assert.equal((await preview(await measure("fused.step", 15))).eligible, false);
	await assert.rejects(measure("tapered.step"), /vertical wall.*F\d+.*bounds/);
	assert.equal(agent.state.hash(), before);
	assert.match(agent.state.gate("run_solver", { action: "start" }) ?? "", /mesh_case/);
	console.log("PASS actual Pi tools: all pins, two topologies, partial coverage, tapered geometry, and unchanged setup.");

	const heated = spec(fused.file, patch.where);
	assert.deepEqual(validateSpec(heated).filter(i => i.level === "error"), []);
	const invalid = structuredClone(heated);
	invalid.boundaries[0]!.where = { ...patch.where, evidenceSha256: "0".repeat(64) };
	await assert.rejects(engine.estimateResources(invalid, { diagnosticOnly: true }), /preview digest does not match/);
	const other = structuredClone(heated);
	assert.equal(other.geometry.kind, "cad");
	other.geometry.file = separate.file;
	await assert.rejects(engine.estimateResources(other, { diagnosticOnly: true }), /same frozen STEP/);
	await assert.rejects(engine.estimateResources(spec(cutout.file, undefined), { diagnosticOnly: true }), /3\.14159 mm² of cavity floor without an adjacent lower solid/);
	const obstructed = spec(fused.file, patch.where);
	assert.equal(obstructed.fluidDomain?.kind, "coverPlate");
	Object.assign(obstructed.fluidDomain.ports[0]!, { xMm: 10, yMm: 8, diameterMm: 1 });
	await assert.rejects(engine.estimateResources(obstructed, { diagnosticOnly: true }), /no open fluid area/);
	Object.assign(obstructed.fluidDomain.ports[0]!, { xMm: 10.5, diameterMm: 2 });
	const partial = await engine.estimateResources(obstructed, { diagnosticOnly: true });
	assert.ok(partial.notes.some(note => /^Port 'in': 0\.98948\d? mm² open to coolant/.test(note)), JSON.stringify(partial.notes));

	for (const mesher of ["extruded", "gmsh"] as const) {
		const model: SimulationSpec = { ...heated, mesh: { ...heated.mesh, mesher } };
		const { caseDir } = await engine.generateCase(model, { skipCalibration: true });
		const report = await engine.mesh(caseDir);
		assert.ok(report.checkMeshPassed, `${mesher}: ${report.problems.join(" | ")}`);
		assert.equal(report.quality?.mode, "strict");
		const [load] = report.surfacePowerEvidence ?? [];
		assert.ok(load?.areaM2 && load.fluxWPerM2 && load.cadAreaM2);
		assert.equal(load.region, "base");
		assert.equal(load.patch, "heater");
		assert.ok(Math.abs(load.areaM2 * 1e6 - 364) < 0.005);
		assert.ok(Math.abs(load.cadAreaM2 * 1e6 - 364) < 1e-7);
		assert.ok(Math.abs(load.areaM2 * load.fluxWPerM2 - 32) < 1e-9);
		assert.match(readFileSync(join(caseDir, "0.orig/base/T"), "utf8"), /heater\s*\{[\s\S]*?mode\s+power\s*;[\s\S]*?Q\s+(?:constant\s+)?32\s*;/);
		console.log(`PASS ${mesher}: strict OpenFOAM mesh, ${report.cells} cells, ${(load.areaM2 * 1e6).toFixed(3)} mm², 32 W.`);
	}
	copyFileSync(join(cad, "fused.step"), join(cad, "mutable.step"));
	const mutable = await measure("mutable.step");
	appendFileSync(join(cad, "mutable.step"), "\n");
	await assert.rejects(preview(mutable), /STEP changed after the envelope/);
	assert.equal(hash("fused.step"), original);
} finally {
	await agent?.dispose();
	rmSync(projectDir, { recursive: true, force: true });
}
