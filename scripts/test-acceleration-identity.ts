/** Source/semantic identity regression. Fabricated receipts test the contract, not CFD accuracy. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frozenGeometryIdentity, geometryIdentity, physicsIdentity, physicsIdentityForProject, sha256 } from "../src/engine/acceleration/dataset.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const project = realpathSync(mkdtempSync(join(tmpdir(), "thermal-source-identity-")));
try {
	mkdirSync(join(project, "cad")); mkdirSync(join(project, ".thermal/geometry/feature-evidence"), { recursive: true });
	cpSync(new URL("../examples/topology-pin-fin-35/plate.step", import.meta.url), join(project, "cad/plate.step"));
	cpSync(join(project, "cad/plate.step"), join(project, "cad/candidate.step"));
	async function patch(file: string, shift = 0) {
		const source = await inspectedSource(join(project, file)), id = randomUUID();
		const path = `.thermal/geometry/feature-evidence/${id}.json`;
		const bytes = JSON.stringify({ schemaVersion: 1, source: { sha256: source.sha256, sizeBytes: source.size, lengthUnit: "mm", coordinateUnit: "mm" },
			plate: { bodyIndex: 0, cadName: "body1", instancePath: ["fixture"], bottomFaceIndex: 1, bottomZMm: 0 },
			boundsMm: { min: [15 + shift, 10], max: [25 + shift, 20] }, areaMm2: 100, nominalAreaMm2: 100, eligible: true,
			file, evidenceId: id, evidenceFile: path, envelopeEvidenceId: randomUUID() });
		writeFileSync(join(project, path), bytes);
		return { where: { kind: "cadPatch" as const, evidenceId: id, evidenceSha256: sha256(bytes) }, path };
	}
	const first = await patch("cad/plate.step");
	const spec: SimulationSpec = { schemaVersion: "0.1", title: "Identity fixture", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", format: "step", file: "cad/plate.step", units: "mm", unitsConfirmedByUser: true,
			bodies: [{ id: "plate", cadName: "body1", role: "solid", material: "metal" }] },
		materials: { metal: { kind: "solid", name: "Fixture", densityKgPerM3: 2700, specificHeatJPerKgK: 900,
			conductivity: { kind: "isotropic", wPerMK: 205 }, source: { kind: "library", libraryId: "fixture" } } },
		boundaries: [{ id: "heater", where: first.where, condition: { kind: "surfacePower", powerW: 10 } },
			{ id: "sink", where: { kind: "bodyFace", body: "plate", side: "xMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } }],
		heatSources: [], interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 1000, boundaryLayers: false }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
	const meta: CaseMeta = { spec, maxIterations: 10, plan: { mesher: "gmshToFoam", mshFile: "mesh.msh", cells: 1,
		regions: [{ name: "plate", kind: "solid", material: "metal", cells: 1, patches: ["heater", "sink"] }],
		interfaces: [], patchTypes: { heater: "wall", sink: "wall" }, cadPatchAreasM2: { heater: 1e-4 } },
		monitors: { residuals: [], patchAverage: [], bulk: [], wallHeatFlux: [], minMax: [], volumeAverage: [] } };
	const original = await physicsIdentityForProject(project, meta);
	const repeat = structuredClone(meta), second = await patch("cad/plate.step"); repeat.spec.boundaries[0].where = second.where;
	assert.notEqual(physicsIdentity(meta), physicsIdentity(repeat), "Raw artifact IDs are different.");
	assert.equal(original, await physicsIdentityForProject(project, repeat), "Equivalent verified patch artifacts share physical semantics.");
	const candidate = structuredClone(meta), revised = await patch("cad/candidate.step");
	if (candidate.spec.geometry.kind !== "cad") throw new Error("Fixture must be CAD");
	candidate.spec.geometry.file = "cad/candidate.step"; candidate.spec.boundaries[0].where = revised.where;
	assert.equal(original, await physicsIdentityForProject(project, candidate));
	assert.notEqual((await geometryIdentity(project, spec)).geometrySignature, (await geometryIdentity(project, candidate.spec)).geometrySignature);
	const shifted = structuredClone(meta); shifted.spec.boundaries[0].where = (await patch("cad/plate.step", 1)).where;
	assert.notEqual(original, await physicsIdentityForProject(project, shifted), "Moving the physical heat patch changes its signature.");
	const differentRegion = structuredClone(meta);
	if (differentRegion.spec.geometry.kind !== "cad") throw new Error("Fixture must be CAD");
	differentRegion.spec.geometry.bodies[0].id = "another-solid"; differentRegion.plan.regions[0].name = "another-solid";
	assert.notEqual(original, await physicsIdentityForProject(project, differentRegion), "Physical regions are never silently merged.");
	const wrongArea = structuredClone(meta); wrongArea.plan.cadPatchAreasM2!.heater = 2e-4;
	await assert.rejects(physicsIdentityForProject(project, wrongArea), /area differs/);
	const cover = structuredClone(meta);
	cover.spec.fluidDomain = { kind: "coverPlate", material: "water", outline: { kind: "rectangle", xMinMm: 0, xMaxMm: 40, yMinMm: 0, yMaxMm: 30 },
		ports: [{ id: "in", xMm: 5, yMm: 15, diameterMm: 2 }, { id: "out", xMm: 35, yMm: 15, diameterMm: 2 }] };
	const coverSignature = physicsIdentity(cover);
	cover.spec.fluidDomain.ports[0].xMm += 1; assert.notEqual(physicsIdentity(cover), coverSignature, "Moving a cover port is outside the fixed physical family.");
	cover.spec.fluidDomain.ports[0].xMm -= 1; cover.spec.fluidDomain.ports[0].diameterMm += 1; assert.notEqual(physicsIdentity(cover), coverSignature, "Resizing a cover port changes the physical family.");
	cover.spec.fluidDomain.ports[0].diameterMm -= 1; cover.spec.fluidDomain.material = "another-fluid"; assert.notEqual(physicsIdentity(cover), coverSignature);
	const channels = structuredClone(meta);
	channels.spec.fluidDomain = { kind: "internalChannels", material: "water", hostBody: "plate", description: "Fixture channels",
		ports: [{ id: "in", centerMm: [0, 15, 1], normal: [-1, 0, 0], diameterMm: 2 }, { id: "out", centerMm: [40, 15, 1], normal: [1, 0, 0], diameterMm: 2 }] };
	const channelSignature = physicsIdentity(channels);
	channels.spec.fluidDomain.ports[0].centerMm[2] += 1; assert.notEqual(physicsIdentity(channels), channelSignature);
	channels.spec.fluidDomain.ports[0].centerMm[2] -= 1; channels.spec.fluidDomain.ports[0].normal = [0, -1, 0]; assert.notEqual(physicsIdentity(channels), channelSignature);
	channels.spec.fluidDomain.ports[0].normal = [-1, 0, 0]; channels.spec.fluidDomain.hostBody = "other-host"; assert.notEqual(physicsIdentity(channels), channelSignature);
	console.log("PASS family aliases cannot bypass fixed fluid region, host, port position, orientation or diameter");
	writeFileSync(join(project, first.path), readFileSync(join(project, first.path), "utf8") + " ");
	await assert.rejects(physicsIdentityForProject(project, meta), /digest does not match/);
	console.log("PASS CAD UUID normalization retains verified owner, material, position and area; altered evidence is rejected");

	const caseDir = join(project, "case"); mkdirSync(join(caseDir, ".thermal"), { recursive: true });
	await assert.rejects(frozenGeometryIdentity(project, caseDir, spec), /no frozen source/);
	const source = await inspectedSource(join(project, "cad/plate.step"));
	writeFileSync(join(caseDir, ".thermal/cad-source.json"), JSON.stringify({ schemaVersion: 1, projectFile: "cad/plate.step", sha256: source.sha256, sizeBytes: source.size, generatedAt: new Date().toISOString() }));
	assert.equal((await frozenGeometryIdentity(project, caseDir, spec)).sourceSha256, source.sha256);
	writeFileSync(join(project, "cad/plate.step"), readFileSync(join(project, "cad/plate.step"), "utf8") + "\n");
	await assert.rejects(frozenGeometryIdentity(project, caseDir, spec), /differs from the frozen Case identity/);
	console.log("PASS an old CAD mesh cannot be relabelled with a replaced project STEP; missing generation evidence is rejected");
} finally { rmSync(project, { recursive: true, force: true }); }
