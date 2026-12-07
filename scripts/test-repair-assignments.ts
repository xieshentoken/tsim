import assert from "node:assert/strict";
import type { OverlapRepairCandidate } from "../src/engine/cad/overlap-repair.ts";
import { prepareRepairAssignments } from "../src/engine/cad/repair-assignments.ts";
import type { CadGeometry, SimulationSpec } from "../src/spec/schema.ts";

const names = ["Retained", "Trimmed", "Neighbour"];
const spec: SimulationSpec & { geometry: CadGeometry } = {
	schemaVersion: "0.1", title: "Boundary review", scale: "device",
	runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "source.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: names.map(cadName => ({ cadName, id: cadName.toLowerCase(), role: "solid", material: "al" })) },
	materials: { al: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700,
		specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 205 },
		source: { kind: "library", libraryId: "al" } } },
	boundaries: ([
		{ id: "retainedFace", where: { kind: "bodyFace", body: "retained", side: "xMin" } },
		{ id: "trimmedExterior", where: { kind: "bodyExterior", body: "trimmed" } },
		{ id: "unaffectedFace", where: { kind: "bodyFace", body: "neighbour", side: "zMax" } },
		{ id: "groupCondition", where: { kind: "faceGroup", id: "group" } },
		{ id: "domainCondition", where: { kind: "domainFace", face: "zMax" } },
		{ id: "portCondition", where: { kind: "port", id: "port" } },
	] as const).map(({ id, where }) => ({ id, where, condition: { kind: "adiabatic" } })),
	heatSources: [], interfaces: [],
	physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
	mesh: { mesher: "gmsh", resolution: "medium", cellSizeMm: 1, maxCells: 20_000, boundaryLayers: false },
	outputs: { metrics: [], probes: [] }, assumptions: [],
};

const hash = "a".repeat(64);
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const candidate: OverlapRepairCandidate = {
	schemaVersion: 2, source: { sha256: hash, sizeBytes: 50, lengthUnit: "mm", coordinateUnit: "mm" },
	outputSha256: "b".repeat(64), outputFile: "candidate.step", metadataFile: "candidate.json",
	operation: { retainBodyIndex: 0, trimBodyIndex: 1, boundsMm: { min: [0, 0, 0], max: [1, 1, 1] } },
	removedVolumeMm3: 1, residualOverlapMm3: 0, contactAreaMm2: 1,
	bodyMapping: names.map((sourceName, sourceIndex) => ({
		instanceId: `00000000-0000-4000-8000-00000000000${sourceIndex}`,
		sourceIndex, sourceName, candidateIndex: sourceIndex, candidateName: sourceName,
		beforeVolumeMm3: 2, afterVolumeMm3: sourceIndex === 1 ? 1 : 2,
		sourcePath: [sourceName], candidatePath: [sourceName],
		sourcePlacement: identity, candidatePlacement: identity,
		sourceFingerprint: hash, candidateFingerprint: hash,
	})),
	requiresRemapping: ["materials", "boundaries", "interfaces", "heatSources"],
	assembly: "xde",
	verification: { lengthToleranceMm: 2e-6, volumeToleranceMm3: 1e-6, protectedContactAreaMm2: 0,
		neighbourContacts: [], overlapCheck: "selected-pair" },
};

const { affectedSettings } = prepareRepairAssignments(spec, candidate);
assert.equal(affectedSettings.status, "review_required_before_adoption");
assert.deepEqual(affectedSettings.boundaries, [
	"retainedFace", "trimmedExterior", "groupCondition", "domainCondition", "portCondition",
]);
console.log("ok boundaries on selected bodies and geometry-wide selectors require review before adoption");
